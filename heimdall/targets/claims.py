"""Auditable claims for a target investigation, with a defensibility gate (contract ``heimdall.claims/1.0``).

Every user-visible conclusion of a target investigation is restated as an explicit claim with a precise ``claim_type``
(MEASUREMENT, DETECTION, CANDIDATE, NON_DETECTION, UPPER_LIMIT, CONSISTENT_WITH, INCONCLUSIVE, NOT_ASSESSABLE, BLOCKED, LIMITED_BY_DATA), the measured
values with units and uncertainties, the method and version, links to the exact evidence (JSON paths into the result, observation ids,
product checksums, manifest), what the claim does *not* establish, and the next discriminating step.

Claims are a deterministic function of the saved investigation: nothing is measured or inferred here. ``build_claims`` can therefore be
applied to an investigation saved before this module existed (``derived_from`` records which version was read).

The defensibility gate runs eight checks before a claim keeps its type (spec: provenance complete; measurement/uncertainty valid;
comparability/quality gates; artefact and ordinary-explanation checks visible; validation scope not overstated; evidence dependencies not
double-counted; real vs synthetic distinguished; reproducible frozen inputs). A failed *required* check downgrades the claim to the most
accurate weaker type and records ``downgraded_from`` and the failing checks; informational checks are reported but do not downgrade.
"""

from __future__ import annotations

import math

from ..pipeline.results import canonical_hash

from .neighbours import gaia_only_blend_exclusion
from .evidence_paths import evidence_paths
from .control_series import rank_supported, verdict_series
from .motion import legacy_coordinate_fit
from .flux_checks import supported_limits

CLAIMS_SCHEMA = "heimdall.claims/1.0"
CLAIMS_METHOD_VERSION = "1.7.0"  # Withhold unstable image limits.

# What each analysis verdict may claim. Strength order (strongest first) is used for downgrades.
MOTION_CLAIMS = {
    "APPARENT_MOTION_WITHOUT_CATALOGUE_PREDICTION": ("MEASUREMENT", "The measured positions favour motion over a stationary fit. A catalogue proper-motion comparison is unavailable."),
    "MOTION_DETECTED_CONSISTENT_WITH_CATALOGUE": ("CONSISTENT_WITH", "The measured apparent motion is consistent with the catalogue proper motion."),
    "MOTION_DETECTED_INCONSISTENT_WITH_CATALOGUE": ("DETECTION", "The measurements favour motion and disagree with the catalogue track."),
    "MOTION_WITH_CATALOGUE_OFFSET": ("CONSISTENT_WITH", "The rate agrees with the prediction after a constant position shift. Its cause remains open."),
    "MOTION_WITH_TRACK_SCATTER": ("MEASUREMENT", "The positions favour motion. Extra scatter remains relative to the predicted track."),
    "MOTION_NEEDS_REVIEW": ("INCONCLUSIVE", "The apparent motion needs a check of the visits and image alignment."),
    "NO_SIGNIFICANT_MOTION_BUT_CATALOGUE_REJECTED": ("INCONCLUSIVE", "No significant motion was measured, but the catalogue motion is also rejected."),
    "NO_SIGNIFICANT_MOTION": ("NON_DETECTION", "No significant apparent motion in this dataset at the stated sensitivity."),
    "MOTION_NOT_MEASURABLE_WITH_THESE_OBSERVATIONS": ("LIMITED_BY_DATA", "The observations are not sensitive enough to measure the expected motion."),
    "NOT_ASSESSABLE": ("NOT_ASSESSABLE", "Motion could not be assessed with the usable observations."),
}
VARIABILITY_CLAIMS = {
    "VARIABILITY_DETECTED": ("DETECTION", "Flux variability was detected in at least one comparable series and survived the control-star comparison."),
    "VARIABILITY_DETECTED_WITH_CAVEATS": ("CONSISTENT_WITH", "Flux variability is indicated, but caveats remain that could mimic it."),
    "SIGNIFICANT_BUT_NOT_DISTINGUISHABLE_FROM_FIELD_SYSTEMATICS": ("INCONCLUSIVE", "A formally significant flux change is not distinguishable from field systematics."),
    "NO_SIGNIFICANT_VARIABILITY": ("NON_DETECTION", "No significant variability in this dataset at the stated threshold; this is not a measurement of constancy."),
    "NOT_ASSESSABLE": ("NOT_ASSESSABLE", "No comparable series had enough points and epochs for a variability test."),
}
DOWNGRADE = {"DETECTION": "INCONCLUSIVE", "CONSISTENT_WITH": "INCONCLUSIVE", "NON_DETECTION": "INCONCLUSIVE", "MEASUREMENT": "NOT_ASSESSABLE",
             "UPPER_LIMIT": "NOT_ASSESSABLE"}
