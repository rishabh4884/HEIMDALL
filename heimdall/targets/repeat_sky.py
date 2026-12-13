"""Compare the same signed linear combination at offsets from the target track."""

from __future__ import annotations

import math
from collections import Counter
from statistics import median

from ..engine.sky_controls import N_SKY, SKY_METHOD, SKY_RADIUS_ARCSEC
from ..engine.skygeom import offsets_arcsec
from .control_series import finite

MIN_MATCHED_SKY = 8


def _index(m, row, fraction):
    ring = (m.get("local_scene") or {}).get("sky_controls") or {}
    expected = m.get("expected") or {}
    ra, dec = expected.get("ra_deg"), expected.get("dec_deg")
    if (
        ring.get("method") != SKY_METHOD
        or ring.get("radius_arcsec") != SKY_RADIUS_ARCSEC
        or not finite(ra)
        or not finite(dec)
        or abs(dec) > 90
    ):
        return {}
    points = ring.get("positions") or []
    counts = Counter(p.get("index") for p in points)
    out = {}
    for p in points:
        i = p.get("index")
        if (
            type(i) is not int
            or not 0 <= i < N_SKY
            or counts[i] != 1
            or p.get("excluded")
            or not all(
                finite(p.get(k))
                for k in ("flux_ujy", "sigma_ujy", "ra_deg", "dec_deg", "wavelength_um", "bandwidth_um")
            )
            or p["sigma_ujy"] <= 0
            or abs(p["dec_deg"]) > 90
            or min(p["wavelength_um"], p["bandwidth_um"]) <= 0
        ):
            continue
        if abs(p["wavelength_um"] - row["wavelength_um"]) > fraction * min(
            p["bandwidth_um"], row["bandwidth_um"]
        ):
            continue
        east, north = offsets_arcsec(p["ra_deg"], p["dec_deg"], ra, dec)
        theta = 2 * math.pi * i / N_SKY
        distance = math.hypot(
            east - SKY_RADIUS_ARCSEC * math.sin(theta), north - SKY_RADIUS_ARCSEC * math.cos(theta)
        )
        if math.isfinite(distance) and distance < 0.01:
            out[i] = p
    return out


def compare_sky(rows, measurements, fit, fraction, weights):
    """Use every visit or omit the entire comparison position. Never impute a missing sample."""
    locations = [_index(measurements[r["obs_id"]], r, fraction) for r in rows]
    values = []
    for i in range(N_SKY):
        if any(i not in loc for loc in locations):
            continue
        chosen = [loc[i] for loc in locations]
        waves = [p["wavelength_um"] for p in chosen]
        if max(waves) - min(waves) > fraction * min(p["bandwidth_um"] for p in chosen):
            continue
        flux = math.fsum(w * p["flux_ujy"] for w, p in zip(weights, chosen))
        if finite(flux):
            values.append({"index": i, "flux_ujy": flux})
    out = {
        "method": SKY_METHOD,
        "radius_arcsec": SKY_RADIUS_ARCSEC,
        "positions": values,
        "n": len(values),
        "total": N_SKY,
        "minimum": MIN_MATCHED_SKY,
        "scope": "Each position follows the same angular offset from the target track in every image. Real sources and shared pixels can affect the comparison.",
    }
    if len(values) < MIN_MATCHED_SKY:
        return out
    reference = [v["flux_ujy"] for v in values]
    centre = median(reference)
    spread = 1.4826 * median(abs(v - centre) for v in reference)
    scale = max(spread, fit["sigma_ujy"])
    contrast = (fit["flux_ujy"] - centre) / scale
    if not all(finite(x) for x in (centre, spread, contrast, 3 * scale + abs(fit["flux_ujy"] - centre))):
        raise ArithmeticError
    out.update(
        median_ujy=centre,
        scatter_ujy=spread,
        contrast=contrast,
        n_at_least_as_bright=sum(v >= fit["flux_ujy"] for v in reference),
    )
    return out
