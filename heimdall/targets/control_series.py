"""Field comparisons on the exact exposures of a target series.

This is a descriptive reference rank. The stars share images, and can have
different colours and noise properties. They are not independent draws from
a known null or a calibrated false-alarm probability.
"""
from __future__ import annotations

import math
import re
from collections import Counter, defaultdict
from dataclasses import replace

from ..engine.temporal import ComparableSeries, build_series, photometric_error_model, variability_test

MIN_CONTROL_SERIES = 5  # reporting floor for the historical, raw exceedance fraction
MIN_SNR = 3.0
RANK_LIMIT = 0.05
DETECT_SIGMA = 5.0


def gaia_id(value) -> str:
    """Preserve long integer identifiers. A floating point ID may already have lost bits."""
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        return ""
    return re.sub(r"^Gaia\s+DR3\s+", "", str(value).strip(), flags=re.IGNORECASE).strip()


def finite(x) -> bool:
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def _matched(series, measurements, fraction, target_id):
    stars = defaultdict(list)
    excluded = Counter()
    ids = set()
    for target in series.points:
        rows = measurements[target.obs_id].get("control_fluxes") or []
        counts = Counter(gaia_id(c.get("gaia_source_id")) for c in rows)
        for c in rows:
            sid = gaia_id(c.get("gaia_source_id"))
            if not sid or sid == target_id or counts[sid] != 1:
                excluded["identity_rows"] += 1
                continue
            ids.add(sid)
            flux, err = c.get("flux_ujy"), c.get("flux_sigma_ujy")
            wave, width = c.get("wavelength_um"), c.get("bandwidth_um")
            if (not all(finite(x) and x > 0 for x in (flux, err, wave, width))
                    or not math.isfinite(flux / err) or flux / err < MIN_SNR or c.get("saturation_risk")
                    or c.get("status", "MEASURED") != "MEASURED"):
                excluded["quality_rows"] += 1
                continue
            if abs(wave - target.wavelength_um) > fraction * min(width, target.bandwidth_um):
                excluded["passband_rows"] += 1
                continue
            stars[sid].append(replace(target, flux_ujy=flux, flux_sigma_ujy=err, wavelength_um=wave,
                                      bandwidth_um=width, wavelength_source=None, peak_flags=[]))
    matched = {}
    for sid in sorted(ids):
        if len(stars[sid]) != len(series.points):
            excluded["incomplete_stars"] += 1
            continue
        bands = build_series(stars[sid], fraction, "CTL:" + sid)
        if len(bands) != 1:
            excluded["split_band_stars"] += 1
            continue
        matched[sid] = bands[0]
    return matched, dict(excluded)


def scale_series(series: ComparableSeries, scale: float) -> ComparableSeries:
    if scale == 1.0:
        return series
    return replace(series, points=[replace(p, flux_sigma_ujy=p.flux_sigma_ujy * scale) for p in series.points])


def compare_field(series, measurements, params, target_id):
    """Match on cadence and local filter first, then apply one scale to both sides."""
    matches, excluded = _matched(series, measurements, params.wavelength_tolerance_fraction, gaia_id(target_id))
    results = {sid: variability_test(s, params) for sid, s in matches.items()}
    model = photometric_error_model(list(results.values()), min_series=10)
    scale = max(1., model["scale"] or 1.)
    scaled = replace(params, flux_systematic_fraction=params.flux_systematic_fraction * scale)
    target = scale_series(series, scale)
    test = variability_test(target, scaled)
    controls = []
    for sid, fit in results.items():
        if fit.status != "COMPLETED" or not fit.dof:
            continue
        # Multiplying all errors including the systematic term by a common
        # factor leaves the weighted mean unchanged and scales chi2 by 1/s².
        controls.append({"gaia_source_id": sid, "reduced_chi2": fit.chi2 / fit.dof / scale**2})
    return target, test, model, scale, {
        "obs_ids": [p.obs_id for p in series.points], "controls": controls, "excluded": excluded,
        "matched_stars": len(controls), "error_model": model,
    }


def rank_reference(test: dict, tests: int) -> None:
    """Count ties conservatively. Include the target in the denominator and adjust for every band tested."""
    ref = test["control_comparison"]
    n = ref["matched_stars"]
    minimum = math.ceil(tests / RANK_LIMIT) - 1
    high = sum(c["reduced_chi2"] >= test["reduced_chi2"] or
               math.isclose(c["reduced_chi2"], test["reduced_chi2"], rel_tol=1e-12) for c in ref["controls"])
    rank = (high+1) / (n+1) if n else None
    adjusted = min(1., tests * (high+1) / (n+1)) if n else None
    if n < minimum:
        status = "TOO_FEW_STARS"
        reason = (f"{n} of at least {minimum} comparison stars cover the same images and band. "
                  "The field check could not be computed at the required resolution.")
    elif adjusted > RANK_LIMIT:
        status = "FIELD_SCATTER"
        reason = f"{high} of {n} matched stars vary at least as much relative to their errors. The field check remains inconclusive."
    else:
        status = "PASSES_RANK"
        reason = f"{high} of {n} matched stars have at least this much scatter relative to their errors."
    ref.update(status=status, reason=reason, exceedances=high, minimum_stars=minimum,
               reference_rank=rank, adjusted_rank=adjusted, tests=tests, limit=RANK_LIMIT)
    if n >= MIN_CONTROL_SERIES:
        # Backwards-compatible descriptive statistic. Never use this fraction as a probability or decision rule.
        test.update(empirical_false_alarm_fraction=high/n, n_control_series=n)


def verdict_series(var: dict) -> dict | None:
    completed = [s for s in var.get("series") or [] if (s.get("test") or {}).get("status") == "COMPLETED"]
    if var.get("verdict_series_id"):
        return next((s for s in completed if s["series_id"] == var["verdict_series_id"]), None)
    return max(completed, key=lambda s: s["test"].get("sigma_equivalent") or 0, default=None)


def rank_supported(var: dict, series: dict | None, target_id=None) -> bool:
    """Reject legacy pooled fractions, duplicate controls and inconsistent stored references at the claim gate."""
    if not series or not var.get("verdict_series_id") or series.get("series_id") != var["verdict_series_id"]:
        return False
    test = series.get("test") or {}
    ref = test.get("control_comparison") or {}
    if (ref.get("status") != "PASSES_RANK" or not finite(test.get("reduced_chi2"))
            or not finite(test.get("sigma_equivalent")) or test["sigma_equivalent"] < DETECT_SIGMA
            or not (series.get("comparability") or {}).get("change_significance_allowed")):
        return False
    ids = [p.get("obs_id") for p in series.get("points") or []]
    stars = ref.get("controls") or []
    keys = {gaia_id(c.get("gaia_source_id")) for c in stars}
    if (not ids or not all(ids) or len(ids) != len(set(ids)) or ids != ref.get("obs_ids")
            or not keys or "" in keys or len(keys) != len(stars) or gaia_id(target_id) in keys
            or any(not finite(c.get("reduced_chi2")) or c["reduced_chi2"] < 0 for c in stars)):
        return False
    n = sum((s.get("test") or {}).get("status") == "COMPLETED" for s in var["series"])
    check = {"control_comparison": {"controls": stars, "matched_stars": len(stars)}, "reduced_chi2": test["reduced_chi2"]}
    rank_reference(check, n)
    expected = check["control_comparison"]
    return expected["status"] == "PASSES_RANK" and all(
        ref.get(k) == expected[k] for k in ("tests", "matched_stars", "minimum_stars", "limit",
                                           "exceedances", "reference_rank", "adjusted_rank"))