# Claim types that assert something about the sky and therefore need every required check.
ASSERTIVE = {"DETECTION", "CONSISTENT_WITH", "NON_DETECTION", "MEASUREMENT", "UPPER_LIMIT"}


def _check(name: str, passed: bool, detail: str, required: bool = True) -> dict:
    return {"check": name, "passed": bool(passed), "required": required, "detail": detail}


def _products_complete(result: dict, used: list | None = None) -> tuple[bool, str]:
    prods = [p for p in result.get("products") or [] if isinstance(p, dict)]
    if not prods:
        return False, "no products recorded"
    known = {p.get("obs_id") for p in prods} | {p.get("product_id") for p in prods}
    orphan = sorted({u for u in used or [] if u not in known})
    if orphan:
        return False, f"{len(orphan)} observation(s) used by the claim have no product record (e.g. {orphan[0]})"
    missing = [p.get("obs_id") or p.get("product_id") for p in prods if not (p.get("sha256") and p.get("release") and p.get("retrieved_at") and p.get("access_reference"))]
    return (not missing), (f"{len(prods)} products, each with sha256, release, retrieval time and access reference" if not missing
                           else f"{len(missing)} products lack checksum/release/retrieval time/access reference")


# Artefact / ordinary-explanation hypotheses that every assertive claim of an analysis must account for (slugs from targets/hypotheses.py).
# "unresolved companion" is not a separate hypothesis: blend_confusion explicitly covers "a blended neighbour or unresolved companion".
ARTEFACT_SLUGS = {"motion": ("registration_artifact", "blend_confusion"),
                  "variability": ("calibration_artifact", "blend_contamination")}
EXCLUDED_STATES = {"DISFAVOURED", "REJECTED", "EXCLUDED"}
KNOWN_STATES = EXCLUDED_STATES | {"SUPPORTED", "CANNOT_EXCLUDE", "NOT_ASSESSABLE", "CONSISTENT", "NOT_APPLICABLE"}


def _artefact_state(hyps: list[dict]) -> str:
    """One conservative state per expected hypothesis: missing -> MISSING; conflicting duplicates or unknown/malformed status -> UNKNOWN;
    NOT_APPLICABLE counts as excluded only with a recorded justification (``not_applicable_reason``)."""
    if not hyps:
        return "MISSING"
    states = {(h.get("status") if isinstance(h.get("status"), str) else None) for h in hyps}
    if len(states) != 1:
        return "UNKNOWN"
    st = states.pop()
    if st not in KNOWN_STATES:
        return "UNKNOWN"
    if st == "NOT_APPLICABLE":
        return "EXCLUDED" if all(str(h.get("not_applicable_reason") or "").strip() for h in hyps) else "UNKNOWN"
    return "EXCLUDED" if st in EXCLUDED_STATES else st


