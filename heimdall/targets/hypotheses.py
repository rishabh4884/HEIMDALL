"""Evidence items, competing hypotheses and the plain-language conclusion for a target investigation.

Everything is derived by explicit rules from the analyses (``motion``, ``variability``) and the measurement
context. A hypothesis status is one of

- ``SUPPORTED``: the stated tests favour it and the main alternatives are disfavoured;
- ``CONSISTENT``: not contradicted, but not uniquely supported;
- ``CANNOT_EXCLUDE``: a test that could exclude it was not decisive (an unavailable or limited test is the reason);
- ``DISFAVOURED``: a test contradicts it;
- ``NOT_ASSESSABLE``: the required observations or models do not exist (the blocking dependency is named).

Evidence items carry a ``dependency_group``; two items of one group are one observation analysed twice and are
never counted as independent. A missing catalogue match is not evidence of anything; this module never
emits a discovery or Planet X statement.
"""

from __future__ import annotations

from ..pipeline.results import canonical_hash
from .astrometry import ReferenceAstrometry
from .neighbours import GAIA_STAMP_TEST
from .control_series import verdict_series


def _id(prefix: str, *parts) -> str:
    return f"{prefix}:{canonical_hash(list(parts))[7:15]}"


class Evidence:
    def __init__(self, target: str) -> None:
        self.target = target
        self.items: list[dict] = []

    def add(self, name: str, statement: str, *, value=None, unit: str | None = None, uncertainty=None, origin: str = "MEASURED",
            group: str, direction: str = "neutral", source: str = "") -> str:
        eid = _id("ev", self.target, name)
        self.items.append({"evidence_id": eid, "name": name, "statement": statement, "value": value, "unit": unit, "uncertainty": uncertainty,
                           "origin": origin, "dependency_group": group, "direction": direction, "source": source})
        return eid


def _hyp(target: str, slug: str, title: str, status: str, summary: str, *, support=(), contra=(), tests_run=(), tests_unavailable=(),
         assumptions=(), limitations=(), next_step: str = "") -> dict:
    return {"hypothesis_id": _id("hyp", target, slug), "slug": slug, "title": title, "status": status, "summary": summary,
            "supporting_evidence": list(support), "contradicting_evidence": list(contra), "tests_run": list(tests_run),
            "tests_unavailable": [{"test": t, "reason": r} for t, r in tests_unavailable], "assumptions": list(assumptions),
            "limitations": list(limitations), "suggested_next_step": next_step}


def _blend_tests(ctx: dict) -> dict:
    check = ctx.get("contamination_summary") or {}
    tests = [GAIA_STAMP_TEST] if check.get("search_available") else []
    missing = [] if tests else [(GAIA_STAMP_TEST, check.get("summary") or "No completed catalogue check is recorded.")]
    missing.append(("separate flux of unresolved sources", "No deblended SPHEREx measurement is available."))
    return {"tests_run": tests, "tests_unavailable": missing}


