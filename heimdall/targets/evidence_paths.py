"""Evidence-specific checks that can be opened without starting a new analysis.

Keep these separate from admissible claims. A suggested comparison is never evidence for its own premise.
"""

from __future__ import annotations

from .neighbours import assess_neighbours
from .coverage import eligible_count


def evidence_paths(result: dict) -> list[dict]:
    """Produce ordered inspection paths with references to *this* investigation only."""
    paths = []
    rows = result.get("measurements") or []
    measured = [m for m in rows if m.get("status") == "MEASURED"]
    sat = [m for m in measured if m.get("saturation_risk")]
    reference = result.get("reference") or {}
    analyses = result.get("analyses") or {}
    motion, var = analyses.get("motion") or {}, analyses.get("variability") or {}
    field = result.get("field_catalogue") or {}
    blind = result.get("blind_pipeline") or {}
    selection = result.get("selection") or {}
    local = result.get("data_origin") == "SYNTHETIC" or (result.get("discovery") or {}).get("source_id") == "local-fits"
    source = result.get("investigation_id")

    def add(problem, title, why, check, kind, link, ref=None):
        paths.append({"problem": problem, "title": title, "finding": why, "test": check,
                      "destination": kind, "label": link, "ref": ref, "from_investigation": source})

    if (result.get("status") or {}).get("execution") == "BLOCKED":
        add("blocked", "Acquisition stopped", (result.get("status") or {}).get("reason", "No usable result."),
            "Check the failure record before requesting data again.", "provenance", "Inspect the failed inputs")
    if reference.get("status") in {"UNRESOLVED", "AMBIGUOUS"}:
        add("identity", "Resolve the source identity", reference.get("reason") or "The catalogue does not identify a unique source.",
            "Check the candidate positions and proper motions before assigning any measurements to a named object.",
            "reference", "Inspect catalogue candidates")
    if sat and len(sat) * 2 >= len(measured):
        d = sorted({m["detector"] for m in sat if m.get("detector")})
        detectors = " on " + ", ".join(f"D{k}" for k in d) if d else ""
        add("saturation", "Detector response limits this test",
            f"{len(sat)} of {len(measured)} measured images have saturation or non-linearity flags{detectors}.",
            "Check the flagged pixels near the source. Try a less affected detector before adding visits at this wavelength.",
            "observation", "Inspect a flagged exposure", sat[0].get("obs_id"))
    for b in (var.get("signed_repeats") or {}).get("bands") or []:
        test = (b.get("estimate") or {}).get("pixel_stress") or {}
        if b.get("status") != "CHECK_PIXELS" or test.get("coverage") != "COMPLETE":
            continue
        example = test["inspect"]
        before, after = test["reference"]["snr"], example["snr"]
        add("pixel_dependence", f"Check the {b['minimum_um']:.4f} µm reading",
            f"{test['reason']} Combined local S/N {before:.2f} → {after:.2f}.",
            "Inspect the marked pixel and the other visits. Compare the exposure with an independent image.",
            "repeat_pixel", "Trace the pixel on the sky", b["band_id"])
        break
    checks = var.get("image_checks") or {}
    flagged = [x for x in checks.get("rows") or [] if x.get("held") and x.get("reasons")]
    if flagged:
        first = flagged[0]
        reading = f" S/N {first['snr']:.1f}"
        if first.get("scene_snr") is not None:
            reading += f" changes to {first['scene_snr']:.1f} in the local fit."
        else:
            reading += " in the original fit."
        add("flux_quality", "Check the withheld brightness readings", first["reasons"][0] + reading,
            "Compare the measured pixels with the sky and source model. Check the nearby positions for a common offset."
            if first.get("scene_snr") is not None else "Check this image for neighbouring light and masking before repeating the fit.",
            "observation", "Inspect the most affected exposure", first["obs_id"])
    if field.get("status") in ("FAILED", "OFFLINE_NOT_CACHED"):
        add("catalogue", "Field-star check missing", "The Gaia field query did not return a usable catalogue.",
            "Registration and contamination remain uncertain. Check the catalogue response before attributing changes to the target.",
            "reference", "Inspect the field query")
    ref = var.get("control_reference") or {}
    if var.get("verdict") == "SIGNIFICANT_BUT_NOT_DISTINGUISHABLE_FROM_FIELD_SYSTEMATICS" or (
            str(var.get("verdict")).startswith("VARIABILITY_DETECTED") and ref.get("status") != "PASSES_RANK"):
        n = ref.get("n_control_series_completed")
        detail = " " + ref["reason"] if ref.get("reason") else (f" Only {n} comparison series completed." if isinstance(n, int) and n < 5 else "")
        add("systematics", "Check the field before attributing the change",
            "A brightness change passed the formal threshold. Calibration or nearby light could still explain it." + detail,
            "Compare the affected visits with field stars and check the image fit at the same wavelength.",
            "review", "Inspect exposure quality and comparison stars")
    if reference.get("status") == "COORDINATE_ONLY":
        add("position", "Position-only measurement", "The input is a sky position without a secure catalogue track.",
            "Check the field for nearby peaks before connecting measurements across visits. A stationary reference does not imply a stationary source.",
            "reference", "Inspect the position and catalogue search")
    visits = motion.get("visit_check") or {}
    shift = motion.get("catalogue_check") or {}
    if motion.get("review_reasons"):
        add("motion_review", "Check whether the motion holds up", " ".join(motion["review_reasons"]),
            "Inspect the visits and compare images from each detector.", "chart", "Inspect position residuals", "residuals")
    elif shift.get("status") in ("POSITION_OFFSET", "TRACK_SCATTER", "RATE_DIFFERENCE"):
        add("track_mismatch", "Separate position and velocity", shift["reason"],
            "Inspect the measured offsets and their dependence on time and detector.", "chart", "Inspect position residuals", "residuals")
    if visits.get("flagged_epochs"):
        visit = next(e for e in visits["visits"] if e["epoch_index"] == visits["largest_prediction_error_epoch"])
        add("visit_outlier", "Inspect the least predictable visit",
            f"The other epochs predict a different position near MJD {visit['mjd_start']:.2f}.",
            "Look for local blends, image flags and shifts in the comparison stars.", "observation", "Inspect this visit", visit["obs_ids"][0])
    if motion.get("verdict") == "NOT_ASSESSABLE" and measured:
        m, epochs = motion.get("n_usable"), motion.get("n_epochs")
        detail = (f"{m} usable positions across {epochs} epochs." if m is not None and epochs is not None
                  else "Too few positions or too short a time span for the fit.")
        excluded = [e for e in motion.get("excluded") or [] if isinstance(e, dict) and e.get("obs_id")]
        add("motion_sampling", "Check the motion baseline", detail,
            "Inspect rejected centroids and the gap between usable visits. A longer span helps only if both endpoints are measurable.",
            "observation" if excluded else "chart", "Inspect an excluded centroid" if excluded else "Inspect observation times",
            excluded[0]["obs_id"] if excluded else "observations")
    if var.get("verdict") in {"NOT_ASSESSABLE", "NO_SIGNIFICANT_VARIABILITY"} and measured:
        n = var.get("n_points_usable", 0)
        testable = var.get("verdict") == "NO_SIGNIFICANT_VARIABILITY"
        detail = (f"{n} usable brightness measurements. No comparable series passed the change threshold." if testable else
                  f"{n} usable brightness measurements. No matching band had enough comparable visits.")
        add("cadence", "Check the observing cadence" if n else "No usable brightness samples", detail,
            "Test which changes the actual visit times could reveal." if n else "Inspect the image flags before trying a different band.",
            "sensitivity" if n else "evidence", "Test a period and amplitude" if n else "Inspect observation flags")
    nearby = assess_neighbours(result)
    if nearby["bright_neighbours"] or nearby["n_missing_ratios"]:
        m = next((m for m in measured if m.get("contamination")), None)
        if m:
            add("blend", "Check for blended light", nearby["summary"],
                "Inspect nearby sources in the footprint. Optical brightness does not predict the infrared flux ratio.",
                "observation", "Inspect the source footprint", m.get("obs_id"))
    if blind.get("status") == "FAILED":
        add("blind_failed", "Blind search unavailable", "The saved blind search failed. The targeted measurements are separate.",
            "Check the recorded error. A new field search can test for sources without fixing the target position.",
            "provenance", "Inspect the blind search record")
    elif blind.get("run_id"):
        counts = blind.get("blind_detection_near_expected_target") or {}
        n, total = counts.get("n_with_blind_detection"), counts.get("n_images_covered")
        summary = (f"The blind search found a nearby peak in {n} of {total} covered images." if total and n is not None
                   else "A blind field search was recorded on the same exposures.")
        add("blind", "Cross-check without a target prior", summary,
            "Inspect the closest peaks and neighbouring sources. This search uses the same pixels and cannot independently confirm the target.",
            "run", "Open the blind field", blind["run_id"])
    if selection.get("n_missing_time") and not selection.get("n_timed_unique"):
        add("missing_dates", "Exposure dates are missing",
            f"{selection['n_missing_time']} archive rows lack a usable time.",
            "Check the discovery metadata. Dated exposures are needed to place a moving target or compare visits.",
            "provenance", "Inspect the selection record")
    exhausted = selection.get("n_selected") is not None and eligible_count(selection) == selection.get("n_selected")
    if (not measured or exhausted) and not local:
        add("coverage", "Check the wider sky" if not measured else "All eligible indexed exposures selected",
            "There are no measured images here." if not measured else "Raising the image cap alone cannot add observations in this selection.",
            "Inspect the surrounding coverage and detector filters.", "coverage", "Open a coverage search")
    if not paths and measured:
        add("inspect", "Verify the measurement", f"{len(measured)} images contain a measurement.",
            "Compare observations and check the quality of the image fits.", "review", "Inspect exposure quality")
    return paths