def _artefact_check(result: dict, analysis_name: str, claim_type: str) -> dict:
    """Required for assertive claims: every expected artefact hypothesis of the analysis must be accounted for; none may be SUPPORTED or
    missing/unknown; a DETECTION additionally needs every one of them excluded (a CONSISTENT_WITH claim, by definition, allows
    unexcluded alternatives that are recorded as CANNOT_EXCLUDE / NOT_ASSESSABLE)."""
    if analysis_name not in ARTEFACT_SLUGS:  # per-image measurements/limits: quality flags and saturation are recorded per image instead
        return _check("artefact_and_ordinary_explanations_visible", True, "per-image quantity; flags, saturation and contamination recorded per image")
    hyps = [h for h in result.get("hypotheses") or [] if isinstance(h, dict)]
    states = {slug: _artefact_state([h for h in hyps if h.get("slug") == slug]) for slug in ARTEFACT_SLUGS[analysis_name]}
    for h in hyps:
        if gaia_only_blend_exclusion(h) and states.get(h["slug"]) == "EXCLUDED":
            states[h["slug"]] = "CANNOT_EXCLUDE"
    if claim_type not in ASSERTIVE:
        return _check("artefact_and_ordinary_explanations_visible", True, f"non-assertive claim; expected artefact hypotheses: {states}")
    bad = [k for k, v in states.items() if v in ("MISSING", "UNKNOWN", "SUPPORTED")]
    open_ = [k for k, v in states.items() if v != "EXCLUDED"]
    ok = not bad and (claim_type != "DETECTION" or not open_)
    why = ("" if ok else f"; unaccounted or supported: {bad}" if bad else "; not all excluded, so a detection is not claimed")
    return _check("artefact_and_ordinary_explanations_visible", ok, f"{analysis_name} expected artefact hypotheses {states}{why}")


def _finite_positive(x) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) and x > 0


def _evidence_check(result: dict, source: str, claim_type: str) -> tuple[bool, str]:
    """Evidence accounting for an analysis claim: assertive claims need at least one evidence item; duplicated evidence ids or identical
    items cannot count twice; items sharing a dependency group are one line of evidence."""
    ev = [e for e in result.get("evidence") or [] if isinstance(e, dict) and e.get("source") == source]
    ids = [e.get("evidence_id") for e in ev]
    dup = sorted({i for i in ids if ids.count(i) > 1})
    groups = sorted({e.get("dependency_group") or e.get("evidence_id") for e in ev})
    if claim_type in ASSERTIVE and not ev:
        return False, f"no {source} evidence items behind an assertive claim"
    if dup:
        return False, f"duplicated evidence ids {dup}"
    return True, f"{len(ev)} evidence item(s) in {len(groups)} independent dependency group(s): {groups}"


def _gate(result: dict, analysis: dict | None, claim_type: str, *, uncertainty_ok: bool, comparability: tuple[bool, str], dependency: tuple[bool, str],
          analysis_name: str = "", used: list | None = None) -> list[dict]:
    synthetic = result.get("data_origin") != "REAL"
    prov_ok, prov_detail = _products_complete(result, used)
    mv = (analysis or {}).get("method_version") or ""
    man = (result.get("input_manifest") or {}).get("manifest_id")
    return [
        _check("provenance_complete", prov_ok, prov_detail),
        _check("measurement_and_uncertainty_valid", uncertainty_ok, "values carry uncertainties or a stated reason they are unavailable"
               if uncertainty_ok else "a numerical claim lacks an uncertainty"),
        _check("comparability_and_quality_gates", comparability[0], comparability[1]),
        _artefact_check(result, analysis_name, claim_type),
        _check("validation_scope_not_overstated", True, f"method {analysis.get('method_id') if analysis else '-'} {mv or '-'}: "
               + ("provisional method, unvalidated on real data; the claim is worded accordingly" if "provisional" in mv else "method version recorded"),
               required=False),
        _check("evidence_dependencies_not_double_counted", dependency[0], dependency[1]),
        _check("real_vs_synthetic_distinguished", not synthetic or claim_type not in {"DETECTION", "CONSISTENT_WITH"},
               f"data_origin={result.get('data_origin')}" + ("; a synthetic dataset can only demonstrate software behaviour" if synthetic else "")),
        _check("reproducible_frozen_inputs", bool(man) or prov_ok, f"frozen manifest {man}" if man else
               "no frozen manifest (investigation predates the data service); inputs identified by product checksums", required=False),
    ]


# Validation state of the methods behind claims. Only methods with real-data validation in their regime may yield unqualified claims;
# today none has it (synthetic controls and injection tests only), see docs/VALIDATION.md and docs/PROVISIONAL.md.
VALIDATED_METHODS: dict[str, str] = {}