def build_moving(target: str, ref: ReferenceAstrometry, motion: dict, ctx: dict, *, insufficient_slug="insufficient_evidence") -> tuple[list[dict], list[dict], dict]:
    ev = Evidence(target)
    v = motion.get("verdict")
    diag = motion.get("catalogue_check") or {}
    visits = motion.get("visit_check") or {}
    instrument = motion.get("instrument_check") or {}
    review = v == "MOTION_NEEDS_REVIEW"
    ids: dict[str, str] = {}
    if motion.get("status") == "COMPLETED":
        s = (motion["chi2"].get("stationary_vs_linear") or {}).get("sigma_equivalent")
        ids["motion"] = ev.add("stationary_vs_linear", f"A constant-velocity model improves on a fixed position by {s:.1f} sigma-equivalent (2 extra parameters).",
                               value=s, unit="sigma", group="centroids", direction="motion", source="targets.motion")
    has_prediction = ref.has_proper_motion and ref.status != "COORDINATE_ONLY"
    if motion.get("status") == "COMPLETED" and has_prediction:
        c = (motion["chi2"].get("catalogue") or {}).get("sigma_equivalent")
        ids["cat"] = ev.add("catalogue_chi2", f"The catalogue-propagated track leaves residuals of {c:.1f} sigma-equivalent.", value=c, unit="sigma",
                            group="centroids", direction="catalogue" if (c or 0) < 3 else "against_catalogue", source="targets.motion")
        fv, cv = motion["fitted_velocity_arcsec_yr"], motion["catalogue_velocity_arcsec_yr"]
        ids["vel"] = ev.add("fitted_vs_catalogue_velocity", f"Fitted angular velocity {fv['total']:.3f} arcsec/yr vs catalogue {cv['total']:.3f} arcsec/yr "
                            f"(2D Mahalanobis distance {motion['velocity_difference_pull_sigma']:.2f}).", value=fv["total"], unit="arcsec/yr",
                            uncertainty=[fv["sigma_east"], fv["sigma_north"]], group="centroids", source="targets.motion")
        ids["disp"] = ev.add("expected_displacement", f"Catalogue displacement over the baseline {motion['expected_displacement_arcsec']:.2f} arcsec; "
                             f"its measurement uncertainty {motion['displacement_uncertainty_arcsec']:.2f} arcsec.", value=motion["expected_displacement_arcsec"],
                             unit="arcsec", uncertainty=motion["displacement_uncertainty_arcsec"], origin="INFERRED", group="centroids")
    if diag:
        dx, dy = diag["offset_arcsec"]
        ids["offset"] = ev.add("track_offset", f"Mean offset {dx:+.3f}″ east, {dy:+.3f}″ north. {diag['reason']}",
                               value=diag["offset_arcsec"], unit="arcsec", group="centroids", source="targets.motion")
    if visits.get("n_tested"):
        ids["visits"] = ev.add("motion_omissions", f"{visits['n_retained']} of {visits['n_tested']} whole-epoch omissions retain motion above threshold.",
                               group="centroids", source="targets.motion")
    if instrument.get("groups"):
        ids["instrument"] = ev.add("instrument_shifts", instrument["reason"], group="centroids", source="targets.motion")
    null = motion.get("control_null_test", {})
    if null.get("status") == "COMPLETED":
        ids["null"] = ev.add("control_null", f"{null['n_controls']} stationary Gaia control stars give velocity-pull scatter {null['pull_robust_std']:.2f} "
                             f"(systematic floor {null['velocity_systematic_mas_yr']:.0f} mas/yr).", value=null["pull_robust_std"], unit="pull sigma", group="controls")
    cont = ctx.get("contamination_summary", {})
    if cont.get("n_with_neighbour") and cont.get("closest_arcsec") is not None:
        ids["blend"] = ev.add("neighbour_in_stamp", f"{cont['n_with_neighbour']} images have a Gaia neighbour inside the PSF stamp (closest {cont['closest_arcsec']:.1f} arcsec).",
                              value=cont["closest_arcsec"], unit="arcsec", origin="CATALOGUE", group="catalogue_context")
    measurable = bool(motion.get("measurable"))
    not_assessable = motion.get("status") != "COMPLETED"
    hyps = []
    if not_assessable:
        hyps.append(_hyp(target, insufficient_slug, "Motion measurement limits", "SUPPORTED",
                         "The observations do not support a motion measurement: " + ", ".join(motion.get("reasons", [])),
                         tests_unavailable=[("linear motion fit", ", ".join(motion.get("reasons", [])))],
                         next_step="Retrieve more epochs with a longer baseline or exposures with unsaturated, converged centroids."))
        for slug, title in (("catalogue_motion", "Moving as the catalogue predicts"), ("stationary", "Stationary source"),
                            ("registration_artifact", "Registration or astrometric artefact")):
            hyps.append(_hyp(target, slug, title, "NOT_ASSESSABLE", "No motion measurement was possible.",
                             tests_unavailable=[("motion model comparison", "insufficient usable centroids/epochs/baseline")]))
        return hyps, ev.items, ids
    cat_ok = v == "MOTION_DETECTED_CONSISTENT_WITH_CATALOGUE"
    if not has_prediction:
        hyps.append(_hyp(target, "catalogue_motion", "Motion predicted by catalogue astrometry", "NOT_ASSESSABLE",
                         "There is no independent proper-motion prediction for this position.",
                         tests_unavailable=[("catalogue track comparison", "reference proper motion unavailable")]))
    else:
        hyps.append(_hyp(target, "catalogue_motion", "Known source moving as its catalogue astrometry predicts",
                         "SUPPORTED" if cat_ok else ("DISFAVOURED" if v in ("MOTION_DETECTED_INCONSISTENT_WITH_CATALOGUE", "NO_SIGNIFICANT_MOTION_BUT_CATALOGUE_REJECTED") else "CANNOT_EXCLUDE"),
                         {"MOTION_DETECTED_CONSISTENT_WITH_CATALOGUE": "Motion is detected and the catalogue track reproduces the positions within tolerance.",
                          "MOTION_NOT_MEASURABLE_WITH_THESE_OBSERVATIONS": "The expected displacement is not larger than the measurement uncertainty, so the observations cannot test the catalogue motion."
                          }.get(v, motion.get("verdict_reason") or diag.get("reason") or "The catalogue prediction needs review."),
                         support=[ids[k] for k in ("motion", "cat", "vel") if k in ids] if cat_ok else
                                 ([ids["vel"]] if v == "MOTION_WITH_CATALOGUE_OFFSET" else []),
                         contra=[ids[k] for k in ("cat", "offset") if k in ids] if diag.get("status") in
                                 ("POSITION_OFFSET","TRACK_SCATTER","RATE_DIFFERENCE") else [],
                         tests_run=["catalogue chi2", "stationary vs linear motion", "fitted vs catalogue velocity"],
                         assumptions=["Gaia/CatWISE proper motion and parallax are correct", "linear motion over the baseline"],
                         limitations=["translation-only registration"], next_step="Repeat with additional epochs and unsaturated bands to tighten the velocity."))
    stationary_rejected = v in ("APPARENT_MOTION_WITHOUT_CATALOGUE_PREDICTION", "MOTION_DETECTED_CONSISTENT_WITH_CATALOGUE",
                                "MOTION_DETECTED_INCONSISTENT_WITH_CATALOGUE", "MOTION_WITH_CATALOGUE_OFFSET", "MOTION_WITH_TRACK_SCATTER")
    hyps.append(_hyp(target, "stationary", "Stationary source (no genuine motion)",
                     "DISFAVOURED" if stationary_rejected else ("CANNOT_EXCLUDE" if review or not measurable else "CONSISTENT"),
                     "A fixed position is rejected by the linear-motion comparison." if stationary_rejected
                     else motion["verdict_reason"] if review else ("The observations are not sensitive enough to exclude a fixed position." if not measurable
                           else "No significant motion despite measurability; stationary is consistent."),
                     contra=[ids["motion"]] if stationary_rejected and "motion" in ids else [], tests_run=["stationary vs linear motion"],
                     next_step="A longer baseline increases the lever arm for motion."))
    scale = motion.get("error_scale_applied", 1.0)
    sysm = null.get("velocity_systematic_mas_yr")
    speed = motion["fitted_velocity_arcsec_yr"]["total"] if stationary_rejected else None
    if has_prediction and measurable:
        speed = motion["catalogue_velocity_arcsec_yr"]["total"]
    big = speed is not None and sysm is not None and sysm / 1e3 > 0.3 * speed
    control_summary = "Too few control stars to calibrate registration systematics."
    if null.get("status") == "COMPLETED":
        control_summary = (f"Control-star pull scatter is {null['pull_robust_std']:.2f}. The measured systematic floor is {sysm:.0f} mas/yr."
                           + (" Registration error remains a plausible contributor." if big or scale > 1.5 else ""))
    uncertain = big or scale > 1.5 or review or v in ("MOTION_WITH_CATALOGUE_OFFSET", "MOTION_WITH_TRACK_SCATTER")
    if review:
        control_summary += " " + motion["verdict_reason"]
    elif diag.get("status") in ("POSITION_OFFSET", "TRACK_SCATTER"):
        control_summary += " " + diag["reason"]
    hyps.append(_hyp(target, "registration_artifact", "Apparent motion produced by registration/astrometric error",
                     "NOT_ASSESSABLE" if null.get("status") != "COMPLETED" else ("CANNOT_EXCLUDE" if uncertain else "DISFAVOURED"),
                     control_summary,
                     contra=[ids["null"]] if "null" in ids and not uncertain else [], tests_run=["leave-one-out control-star velocity null test"],
                     tests_unavailable=[] if null.get("status") == "COMPLETED" else [("control-star null test", null.get("reason", "unavailable"))],
                     assumptions=["controls are stationary after Gaia propagation"], limitations=["translation-only model"],
                     next_step="Add controls or per-image astrometric solutions if the null scatter is large."))
    blend = ids.get("blend")
    hyps.append(_hyp(target, "blend_confusion", "Centroid dominated by a blended neighbour or unresolved companion",
                     "CANNOT_EXCLUDE", ctx.get("blend_statement") or "The available measurements leave blending unresolved.",
                     support=[blend] if blend else [], **_blend_tests(ctx),
                     next_step="Compare with higher-resolution astrometry of the components."))
    identified = bool(ref.source_id and ref.status == "RESOLVED")
    hyps.append(_hyp(target, "uncatalogued_mover", "Possibly moving uncatalogued source", "DISFAVOURED" if identified else "NOT_ASSESSABLE",
                     "An identified catalogue source accounts for the target position." if identified else
                     "The source identity remains open. The position measurements alone cannot establish a new object.",
                     tests_run=["catalogue identification"] if identified else [],
                     limitations=["applies to this target only; the blind pipeline run is reported separately"]))
    if v in ("MOTION_NOT_MEASURABLE_WITH_THESE_OBSERVATIONS", "NO_SIGNIFICANT_MOTION"):
        hyps.append(_hyp(target, insufficient_slug, "Motion measurement limits", "SUPPORTED", "The measured positions do not distinguish motion from a fixed position at the required significance.",
                         next_step="Use a longer baseline or more precise (brighter, unsaturated) epochs."))
    return hyps, ev.items, ids


