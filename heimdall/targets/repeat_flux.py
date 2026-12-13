"""Exploratory signed forced photometry across repeated, closely matched passbands.

An individual upper limit is never substituted for a measurement. The grouping is
blind to brightness. A failed image check holds the group together for inspection,
rather than selecting only the favourable visits. No claims depend on this tool.
"""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from dataclasses import replace
from itertools import combinations

from ..engine.temporal import build_series
from .control_series import MIN_SNR, compare_field, finite
from .flux_checks import REASONS
from .repeat_sky import compare_sky

METHOD = "signed_repeats/1.0-provisional"
CENSORED = "BELOW_3_SIGMA_CENSORED"
EXPLAIN = {
    **REASONS,
    "SATURATION_OR_NONLINEARITY_FLAGS": "The detector response is unreliable near the source.",
    "INVALID_FIT": "At least one image has no usable signed fit and uncertainty.",
    "REUSED_PRODUCT": "The same product occurs under multiple observation IDs.",
    "UNKNOWN_PROCESSING": "Pipeline or wavelength calibration is missing.",
    "NUMERIC_RANGE": "The uncertainty or flux exceeds the numerical range of the fit.",
}


def _known(value):
    return bool(value and str(value).strip().upper() not in {"", "UNKNOWN", "NONE", "UNAVAILABLE"})