def _method_validation(claim: dict) -> str:
    m = claim.get("method") or {}
    key = f"{m.get('id')}@{m.get('version')}"
    if key in VALIDATED_METHODS:
        return "VALIDATED"
    return "UNVALIDATED_ON_REAL_DATA"


def _finalise(claim: dict, checks: list[dict]) -> dict:
    failed = [c["check"] for c in checks if c["required"] and not c["passed"]]
    claim["gate"] = {"checks": checks, "passed": not failed, "failed_required": failed}
    if failed and claim["claim_type"] in DOWNGRADE:
        claim["downgraded_from"] = claim["claim_type"]
        claim["claim_type"] = DOWNGRADE[claim["claim_type"]]
        claim["statement"] = f"Downgraded: {claim['statement']} (failed checks: {', '.join(failed)})"
    # Validation scope changes strength and wording, not just a caveat: an unvalidated method cannot issue a detection.
    claim["method_validation"] = _method_validation(claim) if claim.get("method") else "NOT_APPLICABLE"
    if claim["method_validation"] == "UNVALIDATED_ON_REAL_DATA" and claim["claim_type"] in ASSERTIVE:
        claim["strength"] = "PROVISIONAL_UNVALIDATED_METHOD"
        if claim["claim_type"] == "DETECTION":
            claim["downgraded_from"] = claim.get("downgraded_from") or "DETECTION"
            claim["claim_type"] = "CANDIDATE"
            claim["statement"] = f"Candidate (not a detection: the method is not validated on real data): {claim['statement']}"
        else:
            claim["statement"] = f"Provisional (method not validated on real data): {claim['statement']}"
    else:
        claim["strength"] = "AS_STATED" if claim["claim_type"] in ASSERTIVE else "NON_ASSERTIVE"
    claim["claim_id"] = "clm:" + canonical_hash([claim["subject"], claim["analysis"], claim.get("downgraded_from") or claim["claim_type"],
                                                  claim.get("derived_from")])[7:19]
    return claim


