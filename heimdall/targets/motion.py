"""Motion analysis of a target from registered per-image centroids.

Inputs are ``ImageMeasurement`` dictionaries (``measure.py``): for every image the target's centroid offset
from the catalogue-predicted position, already corrected for the image's translation registration against
Gaia control stars, with a covariance that includes the centroid fit, the registration estimate and the
catalogue prediction.

Three models are compared on the *measured* positions in a fixed tangent frame:

- ``catalogue``: the catalogue-propagated track (no free parameters). chi2 of the residuals.
- ``stationary``: constant position (2 parameters).
- ``linear``: constant velocity (4 parameters), giving a fitted angular velocity with uncertainty.

Registration error is not assumed away. The same linear fit is applied to the control stars (each with a
leave-one-out registration so the shift is not fitted to the star being tested); the robust scatter of their
fitted velocity pulls is the empirical error scale applied to the target (never below 1), and the spread of
control velocities in mas/yr is reported as the systematic floor for motion.

Angular velocity is not a physical velocity. Without a distance it is converted to nothing.
"""

from __future__ import annotations

import math
from collections import Counter

import numpy as np

from ..engine.skygeom import offsets_arcsec
from ..engine.stats import mad_std
from ..engine.temporal import build_epochs
from .astrometry import ReferenceAstrometry
from .control_series import finite, gaia_id
from .measure import ControlOffset, registration_shift
from .motion_checks import (CONSISTENT_SIGMA, DETECT_SIGMA, MIN_BASELINE_DAYS, MIN_EPOCHS, MIN_POINTS, YEAR,
                            catalogue_check, instrument_check, linear_fit as _linear_fit, sig as _sig, valid_offset, visit_check)

METHOD_VERSION = "1.1.0-provisional"
MIN_CENTROID_SNR = 8.0
MEASURABLE_SIGMA = 3.0


def usable_points(measurements: list[dict]) -> tuple[list[dict], list[dict]]:
    keep, drop = [], []
    counts = Counter(m.get("obs_id") for m in measurements)
    for m in measurements:
        why = []
        if m.get("status") != "MEASURED":
            why.append(m.get("status") or "MISSING_STATUS")
        else:
            c = m.get("centroid")
            if c is None or c.get("fit_status") != "CONVERGED":
                why.append("FINE_ASTROMETRY_NOT_GOOD" if "FINE_ASTROMETRY_NOT_GOOD" in m.get("reasons", []) else "CENTROID_NOT_CONVERGED")
            elif not finite(c.get("snr")) or c["snr"] < MIN_CENTROID_SNR:
                why.append(f"CENTROID_SNR_BELOW_{MIN_CENTROID_SNR:g}")
            if not m.get("obs_id") or counts[m["obs_id"]] != 1:
                why.append("EXPOSURE_ID_NOT_UNIQUE")
            if not finite(m.get("mjd")):
                why.append("INVALID_OBSERVATION_TIME")
            e = m.get("expected") or {}
            if not finite(e.get("ra_deg")) or not finite(e.get("dec_deg")) or abs(e["dec_deg"]) > 90:
                why.append("INVALID_REFERENCE_POSITION")
            if m.get("saturation_risk"):
                why.append("SATURATION_OR_NONLINEARITY_FLAGS")
            if m.get("corrected_offset_arcsec") is None:
                why.append("NO_CORRECTED_OFFSET")
            elif not valid_offset(m["corrected_offset_arcsec"], m.get("corrected_offset_cov_arcsec2")):
                why.append("INVALID_OFFSET_OR_COVARIANCE")
        (drop if why else keep).append({"obs_id": m.get("obs_id"), "reasons": why} if why else m)
    return keep, drop



def _tangent(ra, dec, ra0, dec0) -> np.ndarray:
    return np.asarray(offsets_arcsec(ra, dec, ra0, dec0), dtype=float)