def build_variable(target: str, ref: ReferenceAstrometry, var: dict, ctx: dict, *, insufficient_slug="insufficient_evidence") -> tuple[list[dict], list[dict], dict]:
    ev = Evidence(target)
    ids: dict[str, str] = {}
    v = var.get("verdict")
    best = verdict_series(var)
    ref_check = (best or {}).get("test", {}).get("control_comparison") or {}
    if best:
        t = best["test"]
        ids["var"] = ev.add("verdict_series", f"Series {best['series_id']} (detector {best['detector']}, {best['wavelength_um']:.3f} µm, {best['n_points']} points, "
                            f"{best['n_epochs']} epochs) has constant-flux χ² {t['chi2']:.1f}/{t['dof']}, equivalent to {t['sigma_equivalent']:.1f}σ formally.",
                            value=t["sigma_equivalent"], unit="sigma", group="forced_photometry",
                            direction="neutral" if v == "NO_SIGNIFICANT_VARIABILITY" else "variable", source="targets.variability")
        if ref_check:
            ids["fa"] = ev.add("matched_field_rank", ref_check["reason"], value=ref_check["adjusted_rank"],
                               group="controls", direction="variable" if ref_check["status"] == "PASSES_RANK" and v.startswith("VARIABILITY_DETECTED") else "neutral")
    cr = var.get("control_reference", {}).get("error_model", {})
    if cr.get("status") == "COMPLETED":
        ids["scale"] = ev.add("field_error_scale", f"Matched stars imply an error scale of {cr['scale']:.2f}. Applied ×{max(1., cr['scale']):.2f}.", value=cr["scale"], group="controls")
    if var.get("caveats"):
        ids["caveats"] = ev.add("caveats", "; ".join(var["caveats"]), origin="INFERRED", group="quality")
    detected = v in ("VARIABILITY_DETECTED", "VARIABILITY_DETECTED_WITH_CAVEATS")
    hyps = []
    held = [r for r in (var.get("image_checks") or {}).get("rows") or [] if r.get("held")]
    if held:
        item = held[0]
        ids["image_check"] = ev.add("local_image_check",
            f"{len(held)} readings were withheld from flux tests. {item['obs_id']} · {item['reasons'][0]}",
            value=len(held), unit="images", origin="INFERRED", group="forced_photometry", source="targets.flux_checks")
        hyps.append(_hyp(target, "image_model_effect", "Background or neighbouring light", "CANNOT_EXCLUDE",
            "The image checks failed on some exposures. A change in the sky level or nearby light could affect the measurement.",
            support=[ids["image_check"]], tests_run=["Signed flux quality checks"] +
            (["Fixed-position fit with a tilted sky plane"] if item.get("scene_snr") is not None else []),
            limitations=["Both flux estimates use the same pixels. The checks cannot identify a physical cause."],
            next_step=f"Inspect {item['obs_id']} and compare another visit at a matching wavelength."))
    if v == "NOT_ASSESSABLE":
        hyps.append(_hyp(target, insufficient_slug, "Flux measurement limits", "SUPPORTED", var.get("verdict_reason", ""),
                         tests_unavailable=[("constant-flux chi2 per comparable series", var.get("verdict_reason", ""))],
                         next_step="Obtain more epochs in the same detector/wavelength band, or unsaturated measurements."))
        for slug, title in (("intrinsic_variability", "Intrinsic variability"), ("constant_source", "Constant source"),
                            ("calibration_artifact", "Calibration or pipeline artefact")):
            hyps.append(_hyp(target, slug, title, "NOT_ASSESSABLE", "No comparable series with enough points and epochs."))
        return hyps, ev.items, ids
    hyps.append(_hyp(target, "intrinsic_variability", "Intrinsic variability of the source",
                     "SUPPORTED" if v == "VARIABILITY_DETECTED" else ("CONSISTENT" if detected else ("CANNOT_EXCLUDE" if v.startswith("SIGNIFICANT") else "DISFAVOURED")),
                     var.get("verdict_reason", ""), support=[ids[k] for k in ("var", "fa") if k in ids] if detected else [],
                     contra=[ids["var"]] if v == "NO_SIGNIFICANT_VARIABILITY" and "var" in ids else [],
                     tests_run=["constant-flux chi2 per comparable series", "matched-star scatter rank", "straight-line trend", "cross-epoch spectral comparison"],
                     tests_unavailable=[("period search", var["period_assessment"]["reason"])], assumptions=["forced PSF photometry at the reference position is unbiased"],
                     limitations=["few epochs; wavelength sampling varies by exposure"], next_step="Add epochs at matched wavelengths; compare with an independent photometric monitor."))
    art_status = "DISFAVOURED" if detected and not var.get("caveats") else "CANNOT_EXCLUDE"
    hyps.append(_hyp(target, "calibration_artifact", "Calibration, pipeline-version or bandpass differences mimic variability", art_status,
                     "Caveats remain: " + "; ".join(var["caveats"]) if var.get("caveats") else var.get("verdict_reason", ""),
                     support=[ids["caveats"]] if "caveats" in ids else [], contra=[ids["fa"]] if "fa" in ids and art_status == "DISFAVOURED" else [],
                     tests_run=["comparable-series construction", "control-star ensemble"], tests_unavailable=[("absolute calibration comparison across releases", "not modelled")]))
    hyps.append(_hyp(target, "blend_contamination", "Variability of a blended or contaminating neighbour", "CANNOT_EXCLUDE",
                     ctx.get("blend_statement") or "The available measurements leave blending unresolved.", **_blend_tests(ctx)))
    hyps.append(_hyp(target, "constant_source", "Constant source within the measurement precision", "SUPPORTED" if v == "NO_SIGNIFICANT_VARIABILITY" else ("DISFAVOURED" if detected else "CANNOT_EXCLUDE"),
                     "No series departs from a constant flux at the threshold." if v == "NO_SIGNIFICANT_VARIABILITY" else "See the variability tests.",
                     limitations=["sensitivity is limited by the flux errors; see per-series sigma"]))
    if v == "NO_SIGNIFICANT_VARIABILITY" or not detected:
        hyps.append(_hyp(target, insufficient_slug, "Flux measurement limits", "CONSISTENT", "Sampling is sparse; absence of detected variability is not a measurement of constancy."))
    return hyps, ev.items, ids