def _motion_claim(result: dict, m: dict, base: dict) -> dict:
    ctype, statement = MOTION_CLAIMS.get(m.get("verdict"), ("INCONCLUSIVE", f"Unrecognised motion verdict {m.get('verdict')}."))
    fv, cv = m.get("fitted_velocity_arcsec_yr") or {}, m.get("catalogue_velocity_arcsec_yr") or {}
    diagnostic = m.get("catalogue_check") or {}
    if m.get("verdict") == "MOTION_NEEDS_REVIEW":
        statement = m.get("verdict_reason") or statement
    elif diagnostic.get("status") == "RATE_DIFFERENCE" and ctype == "DETECTION":
        statement = diagnostic["reason"]
    old_coordinate_fit = legacy_coordinate_fit(result.get("reference") or {}, m)
    if old_coordinate_fit:
        ctype, statement = "INCONCLUSIVE", "This saved fit used the requested coordinate as its reference. Rerun to assess apparent motion without a catalogue prediction."
        cv = {}
    values = []
    if fv.get("total") is not None:
        values.append({"name": "fitted_apparent_velocity", "value": fv.get("total"), "east": fv.get("east"), "north": fv.get("north"),
                       "sigma_east": fv.get("sigma_east"), "sigma_north": fv.get("sigma_north"), "unit": "arcsec/yr (angular)", "origin": "MEASURED"})
    if cv.get("total") is not None:
        values.append({"name": "catalogue_velocity", "value": cv.get("total"), "unit": "arcsec/yr (angular)", "origin": "CATALOGUE"})
    if not old_coordinate_fit and m.get("velocity_difference_pull_sigma") is not None:
        values.append({"name": "velocity_difference", "value": m["velocity_difference_pull_sigma"], "unit": "2D Mahalanobis distance", "origin": "MEASURED"})
    if not old_coordinate_fit and diagnostic.get("offset_arcsec"):
        for i, axis in enumerate(("east", "north")):
            values.append({"name": f"position_offset_{axis}", "value": diagnostic["offset_arcsec"][i],
                           "uncertainty": math.sqrt(diagnostic["offset_cov_arcsec2"][i][i]), "unit": "arcsec", "origin": "MEASURED"})
    fitted = [v for v in values if v["name"] == "fitted_apparent_velocity"]
    unc_ok = (all(_finite_positive(v.get("sigma_east")) and _finite_positive(v.get("sigma_north")) for v in fitted)
              and (bool(fitted) or ctype not in ASSERTIVE))
    null = m.get("control_null_test") or {}
    comp = (null.get("status") == "COMPLETED" or ctype not in ASSERTIVE,
            f"control-star null test {null.get('status')} ({null.get('n_controls')} controls, pull scatter {null.get('pull_robust_std')})"
            if null else "no control-star null test recorded")
    ev = [e for e in result.get("evidence") or [] if e.get("source") == "targets.motion"]
    if old_coordinate_fit:
        ev = [e for e in ev if e.get("name") == "stationary_vs_linear"]
    groups = sorted({e.get("dependency_group") for e in ev if e.get("dependency_group")})
    used = [t.get("obs_id") for t in m.get("track") or []]
    claim = base | {"analysis": "motion", "claim_type": ctype, "statement": statement, "values": values,
                    "method": {"id": m.get("method_id"), "version": m.get("method_version")},
                    "evidence_refs": ["analyses.motion", "analyses.motion.track", "analyses.motion.control_null_test"] + [f"evidence[{e['evidence_id']}]" for e in ev],
                    "observations_used": used, "n_usable": m.get("n_usable"), "baseline_days": m.get("baseline_days"),
                    "assumptions": m.get("limitations") or [], "reasons": m.get("reasons") or [],
                    "does_not_establish": ["distance, physical velocity, orbit or mass (angular motion only)",
                                           "that the source is newly discovered or unusual"] + (["that registration error or a blended companion is excluded"]
                                                                                               if ctype in ASSERTIVE else [])}
    if ctype in ASSERTIVE and not used:
        unc_ok = False  # an assertive motion claim without any measured track point has no measurement behind it
    claim["evidence_refs"].extend(f"analyses.motion.{k}" for k in ("visit_check", "instrument_check", "catalogue_check") if k in m)
    checks = _gate(result, m, ctype, uncertainty_ok=unc_ok, comparability=comp, analysis_name="motion", used=used,
                   dependency=_evidence_check(result, "targets.motion", ctype))
    return _finalise(claim, checks)


