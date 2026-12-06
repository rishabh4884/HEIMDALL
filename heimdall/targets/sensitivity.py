"""Conditional power of a constant-flux test at the times of one saved passband series."""

import math

import numpy as np
from scipy.stats import chi2, ncx2

PHASE_COUNT = 128
FALSE_ALARM = 0.01


def _finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _series_power(series, period_days, amplitude):
    test = series.get("test") or {}
    points = series.get("points") or []
    row = {k: series.get(k) for k in ("series_id", "detector", "release", "wavelength_um", "n_epochs")}
    row["obs_ids"] = [p.get("obs_id") for p in points]
    row["n_points"] = len(points)
    comparability = (series.get("comparability") or {}).get("status")
    row["comparability"] = comparability or "Not recorded in this version"
    mean = test.get("weighted_mean_ujy")
    if test.get("status") != "COMPLETED" or comparability == "NOT_COMPARABLE":
        return row | {"reason": "This series lacks a completed, eligible constant-flux test."}
    if not _finite(mean) or mean <= 0:
        return row | {"reason": "A positive reference flux is needed for a fractional amplitude."}
    if (len(points) < 3 or len(set(row["obs_ids"])) != len(points) or not all(row["obs_ids"])
            or not all(_finite(p.get("mjd")) and _finite(p.get("flux_sigma_ujy")) and p["flux_sigma_ujy"] > 0 for p in points)):
        return row | {"reason": "At least three distinct exposures with saved times and positive flux errors are needed."}
    mjd = np.array([p["mjd"] for p in points])
    if np.ptp(mjd) == 0:
        return row | {"reason": "The exposures have only one distinct observation time."}
    sigma = np.array([p["flux_sigma_ujy"] for p in points])
    phases = np.arange(PHASE_COUNT) / PHASE_COUNT
    fractions = np.remainder(mjd - mjd.min(), period_days) / period_days
    signal = amplitude * mean * np.sin(2 * np.pi * (phases[:, None] + fractions))
    # Remove the fitted constant by weighted projection. Saved series errors already include
    # the field scale. Relative weights prevent overflow when forming the weighted mean.
    weights = (sigma.min() / sigma) ** 2
    centered = signal - np.average(signal, axis=1, weights=weights)[:, None]
    noncentrality = np.sum((centered / sigma) ** 2, axis=1)
    dof = len(points) - 1
    threshold = chi2.isf(FALSE_ALARM, dof)
    power = ncx2.sf(threshold, dof, noncentrality)
    if not np.all(np.isfinite(power)):
        return row | {"reason": "The recorded flux and uncertainty exceed the numerical range of this model."}
    return row | {"phase_mean_power": float(np.mean(power)), "phase_min_power": float(power.min()),
                  "phase_max_power": float(power.max()), "baseline_days": float(np.ptp(mjd)), "reference_flux_ujy": mean,
                  "semi_amplitude_ujy": amplitude * mean}


def sensitivity(result, period_days=30.0, amplitude_pct=5.0):
    """An observing-design calculation. Carries no detection or period-search claim."""
    if not (_finite(period_days) and 0.01 <= period_days <= 36525 and _finite(amplitude_pct) and 0 <= amplitude_pct <= 100):
        raise ValueError("Period must be 0.01–36525 days and semi-amplitude 0–100%.")
    variability = (result.get("analyses") or {}).get("variability") or {}
    rows = [_series_power(s, period_days, amplitude_pct / 100) for s in variability.get("series") or []]
    return {"schema": "heimdall.cadence_sensitivity/1.0", "investigation_id": result.get("investigation_id"),
            "data_origin": result.get("data_origin"), "period_days": period_days, "semi_amplitude_pct": amplitude_pct,
            "false_alarm_per_series": FALSE_ALARM, "n_sampled_phases": PHASE_COUNT, "series": rows,
            "assumptions": "Sinusoidal flux, independent Gaussian errors fixed at the saved per-exposure uncertainties, and uniformly sampled starting phase. Correlated systematics and source confusion are outside this model."}
