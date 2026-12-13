"""Shared visit combination for nominal photometry and conditional pixel tests."""

from __future__ import annotations

import math
from collections import defaultdict

from .control_series import finite


def _weights(sigmas):
    # Ratios avoid squaring the reciprocal of an extremely small uncertainty.
    if not all(finite(s) and s > 0 for s in sigmas):
        raise ArithmeticError
    ref = min(sigmas)
    ratios = [(ref / s) ** 2 for s in sigmas]
    total = math.fsum(ratios)
    return [w / total for w in ratios]


def _average(rows, weights, key):
    return math.fsum(w * row[key] for w, row in zip(weights, rows))


def _epoch(index, rows):
    weights = _weights([r["sigma_ujy"] for r in rows])
    # Exposures from the same epoch can have common noise. The linear sum
    # is an upper bound on its standard deviation for these positive weights.
    epoch = {
        "epoch_index": index,
        "obs_ids": [r["obs_id"] for r in rows],
        "mjd": _average(rows, weights, "mjd"),
        "flux_ujy": _average(rows, weights, "flux_ujy"),
        "sigma_ujy": _average(rows, weights, "sigma_ujy"),
    }
    if all(r["alternate"] for r in rows):
        alt = [r["alternate"] for r in rows]
        epoch["alternate"] = {
            "flux_ujy": _average(alt, weights, "flux_ujy"),
            "sigma_ujy": _average(alt, weights, "sigma_ujy"),
        }
    return epoch


def _fit(rows, weights, field_scale, systematic):
    flux = _average(rows, weights, "flux_ujy")
    sigma = math.hypot(*(w * r["sigma_ujy"] for w, r in zip(weights, rows)))
    if not finite(sigma) or sigma <= 0:
        raise ArithmeticError
    chi2 = math.fsum(((r["flux_ujy"] - flux) / r["sigma_ujy"]) ** 2 for r in rows)
    dof = len(rows) - 1
    inflation = max(1.0, field_scale, math.sqrt(chi2 / dof) if dof else 1.0)
    guarded = math.hypot(sigma * inflation, flux * systematic)
    result = {
        "flux_ujy": flux,
        "unscaled_sigma_ujy": sigma,
        "sigma_ujy": guarded,
        "snr": flux / guarded,
        "chi2": chi2,
        "dof": dof,
        "inflation": inflation,
    }
    if not all(finite(x) for x in result.values()) or not finite(3 * guarded + abs(flux)):
        raise ArithmeticError
    return result


def _estimate(rows, field_scale, systematic):
    by_epoch = defaultdict(list)
    for row in rows:
        by_epoch[row["epoch_index"]].append(row)
    visits = [_epoch(i, by_epoch[i]) for i in sorted(by_epoch)]
    weights = _weights([v["sigma_ujy"] for v in visits])
    result = _fit(visits, weights, field_scale, systematic)
    result.update(
        epochs=visits,
        epoch_weights=weights,
        omitted=[],
        field_scale=field_scale,
        common_systematic_fraction=systematic,
    )
    if all(v.get("alternate") for v in visits):
        # Fix the primary weights. These are alternative fits of the SAME pixels.
        result["alternate"] = _fit([v["alternate"] for v in visits], weights, field_scale, systematic)
    for i, visit in enumerate(visits):
        rest = visits[:i] + visits[i + 1 :]
        reduced_weights = _weights([v["sigma_ujy"] for v in rest])
        fit = _fit(rest, reduced_weights, field_scale, systematic)
        alternate = (
            _fit([v["alternate"] for v in rest], reduced_weights, field_scale, systematic)
            if "alternate" in result
            else None
        )
        result["omitted"].append(
            {
                "without_epoch": visit["epoch_index"],
                "flux_ujy": fit["flux_ujy"],
                "sigma_ujy": fit["sigma_ujy"],
                "snr": fit["snr"],
                "alternate_snr": alternate["snr"] if alternate else None,
            }
        )
    return result