def _variability_claim(result: dict, v: dict, base: dict) -> dict:
    ctype, statement = VARIABILITY_CLAIMS.get(v.get("verdict"), ("INCONCLUSIVE", f"Unrecognised variability verdict {v.get('verdict')}."))
    completed = [s for s in v.get("series") or [] if (s.get("test") or {}).get("status") == "COMPLETED"]
    best = verdict_series(v)
    values = []
    if best is not None:
        t = best["test"]
        match = t.get("control_comparison") or {}
        values.append({"name": "verdict_series_departure_from_constant", "series_id": best["series_id"], "value": t.get("sigma_equivalent"),
                       "unit": "sigma (formal)", "chi2": t.get("chi2"), "dof": t.get("dof"),
                       "matched_stars": match.get("matched_stars"), "adjusted_rank": match.get("adjusted_rank"),
                       "wavelength_um": best.get("wavelength_um"), "n_points": best.get("n_points"), "origin": "MEASURED",
                       "comparability": (best.get("comparability") or {}).get("status"),
                       "comparability_limitations": (best.get("comparability") or {}).get("limitations")})
    ref = v.get("control_reference") or {}
    source = result.get("reference") or {}
    target_id = source.get("source_id") if source.get("catalogue") == "Gaia DR3" else None
    positive = ctype in ("DETECTION", "CONSISTENT_WITH")
    comp_ok = not positive or rank_supported(v, best, target_id)
    detail = ref.get("reason") or "No matched-star comparison at this cadence and band was recorded."
    if not comp_ok:
        detail = "The saved evidence lacks a passing rank from distinct stars on the same exposures and band."
        statement = "The recorded brightness change needs a new comparison with stars in the same images."
    comp = (comp_ok, detail)
    # Include every tested series in provenance, since the number tested affects the rank.
    used = list(dict.fromkeys(p.get("obs_id") for s in completed for p in s.get("points") or []))
    claim = base | {"analysis": "variability", "claim_type": ctype, "statement": statement, "values": values,
                    "method": {"id": v.get("method_id"), "version": v.get("method_version")},
                    "evidence_refs": ["analyses.variability", "analyses.variability.series", "analyses.variability.control_reference",
                                      "analyses.variability.light_curve"],
                    "observations_used": used, "series_observations": [p.get("obs_id") for p in (best or {}).get("points") or []],
                    "n_usable": len(used), "baseline_days": v.get("baseline_days"),
                    "assumptions": ["points are compared only within comparable series (detector, release, wavelength within tolerance)",
                                    "no period is fitted"], "caveats": v.get("caveats") or [], "reasons": [v.get("verdict_reason")],
                    "does_not_establish": ["a period or variability class", "that the source is constant (a non-detection is sensitivity-limited)"
                                           if ctype == "NON_DETECTION" else "a physical cause of any flux change"]}
    unc_ok = all(s["test"].get("chi2") is not None and math.isfinite(s["test"]["chi2"]) for s in completed) and (bool(used) or ctype not in ASSERTIVE)
    dep_ok, dep_detail = _evidence_check(result, "targets.variability", ctype)
    checks = _gate(result, v, ctype, uncertainty_ok=unc_ok, comparability=comp, analysis_name="variability", used=claim["observations_used"],
                   dependency=(dep_ok, dep_detail + ". The series are tested separately and share a field."))
    return _finalise(claim, checks)


def _measurement_claims(result: dict, base: dict) -> list[dict]:
    meas = [m for m in result.get("measurements") or [] if m.get("status") == "MEASURED" and m.get("forced")]
    out = []
    if meas:
        usable = [m for m in meas if (m["forced"].get("status") == "MEASURED" and m["forced"].get("flux_ujy") is not None and m["forced"].get("flux_sigma_ujy"))]
        unusable = [{"obs_id": m["obs_id"], "reasons": list(m["forced"].get("reasons") or ["NO_VALID_FLUX_OR_UNCERTAINTY"])} for m in meas if m not in usable]
        sat = sum(1 for m in usable if m.get("saturation_risk"))
        claim = base | {"analysis": "forced_photometry", "claim_type": "MEASUREMENT",
                        "statement": f"Forced photometry at the expected position in {len(usable)} image(s) with a valid flux and uncertainty "
                                     f"({len(unusable)} more without one, listed as excluded); {sat} are saturation/non-linearity flagged. "
                                     "A forced flux is a measurement at a position, not a detection.", "excluded": unusable,
                        "values": [{"name": "forced_flux", "obs_id": m["obs_id"], "value": m["forced"].get("flux_ujy"), "sigma": m["forced"].get("flux_sigma_ujy"),
                                    "unit": "microJansky", "wavelength_um": m["forced"].get("wavelength_um"), "mjd": m.get("mjd"),
                                    "saturation_flagged": bool(m.get("saturation_risk")), "origin": "MEASURED"} for m in usable],
                        "method": {"id": "forced_photometry", "version": result.get("methods_version")},
                        "evidence_refs": ["measurements"], "observations_used": [m["obs_id"] for m in usable], "n_usable": len(usable),
                        "assumptions": ["position from catalogue propagation or the user coordinate", "ePSF or fallback PSF as recorded per image"],
                        "does_not_establish": ["that a source is detected at this position", "absolute calibration beyond the archive's units"]}
        checks = _gate(result, {"method_id": "forced_photometry", "method_version": "provisional"}, "MEASUREMENT",
                       uncertainty_ok=bool(usable), comparability=(True, "per-image measurement; no comparison"),
                       dependency=(True, "one measurement per image"))
        out.append(_finalise(claim, checks))
    var = (result.get("analyses") or {}).get("variability") or {}
    lims = supported_limits(result)
    if lims:
        claim = base | {"analysis": "upper_limits", "claim_type": "UPPER_LIMIT",
                        "statement": f"{len(lims)} images give formal 3σ brightness limits under the recorded image and noise assumptions." if len(lims) > 1 else "One image gives a formal 3σ brightness limit under the recorded image and noise assumptions.",
                        "values": [{"name": "upper_limit_3sigma", "obs_id": u["obs_id"], "value": u["upper_limit_3sigma_ujy"], "unit": "microJansky",
                                    "measured": u.get("measured_flux_ujy"), "sigma": u.get("sigma_ujy"), "origin": "MEASURED"} for u in lims],
                        "method": {"id": "censoring", "version": var.get("method_version")},
                        "evidence_refs": ["analyses.variability.upper_limits"], "observations_used": [u["obs_id"] for u in lims],
                        "does_not_establish": ["that the source is absent"]}
        checks = _gate(result, var, "UPPER_LIMIT", uncertainty_ok=True, comparability=(True, "per-image limit"),
                       dependency=(True, "one limit per image"))
        out.append(_finalise(claim, checks))
    return out