def plain_language(spec_name: str, category: str, ref: ReferenceAstrometry, analysis: dict, coverage: dict, test_status: str) -> dict:
    q = []
    if not ref.resolved:
        q.append(f"HEIMDALL could not identify {spec_name} in the reference catalogue, so no measurement was attempted.")
    elif coverage.get("n_measured", 0) == 0:
        q.append(f"SPHEREx observed the region {coverage.get('n_discovered', 0)} times but no usable measurement of {spec_name} could be made.")
    else:
        v = analysis.get("verdict")
        q.append({
            "APPARENT_MOTION_WITHOUT_CATALOGUE_PREDICTION": f"The measured positions of {spec_name} favour a moving source. Catalogue proper motion is unavailable for comparison.",
            "MOTION_DETECTED_CONSISTENT_WITH_CATALOGUE": f"{spec_name} moved across the SPHEREx images by about the amount its catalogue motion predicts.",
            "MOTION_WITH_CATALOGUE_OFFSET": f"The motion of {spec_name} follows the predicted rate with a position offset. Check the image alignment and source identity.",
            "MOTION_WITH_TRACK_SCATTER": f"The positions of {spec_name} favour motion but leave scatter around the predicted track.",
            "MOTION_NEEDS_REVIEW": f"The motion fit for {spec_name} needs review. " + (analysis.get("verdict_reason") or ""),
            "MOTION_DETECTED_INCONSISTENT_WITH_CATALOGUE": f"{spec_name} moved, but not as the catalogue predicts; instrumental and blending explanations are not yet excluded.",
            "MOTION_NOT_MEASURABLE_WITH_THESE_OBSERVATIONS": f"These SPHEREx images are not precise enough, over this time span, to measure the motion of {spec_name}.",
            "NO_SIGNIFICANT_MOTION": f"No significant motion of {spec_name} was measured.",
            "NO_SIGNIFICANT_MOTION_BUT_CATALOGUE_REJECTED": f"No motion was measured for {spec_name} although the catalogue says it should have moved; this needs checking.",
            "VARIABILITY_DETECTED": f"The brightness of {spec_name} changed between SPHEREx observations beyond what the measurement noise and comparison stars explain.",
            "VARIABILITY_DETECTED_WITH_CAVEATS": f"The brightness of {spec_name} appears to change, but caveats (see evidence) mean artefacts are not excluded.",
            "SIGNIFICANT_BUT_NOT_DISTINGUISHABLE_FROM_FIELD_SYSTEMATICS": f"The brightness measurements of {spec_name} vary beyond their formal errors. " + (analysis.get("verdict_reason") or "The available controls cannot separate intrinsic variation from field systematics."),
            "NO_SIGNIFICANT_VARIABILITY": f"No significant brightness change of {spec_name} was found in the selected observations.",
            "NOT_ASSESSABLE": f"The selected observations do not allow a valid test for {spec_name}."}.get(v, f"Result: {v}."))
    q.append("This is a measurement within stated limits, not a new finding.")
    return {"quick_answer": " ".join(q), "test_status": test_status, "deeper": "See hypotheses, evidence, tests run and unavailable tests for the underlying numbers."}
