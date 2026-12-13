"""Conditional checks of the same centroid data used by the motion fit.

All positions are east/north offsets in arcseconds. All velocities are in
arcseconds per Julian year. Tests share inputs and are never independent
confirmations. Each 2x2 covariance block retains its off-diagonal term.
"""
from __future__ import annotations

import math

import numpy as np
from scipy.linalg import block_diag

from ..engine.stats import bonferroni, chi2_significance

MIN_POINTS = 3
MIN_EPOCHS = 2
MIN_BASELINE_DAYS = 20.0
DETECT_SIGMA = 5.0
CONSISTENT_SIGMA = 3.0
YEAR = 365.25


def valid_offset(pair, cov) -> bool:
    try:
        pair, cov = np.asarray(pair, dtype=float), np.asarray(cov, dtype=float)
        if (pair.shape != (2,) or cov.shape != (2, 2) or not np.isfinite(pair).all() or not np.isfinite(cov).all()
                or not np.allclose(cov, cov.T, rtol=1e-10, atol=1e-15)):
            return False
        eig = np.linalg.eigvalsh(cov)
        return bool(eig[0] > 0 and eig[0] > 1e-12 * eig[1])
    except (ValueError, TypeError, np.linalg.LinAlgError):
        return False


def sig(stat: float, dof: int) -> dict | None:
    if dof <= 0 or not math.isfinite(stat):
        return None
    s = chi2_significance(max(0., float(stat)), int(dof))
    return {"statistic": s.statistic, "dof": int(dof), "p_value": s.p_value,
            "log10_p": s.log10_p, "sigma_equivalent": s.sigma_equivalent}


def _fit(design, pos, covs):
    # Whiten both coordinates together. Solve a small tall system rather than
    # forming the (2N)² weight matrix for every refit.
    L = np.linalg.cholesky(np.asarray(covs))
    y = np.linalg.solve(L, pos[:, :, None]).reshape(-1)
    x = np.linalg.solve(L, design.reshape(len(pos), 2, -1)).reshape(len(y), -1)
    q, r = np.linalg.qr(x, mode="reduced")
    beta = np.linalg.solve(r, q.T @ y)
    inverse = np.linalg.inv(r)
    residual = y - x @ beta
    return beta, inverse @ inverse.T, float(residual @ residual)


def _design(t_yr, free_velocity=True):
    columns = np.column_stack((np.ones(len(t_yr)), t_yr)) if free_velocity else np.ones((len(t_yr),1))
    return np.kron(columns, np.eye(2))


def linear_fit(t_yr, pos, covs, free_velocity):
    return _fit(_design(t_yr, free_velocity), pos, covs)


def catalogue_check(t, pos, expected, covs, chi2):
    """Decompose absolute misfit into offset, additional linear drift and remaining scatter.

    The expected track (including any parallax) has the same cadence and
    weights as the fitted track. Only its residuals are modelled here.
    """
    residual = pos - expected
    offset, offset_cov, shifted_chi = linear_fit(t, residual, covs, False)
    fit, covariance, rest = linear_fit(t, residual, covs, True)
    shift = sig(chi2 - shifted_chi, 2)
    drift = sig(shifted_chi - rest, 2)
    scatter = sig(rest, 2*len(t)-4)
    after_shift = sig(shifted_chi, 2*len(t)-2)
    total = sig(chi2, 2*len(t))
    discrepant = total["sigma_equivalent"] >= CONSISTENT_SIGMA
    if not discrepant:
        code = "TRACK_COMPATIBLE"
        reason = "The measured positions fit the propagated catalogue track within the recorded uncertainties."
    elif drift["sigma_equivalent"] >= CONSISTENT_SIGMA:
        code = "RATE_DIFFERENCE"
        reason = "The positions drift relative to the predicted track even after allowing a constant offset."
    elif after_shift["sigma_equivalent"] < CONSISTENT_SIGMA and shift["sigma_equivalent"] >= CONSISTENT_SIGMA:
        code = "POSITION_OFFSET"
        reason = "A constant shift aligns the positions with the prediction. The velocity difference stays below the threshold."
    else:
        code = "TRACK_SCATTER"
        reason = "The measured positions miss the predicted track. A different velocity alone does not explain the mismatch."
    return {"status": code, "reason": reason, "absolute_track": total,
            "offset_arcsec": offset.tolist(), "offset_cov_arcsec2": offset_cov.tolist(), "offset_test": shift,
            "after_offset": after_shift, "drift_arcsec_yr": fit[2:].tolist(),
            "drift_cov_arcsec2_yr2": covariance[2:, 2:].tolist(), "drift_test": drift, "remaining_scatter": scatter,
            "note": "The tests share centroids. An offset can reflect astrometry, blending or source identity. "
                    "A catalogue discrepancy alone does not identify a physical cause."}