def quick_answer(head: dict | None, name: str | None) -> str:
    """User-facing one-liner derived only from the admissible claim state, so obsolete stronger wording cannot bypass a downgrade."""
    if head is None:
        return f"No assessable claim for {name}."
    lead = {"DETECTION": "Detected", "CANDIDATE": "Candidate only", "CONSISTENT_WITH": "Consistent with", "NON_DETECTION": "No evidence in this dataset",
            "MEASUREMENT": "Measured", "UPPER_LIMIT": "Upper limit", "INCONCLUSIVE": "Inconclusive", "NOT_ASSESSABLE": "Not assessable",
            "LIMITED_BY_DATA": "Limited by data", "BLOCKED": "Blocked"}.get(head["claim_type"], head["claim_type"])
    tail = head.get("does_not_establish") or []
    return f"{name}: {lead} -- {head['statement']}" + (f" Not established: {tail[0]}." if tail else "")


def reading(head: dict | None, result: dict) -> dict | None:
    """Compact reading for the workbench. The gated claim remains the only source of an interpretation."""
    if not head:
        return None
    assessment = head["claim_type"]
    kind = head["analysis"]
    title = {"motion": "Apparent motion", "variability": "Brightness over time",
             "coverage": "Observation coverage", "execution": "Acquisition"}.get(kind, "Result")
    text = head["statement"]
    if head.get("gate", {}).get("failed_required") and head.get("downgraded_from"):
        text = "The recorded evidence checks could not support the original interpretation. Inspect the failed checks before using the result."
    elif assessment == "CANDIDATE":
        text = "The measurements flag a candidate for review. This method still needs independent validation on real observations."
    elif assessment == "NOT_ASSESSABLE" and kind == "motion":
        m = ((result.get("analyses") or {}).get("motion") or {})
        if m.get("n_usable") is not None and m.get("n_images") is not None:
            text = f"{m['n_usable']} of {m['n_images']} positions passed the motion cuts. The usable visits cannot constrain a motion fit."
    elif assessment == "NOT_ASSESSABLE" and kind == "variability":
        text = "No wavelength band has enough comparable readings across visits to test for a change in brightness."
    elif head.get("strength") == "PROVISIONAL_UNVALIDATED_METHOD":
        title += " · provisional"
        text = text.removeprefix("Provisional (method not validated on real data): ")
    available = []
    if assessment in ("NOT_ASSESSABLE", "LIMITED_BY_DATA", "INCONCLUSIVE", "NON_DETECTION"):
        var = (result.get("analyses") or {}).get("variability") or {}
        curve = var.get("light_curve") or []
        usable = [p for p in curve if p.get("usable") and _finite_positive(p.get("wavelength_um"))]
        upper = supported_limits(result)
        if usable:
            waves = [p["wavelength_um"] for p in usable]
            span = f"{min(waves):.3f}–{max(waves):.3f} µm" if min(waves) != max(waves) else f"{min(waves):.3f} µm"
            available.append({"chart": "spectrum", "title": "Inspect the spectrum",
                              "detail": f"{len(usable)} usable flux {'readings' if len(usable) != 1 else 'reading'} at {span}. The readings can come from different visits."})
        if upper:
            available.append({"chart":"flux", "title": "Inspect the brightness limits",
                              "detail": f"{len(upper)} upper limits constrain how bright the source could be at those visits."
                                        if len(upper) > 1 else "One upper limit constrains the brightness at its recorded visit."})
        motion = (result.get("analyses") or {}).get("motion") or {}
        if kind != "motion" and motion.get("track"):
            available.append({"chart":"motion", "title":"Inspect the measured positions",
                              "detail": f"{len(motion['track'])} positions can be examined separately from the brightness test."})
    return {"title": title, "text": text, "claim_id": head["claim_id"], "claim_type": assessment, "available": available,
            "scope": "The method still needs independent validation on real observations." if head.get("strength") == "PROVISIONAL_UNVALIDATED_METHOD"
            and assessment != "CANDIDATE" else None}