def control_null_test(measurements: list[dict], floor_arcsec: float, target=None) -> dict:
    """Fit the same linear model to each Gaia control star with leave-one-out registration; return the velocity pulls."""
    per_control: dict[str, list[tuple[float, np.ndarray, np.ndarray]]] = {}
    for m in measurements:
        if m["status"] != "MEASURED" or not m.get("controls") or not finite(m.get("mjd")):
            continue
        counts = Counter(gaia_id(c.get("gaia_source_id")) for c in m["controls"])
        ctr = []
        for c in m["controls"]:
            sid = gaia_id(c.get("gaia_source_id"))
            if not sid or sid == gaia_id(target) or counts[sid] != 1:
                continue
            if valid_offset([c.get("d_east_arcsec"), c.get("d_north_arcsec")], c.get("cov_arcsec2")):
                ctr.append(ControlOffset(**{**c, "gaia_source_id": sid}))
        for j, c in enumerate(ctr):
            reg = registration_shift(ctr, floor_arcsec, exclude=j)
            if reg["status"] != "ESTIMATED":
                continue
            d = np.array([c.d_east_arcsec, c.d_north_arcsec]) - np.asarray(reg["shift_arcsec"])
            cov = np.asarray(c.cov_arcsec2) + np.asarray(reg["cov_arcsec2"])
            per_control.setdefault(c.gaia_source_id, []).append((float(m["mjd"]), d, cov))
    pulls, vel = [], []
    rows = []
    for gid, pts in per_control.items():
        mjds = np.array([p[0] for p in pts])
        if len(pts) < MIN_POINTS or (mjds.max() - mjds.min()) < MIN_BASELINE_DAYS:
            continue
        t = (mjds - mjds.mean()) / YEAR
        pos = np.array([p[1] for p in pts])
        covs = [p[2] for p in pts]
        beta, cov, chi2 = _linear_fit(t, pos, covs, True)
        zx, zy = beta[2] / math.sqrt(cov[2, 2]), beta[3] / math.sqrt(cov[3, 3])
        pulls += [float(zx), float(zy)]
        vel.append(beta[2:].tolist())
        rows.append({"gaia_source_id": gid, "n_points": len(pts), "velocity_east_mas_yr": beta[2] * 1e3, "velocity_north_mas_yr": beta[3] * 1e3,
                     "pull_east": float(zx), "pull_north": float(zy)})
    if len(rows) < 4:
        return {"status": "NOT_ASSESSABLE", "n_controls": len(rows), "error_scale": 1.0, "controls": rows,
                "reason": "fewer than 4 control stars with enough points and baseline; the null scatter cannot be estimated"}
    pulls_a = np.array(pulls)
    scale = max(1.0, float(mad_std(pulls_a)))
    v = np.array(vel) * 1e3
    return {"status": "COMPLETED", "n_controls": len(rows), "n_pulls": len(pulls), "pull_robust_std": float(mad_std(pulls_a)),
            "pull_rms": float(np.sqrt(np.mean(pulls_a ** 2))), "error_scale": scale,
            "velocity_systematic_mas_yr": float(np.sqrt(np.mean(v ** 2))), "controls": rows,
            "meaning": "stationary stars should give pulls with unit scatter; a larger scatter is registration or centroid error not in the formal covariance"}


def legacy_coordinate_fit(reference: dict, motion: dict) -> bool:
    """Older coordinate-only results included the fixed input position as a catalogue prediction."""
    return (reference.get("status") == "COORDINATE_ONLY" and motion.get("status") == "COMPLETED"
            and "catalogue_comparison_available" not in motion)