def _windows(points, fraction):
    """Optimal disjoint contiguous bands, with deterministic ties and no flux input.

    Prefer covering more measurements in multi-epoch groups. Among equal coverages,
    prefer more distinct epoch pairs, then less fractional wavelength spread.
    A greedy band anchored at the first wavelength can discard every useful repeat.
    """
    data = sorted(points, key=lambda p: (p.wavelength_um, p.mjd, p.obs_id))
    n = len(data)
    best = [(0, 0, 0.0)] * (n + 1)
    stop = [None] * n
    for i in range(n - 1, -1, -1):
        best[i] = best[i + 1]
        epochs = set()
        width = data[i].bandwidth_um
        for j in range(i, n):
            other = data[j]
            width = min(width, other.bandwidth_um)
            span = other.wavelength_um - data[i].wavelength_um
            if span > width * fraction:
                break
            epochs.add(other.epoch_index)
            if len(epochs) < 2:
                continue
            a, b, c = best[j + 1]
            score = (a + j + 1 - i, b + len(epochs) * (len(epochs) - 1) // 2, c - span / width)
            if score > best[i]:
                best[i], stop[i] = score, j + 1
    i = 0
    while i < n:
        if stop[i] is None:
            i += 1
        else:
            yield sorted(data[i : stop[i]], key=lambda p: (p.mjd, p.obs_id))
            i = stop[i]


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


def _interpret(fit, rows):
    """Limits are conditional on constant flux and are never promoted to claims."""
    alt = fit.get("alternate")
    sky = fit["matched_sky"]
    reasons = []
    if not alt:
        reasons.append("Some visits lack the local background and neighbour fit.")
    elif abs(alt["flux_ujy"] - fit["flux_ujy"]) >= 2 * max(alt["sigma_ujy"], fit["sigma_ujy"]) or (
        alt["snr"] >= MIN_SNR
    ) != (fit["snr"] >= MIN_SNR):
        reasons.append("Changing the sky and source model moves the combined reading substantially.")
    if any(abs(v["snr"]) >= MIN_SNR and v["snr"] < 0 for v in (fit, alt) if v):
        reasons.append("A large negative flux remains. Inspect the sky residuals.")
    if any(v["chi2"] > 4 * v["dof"] * fit["field_scale"] ** 2 for v in (fit, alt) if v):
        reasons.append("Visit scatter is high for a constant source.")
    if any(r["grid_scale"] is None for r in rows):
        reasons.append("At least one visit has too few comparable sky positions.")
    if any(r["flags"] for r in rows):
        reasons.append("At least one visit has an image or model warning.")
    if "contrast" not in sky:
        reasons.append(
            f"Only {sky['n']} of {sky['minimum']} required comparison positions match every image."
        )
    elif abs(sky["median_ujy"]) >= max(sky["scatter_ujy"], fit["sigma_ujy"]):
        reasons.append("The same stack away from the target also shows an offset from zero.")
    elif sky["scatter_ujy"] >= 2 * fit["sigma_ujy"]:
        reasons.append("Nearby sky stacks vary by at least twice the estimated uncertainty.")
    elif fit["snr"] >= MIN_SNR and sky["contrast"] < MIN_SNR:
        reasons.append("The positive mean is less than three local scatter units above the surrounding sky.")
    if reasons:
        return "REVIEW", reasons
    if fit["snr"] < MIN_SNR:
        bounds = [max(0, v["flux_ujy"]) + 3 * v["sigma_ujy"] for v in (fit, alt)]
        bounds.append(
            max(0, fit["flux_ujy"] - sky["median_ujy"]) + 3 * max(sky["scatter_ujy"], fit["sigma_ujy"])
        )
        fit["conditional_limit_ujy"] = max(bounds)
        return "CONDITIONAL_LIMIT", [
            "Both fits remain below 3σ. The most conservative of the three bounds assumes constant flux in this band."
        ]
    if min(min(r["snr"], r["alternate_snr"]) for r in fit["omitted"]) < MIN_SNR:
        return "CHECK_VISITS", ["At least one fit drops below 3σ when one epoch is removed."]
    return "REPEAT_SIGNAL", [
        "Both fits stay at or above 3σ after each epoch omission. An unresolved blend or a bias at this position could recur. Check independent images."
    ]


def _row(point, m, reused):
    scene = m.get("local_scene") or {}
    grid = scene.get("off_position") or {}
    scatter = grid.get("scatter_snr")
    scale = max(1.0, scatter) if (grid.get("n") or 0) >= 12 and finite(scatter) and scatter >= 0 else None
    held = [reason for reason in point.reasons if reason != CENSORED]
    if (
        point.snr is None
        or not finite(point.snr)
        or (not point.usable and CENSORED not in point.reasons and not held)
    ):
        held.append("INVALID_FIT")
    if reused:
        held.append("REUSED_PRODUCT")
    if not _known(point.pipeline_version) or not _known(point.wavelength_source):
        held.append("UNKNOWN_PROCESSING")
    alt = None
    if (
        finite(scene.get("flux_ujy"))
        and finite(scene.get("formal_sigma_ujy"))
        and scene["formal_sigma_ujy"] > 0
    ):
        alt = {"flux_ujy": scene["flux_ujy"], "sigma_ujy": scene["formal_sigma_ujy"] * (scale or 1.0)}
    return {
        "obs_id": point.obs_id,
        "mjd": point.mjd,
        "epoch_index": point.epoch_index,
        "wavelength_um": point.wavelength_um,
        "bandwidth_um": point.bandwidth_um,
        "flux_ujy": point.flux_ujy,
        "formal_sigma_ujy": point.flux_sigma_ujy,
        "sigma_ujy": point.flux_sigma_ujy * (scale or 1.0) if finite(point.flux_sigma_ujy) else None,
        "grid_scale": scale,
        "alternate": alt,
        "individual_limit": CENSORED in point.reasons,
        "flags": sorted(set(scene.get("flags") or []) | (set(point.peak_flags) - {"SOURCE"})),
        "held": held,
    }


def _pair(points):
    # Pick by closest filter first, then longest baseline. Never pick by largest change.
    def metric(pair):
        a, b = pair
        return (
            abs(a.wavelength_um - b.wavelength_um) / min(a.bandwidth_um, b.bandwidth_um),
            a.mjd - b.mjd,
            a.obs_id,
            b.obs_id,
        )

    a, b = min(((a, b) for a, b in combinations(points, 2) if a.epoch_index != b.epoch_index), key=metric)
    return {
        "a": a.obs_id,
        "b": b.obs_id,
        "baseline_days": b.mjd - a.mjd,
        "separation_bandwidths": metric((a, b))[0],
    }


def signed_repeats(points, measurements, params, target_id=None):
    """Build a reproducible, non-overlapping inventory independent of the target name."""
    by_id = {m["obs_id"]: m for m in measurements}
    hashes = Counter(m.get("product_checksum") for m in measurements if m.get("product_checksum"))
    buckets = defaultdict(list)
    ids = Counter(p.obs_id for p in points)
    excluded = Counter()
    for p in points:
        if not p.obs_id or ids[p.obs_id] != 1:
            excluded["duplicated_or_missing_id"] += 1
        elif p.epoch_index is None or not finite(p.mjd):
            excluded["undated"] += 1
        elif not p.has_bandpass or not p.detector or not _known(p.release):
            excluded["unknown_passband"] += 1
        else:
            buckets[(p.detector, p.release, p.pipeline_version or "", p.wavelength_source or "")].append(p)
    bands = []
    fraction = params.wavelength_tolerance_fraction
    for key in sorted(buckets, key=lambda k: tuple(map(str, k))):
        det, release, pipeline, source = key
        for members in _windows(buckets[key], fraction):
            rows = [
                _row(p, by_id[p.obs_id], hashes[by_id[p.obs_id].get("product_checksum")] > 1) for p in members
            ]
            wave = [p.wavelength_um for p in members]
            held = sorted({r for row in rows for r in row["held"]})
            band = {
                "band_id": f"RPT:D{det}:{len(bands):03d}",
                "detector": det,
                "release": release,
                "pipeline_version": pipeline or None,
                "wavelength_source": source or None,
                "minimum_um": min(wave),
                "maximum_um": max(wave),
                "span_um": max(wave) - min(wave),
                "allowed_span_um": fraction * min(p.bandwidth_um for p in members),
                "n_epochs": len({p.epoch_index for p in members}),
                "rows": rows,
                "n_individual_limits": sum(row["individual_limit"] for row in rows),
                "pair": _pair(members),
            }
            bands.append(band)
            if held:
                band.update(status="WITHHELD", reasons=[EXPLAIN.get(h, EXPLAIN["INVALID_FIT"]) for h in held])
                continue
            try:
                raw = build_series([replace(p, usable=True) for p in members], fraction, "RPT")
                if len(raw) != 1 or len(raw[0].points) != len(members):
                    raise ArithmeticError
                # Apply the comparison-star scale once. Do not use a significance
                # or reference rank from the positive-only variability series.
                _, _, model, scale, _ = compare_field(raw[0], by_id, params, target_id)
                estimate = _estimate(rows, scale, params.flux_systematic_fraction)
                weights = {}
                for epoch, weight in zip(estimate["epochs"], estimate["epoch_weights"]):
                    here = [r for r in rows if r["epoch_index"] == epoch["epoch_index"]]
                    for row, w in zip(here, _weights([r["sigma_ujy"] for r in here])):
                        weights[row["obs_id"]] = weight * w
                estimate["observation_weights"] = [weights[r["obs_id"]] for r in rows]
                estimate["matched_sky"] = compare_sky(
                    rows, by_id, estimate, fraction, estimate["observation_weights"]
                )
                status, reasons = _interpret(estimate, rows)
                band.update(status=status, reasons=reasons, estimate=estimate, field_check=model)
            except ArithmeticError:
                band.update(status="WITHHELD", reasons=[EXPLAIN["NUMERIC_RANGE"]])
    n_joined = sum(len(b["rows"]) for b in bands)
    return {
        "method": METHOD,
        "bands": bands,
        "n_input": len(points),
        "n_matched": n_joined,
        "n_estimates": sum("estimate" in b for b in bands),
        "n_single_epoch_or_unmatched": len(points) - sum(excluded.values()) - n_joined,
        "excluded": dict(sorted(excluded.items())),
        "epoch_gap_days": params.epoch_gap_days,
        "tolerance_fraction": fraction,
        "scope": "Exploratory constant-flux estimates at the requested positions. No detection, variability or object-identity claim.",
        "assumptions": "Same calibration and close wavelengths. Errors can be shared within each epoch. Separate epochs are treated as independent apart from a common fractional floor.",
    }