def instrument_check(measurements, t, pos, covs):
    """Allow a separate position zero point per detector, release and processing version."""
    keys = [(str(m.get("detector") or "?"), m.get("release") or "?", m.get("pipeline_version") or "?") for m in measurements]
    unique = sorted(set(keys))
    if len(unique) <= 1:
        return {"status": "SINGLE_GROUP", "reason": "All positions share one detector and processing group."}
    tags = np.array([unique.index(k) for k in keys])
    groups = []
    for j,(detector, release, pipeline) in enumerate(unique):
        inside = tags == j
        groups.append({"detector": detector, "release": release, "pipeline_version": pipeline,
                       "n": int(inside.sum()), "baseline_days": float(np.ptp(t[inside])*YEAR),
                       "obs_ids": [m["obs_id"] for m, ok in zip(measurements, inside) if ok]})
    if max(g["baseline_days"] for g in groups) < MIN_BASELINE_DAYS or len(t) <= len(groups)+1:
        return {"status": "CONFOUNDED", "groups": groups,
                "reason": "The visits cannot separate a change of detector or processing from motion. Repeat a group over a longer baseline."}
    fixed = np.eye(len(unique))[tags]
    _, _, chi0 = _fit(np.kron(fixed, np.eye(2)), pos, covs)
    fit, covariance, chi1 = _fit(np.kron(np.column_stack((fixed, t)), np.eye(2)), pos, covs)
    result = sig(chi0-chi1, 2)
    ok = result["sigma_equivalent"] >= DETECT_SIGMA
    return {"status": "RETAINED" if ok else "BELOW_THRESHOLD", "groups": groups, "test": result,
            "velocity_arcsec_yr": fit[-2:].tolist(), "velocity_cov_arcsec2_yr2": covariance[-2:,-2:].tolist(),
            "reason": "Motion remains above threshold after allowing a position offset for each group." if ok else
                      "Motion falls below threshold when each detector and processing group can have a separate position offset."}


def visit_check(measurements, epochs, t, pos, covs, velocity, catalogue=None):
    """Omit each entire observing epoch. The field calibration stays fixed.

    Joint prediction errors for a held-out group include the full predictive
    covariance of the fit. Shared calibration between epochs is not modelled.
    """
    rows, tested = [], []
    covs = np.asarray(covs)
    for ep in epochs:
        ids = set(ep.obs_ids)
        omit = np.array([m["obs_id"] in ids for m in measurements])
        keep = ~omit
        row = {"epoch_index": ep.index, "obs_ids": ep.obs_ids, "mjd_start": ep.mjd_start, "mjd_end": ep.mjd_end,
               "remaining_points": int(keep.sum()), "baseline_days": float(np.ptp(t[keep])*YEAR) if keep.any() else 0.}
        rows.append(row)
        if keep.sum() < MIN_POINTS or len(epochs)-1 < MIN_EPOCHS or row["baseline_days"] < MIN_BASELINE_DAYS:
            row.update(status="TOO_SHORT", reason="The remaining positions do not meet the motion sampling requirements.")
            continue
        _, _, fixed = linear_fit(t[keep], pos[keep], covs[keep], False)
        beta, cov, moving = linear_fit(t[keep], pos[keep], covs[keep], True)
        design = _design(t[omit])
        error = pos[omit].ravel() - design @ beta
        predicted_cov = block_diag(*covs[omit]) + design @ cov @ design.T
        cost = float(error @ np.linalg.solve(predicted_cov, error))
        withheld = chi2_significance(max(0.,cost), len(error))
        sigma = sig(fixed-moving, 2)["sigma_equivalent"]
        row.update(status="COMPLETED", motion_sigma=sigma, above_threshold=sigma >= DETECT_SIGMA,
                   velocity_arcsec_yr=beta[2:].tolist(), speed_arcsec_yr=float(np.linalg.norm(beta[2:])),
                   velocity_change_arcsec_yr=float(np.linalg.norm(beta[2:] - velocity)),
                   withheld_chi2=cost, withheld_dof=len(error), prediction_sigma=withheld.sigma_equivalent,
                   prediction_residual_arcsec=error.reshape(-1,2).tolist())
        if catalogue is not None:
            d = pos[keep] - catalogue[keep]
            chi = np.einsum("ni,nij,nj->", d, np.linalg.inv(covs[keep]), d)
            row["catalogue_sigma"] = sig(chi,2*len(d))["sigma_equivalent"]
        tested.append((row, withheld))
    result = {"status": "COMPLETED" if tested else "INSUFFICIENT_EPOCHS", "n_epochs": len(rows), "n_tested": len(tested),
              "n_retained": sum(row["above_threshold"] for row,_ in tested), "visits": rows,
              "note": "Refits omit one whole epoch at a time. The error scale stays fixed. Overlapping refits are not independent."}
    if tested:
        for row, withheld in tested:
            row["adjusted_prediction_sigma"] = bonferroni(withheld, len(tested)).sigma_equivalent
        worst = max(tested, key=lambda item: item[0]["prediction_sigma"])[0]
        biggest = max(tested, key=lambda item: item[0]["velocity_change_arcsec_yr"])[0]
        speeds = [row["speed_arcsec_yr"] for row,_ in tested]
        result.update(minimum_motion_sigma=min(row["motion_sigma"] for row,_ in tested),
                      speed_range_arcsec_yr=[min(speeds), max(speeds)], largest_shift_epoch=biggest["epoch_index"],
                      largest_prediction_error_epoch=worst["epoch_index"],
                      flagged_epochs=[row["epoch_index"] for row,_ in tested if row["adjusted_prediction_sigma"] >= CONSISTENT_SIGMA])
    return result