def analyse_motion(measurements: list[dict], ref: ReferenceAstrometry, floor_arcsec: float, *,
                   mjd_ref: float | None = None, epoch_gap_days: float = 5.0) -> dict:
    keep, dropped = usable_points(measurements)
    out: dict = {"method_id": "target_motion", "method_version": METHOD_VERSION, "n_images": len(measurements), "n_usable": len(keep),
                 "excluded": dropped, "units": {"position": "arcsec (tangent plane, east/north)", "velocity": "arcsec/yr (angular, not physical)"}}
    mjds = np.array([m["mjd"] for m in keep], dtype=float)
    epochs, epoch_index = build_epochs([(m["obs_id"], m["mjd"]) for m in keep], epoch_gap_days)
    baseline = float(mjds.max() - mjds.min()) if len(mjds) else 0.0
    out.update(n_epochs=len(epochs), baseline_days=baseline)
    reasons = []
    if len(keep) < MIN_POINTS:
        reasons.append(f"FEWER_THAN_{MIN_POINTS}_USABLE_POINTS")
    if len(epochs) < MIN_EPOCHS:
        reasons.append(f"FEWER_THAN_{MIN_EPOCHS}_EPOCHS")
    if baseline < MIN_BASELINE_DAYS:
        reasons.append(f"BASELINE_BELOW_{MIN_BASELINE_DAYS:g}_DAYS")
    null = control_null_test(keep, floor_arcsec, ref.source_id if ref.catalogue == "Gaia DR3" else None)
    out["control_null_test"] = null
    if reasons:
        out.update(status="NOT_ASSESSABLE", reasons=reasons, verdict="NOT_ASSESSABLE")
        return out
    scale = null.get("error_scale", 1.0)
    t0 = mjd_ref if mjd_ref is not None else float(np.median(mjds))
    exp0 = ref.at_mjd(t0)
    pos, covs, t_yr, exp_off = [], [], [], []
    for m in keep:
        e = m["expected"]
        eo = _tangent(e["ra_deg"], e["dec_deg"], exp0.ra_deg, exp0.dec_deg)
        r = np.asarray(m["corrected_offset_arcsec"])
        pos.append(eo + r)
        exp_off.append(eo)
        covs.append(np.asarray(m["corrected_offset_cov_arcsec2"]) * scale ** 2)
        t_yr.append((m["mjd"] - t0) / YEAR)
    pos, exp_off, t_yr = np.array(pos), np.array(exp_off), np.array(t_yr)
    _, _, chi2_stat = _linear_fit(t_yr, pos, covs, False)
    beta_l, cov_l, chi2_lin = _linear_fit(t_yr, pos, covs, True)
    v_fit, sig_v = beta_l[2:], np.sqrt(np.diag(cov_l)[2:])
    s_stat_vs_lin = _sig(chi2_stat - chi2_lin, 2)
    motion_sigma = (s_stat_vs_lin or {}).get("sigma_equivalent") or 0.0
    detected = motion_sigma >= DETECT_SIGMA
    has_prediction = ref.has_proper_motion and ref.status != "COORDINATE_ONLY"
    sig_disp = float(np.linalg.norm(sig_v) * baseline / YEAR)
    out.update(
        status="COMPLETED", reasons=[], reference_mjd=t0, error_scale_applied=scale,
        fitted_velocity_arcsec_yr={"east": float(v_fit[0]), "north": float(v_fit[1]), "sigma_east": float(sig_v[0]), "sigma_north": float(sig_v[1]),
                                   "total": float(np.hypot(*v_fit))},
        displacement_uncertainty_arcsec=sig_disp, catalogue_comparison_available=has_prediction,
        chi2={"stationary": _sig(chi2_stat, 2 * len(keep) - 2), "linear": _sig(chi2_lin, 2 * len(keep) - 4), "stationary_vs_linear": s_stat_vs_lin},
        motion_detection_sigma=motion_sigma, thresholds={"detect_sigma": DETECT_SIGMA, "catalogue_rejected_sigma": CONSISTENT_SIGMA},
        track=[{"obs_id": m["obs_id"], "mjd": m["mjd"], "measured_offset_arcsec": pos[i].tolist(),
                "epoch_index": epoch_index[m["obs_id"]], "linear_offset_arcsec": (beta_l[:2]+t_yr[i]*v_fit).tolist(),
                "linear_residual_arcsec": (pos[i]-beta_l[:2]-t_yr[i]*v_fit).tolist(),
                "covariance_arcsec2": covs[i].tolist(),
                "sigma_arcsec": [math.sqrt(covs[i][0, 0]), math.sqrt(covs[i][1, 1])],
                "wavelength_um": m.get("wavelength_um"), "detector": m.get("detector")} for i, m in enumerate(keep)],
        limitations=["translation-only registration", "controls assumed stationary after Gaia propagation",
                     "angular motion only; no distance, orbit or physical velocity is derived",
                     "centroids are not deblended from neighbours; see per-image contamination",
                     "formal tests use independent image covariance blocks. Shared calibration and catalogue errors may persist."])
    out["visit_check"] = visit_check(keep, epochs, t_yr, pos, covs, v_fit, exp_off if has_prediction else None)
    out["instrument_check"] = instrument_check(keep, t_yr, pos, covs)
    out["epoch_gap_days"] = epoch_gap_days
    cautions = []
    if detected and out["instrument_check"]["status"] in ("CONFOUNDED", "BELOW_THRESHOLD"):
        cautions.append(out["instrument_check"]["reason"])
    if detected and out["visit_check"].get("flagged_epochs") and out["visit_check"]["n_retained"] < out["visit_check"]["n_tested"]:
        cautions.append("At least one visit departs from its prediction and the motion loses support in a visit omission.")
    if detected and out["chi2"]["linear"]["sigma_equivalent"] >= DETECT_SIGMA:
        cautions.append("A straight line leaves excess scatter. Check for blends, shifts, parallax or curved motion.")
    out["review_reasons"] = cautions
    if not has_prediction:
        out["verdict"] = "APPARENT_MOTION_WITHOUT_CATALOGUE_PREDICTION" if detected else "NO_SIGNIFICANT_MOTION"
        if cautions:
            out.update(verdict="MOTION_NEEDS_REVIEW", verdict_reason=" ".join(cautions))
        out["limitations"].append("No catalogue proper-motion prediction is available. The fit compares measured positions with a stationary model.")
        return out

    resid = pos - exp_off
    chi2_cat = float(sum(resid[i] @ np.linalg.inv(covs[i]) @ resid[i] for i in range(len(keep))))
    # Fit the propagated, potentially curved prediction with the same cadence AND weights.
    cat_beta, _, _ = _linear_fit(t_yr, exp_off, covs, True)
    v_cat = cat_beta[2:]
    dv = v_fit - v_cat
    pull_cat = float(math.sqrt(dv @ np.linalg.inv(cov_l[2:, 2:]) @ dv))
    span_yr = baseline / YEAR
    disp_expected = float(np.hypot(*v_cat) * span_yr)
    s_cat = _sig(chi2_cat, 2 * len(keep))
    check = catalogue_check(t_yr, pos, exp_off, covs, chi2_cat)
    out["catalogue_check"] = check
    cat_sigma = (s_cat or {}).get("sigma_equivalent") or 0.0
    measurable = bool(sig_disp > 0 and disp_expected / sig_disp >= MEASURABLE_SIGMA)
    if cautions:
        verdict = "MOTION_NEEDS_REVIEW"
        out["verdict_reason"] = " ".join(cautions)
    elif detected and cat_sigma < CONSISTENT_SIGMA:
        verdict = "MOTION_DETECTED_CONSISTENT_WITH_CATALOGUE"
    elif detected and check["status"] == "POSITION_OFFSET":
        verdict = "MOTION_WITH_CATALOGUE_OFFSET"
    elif detected and check["status"] == "TRACK_SCATTER":
        verdict = "MOTION_WITH_TRACK_SCATTER"
    elif detected:
        verdict = "MOTION_DETECTED_INCONSISTENT_WITH_CATALOGUE"
    elif measurable and cat_sigma >= CONSISTENT_SIGMA:
        verdict = "NO_SIGNIFICANT_MOTION_BUT_CATALOGUE_REJECTED"
    elif not measurable:
        verdict = "MOTION_NOT_MEASURABLE_WITH_THESE_OBSERVATIONS"
    else:
        verdict = "NO_SIGNIFICANT_MOTION"
    out.update(verdict=verdict, catalogue_velocity_arcsec_yr={"east": float(v_cat[0]), "north": float(v_cat[1]), "total": float(np.hypot(*v_cat))},
               velocity_difference_pull_sigma=pull_cat, expected_displacement_arcsec=disp_expected, measurable=measurable,
               measurable_criterion=f"expected displacement over the baseline / its uncertainty >= {MEASURABLE_SIGMA:g}",
               residual_rms_arcsec=float(np.sqrt(np.mean(resid ** 2))))
    out["chi2"]["catalogue"] = s_cat
    for i, point in enumerate(out["track"]):
        point.update(expected_offset_arcsec=exp_off[i].tolist(), residual_arcsec=resid[i].tolist())
    return out