def build_claims(result: dict) -> dict:
    """Claims for a saved ``heimdall.target_investigation/1.0`` document (pure function)."""
    target = (result.get("target") or {}).get("target_id")
    base = {"subject": target, "derived_from": result.get("investigation_id"), "data_origin": result.get("data_origin")}
    st = result.get("status") or {}
    claims: list[dict] = []
    if st.get("execution") == "BLOCKED":
        claims.append(_finalise(base | {"analysis": "execution", "claim_type": "BLOCKED", "statement": f"No scientific result: {st.get('reason')}",
                                        "values": [], "method": {}, "evidence_refs": ["status", "failed_items"], "observations_used": [],
                                        "does_not_establish": ["anything about the sky (an archive or service failure is not a non-detection)"]}, []))
    elif (result.get("discovery") or {}).get("outcome") == "NO_OBSERVATIONS" and (result.get("coverage") or {}).get("n_discovered") == 0:
        claims.append(_finalise(base | {"analysis": "coverage", "claim_type": "LIMITED_BY_DATA",
                                        "statement": "The searched collection returned no exposures at this position with these filters. Motion and brightness could not be tested.",
                                        "values": [{"name": "matching_exposures", "value": 0, "unit": "exposures", "origin": "INVENTORY"}],
                                        "method": {}, "evidence_refs": ["discovery", "coverage"], "observations_used": [],
                                        "does_not_establish": ["the presence or absence of a source"]}, []))
    else:
        analyses = result.get("analyses") or {}
        claims += _measurement_claims(result, base)
        if analyses.get("motion"):
            claims.append(_motion_claim(result, analyses["motion"], base))
        if analyses.get("variability"):
            claims.append(_variability_claim(result, analyses["variability"], base))
    nxt = [h.get("suggested_next_step") for h in result.get("hypotheses") or [] if h.get("suggested_next_step")]
    primary = "motion" if (result.get("target") or {}).get("category") == "MOVING_OBJECT" else "variability"
    head = next((c for c in claims if c["analysis"] == primary), next((c for c in claims if c["analysis"] in ("coverage", "execution")), None))
    return {"schema": CLAIMS_SCHEMA, "method_version": CLAIMS_METHOD_VERSION, "investigation_id": result.get("investigation_id"),
            "quick_answer": quick_answer(head, (result.get("target") or {}).get("name") or target),
            "saved_quick_answer": (result.get("conclusion") or {}).get("quick_answer"),
            "quick_answer_source": "regenerated from the admissible headline claim (the saved text is kept for reference and is not authoritative)",
            "headline_claim": head["claim_id"] if head else None, "claims": claims,
            "reading": reading(head, result),
            "evidence_paths": evidence_paths(result),
            "next_discriminating_steps": sorted(set(nxt))[:5],
            "traversal": "quick_answer -> headline_claim -> claims[].evidence_refs (JSON paths in the investigation) -> measurements[] -> "
                         "products[] (sha256, access_reference) -> input_manifest (when present)",
            "note": "claims restate the saved investigation; they add no measurement and change no verdict except by the documented gate downgrade"}
