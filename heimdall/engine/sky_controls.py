"""Forced photometry at repeated tangent-plane offsets from a target track.

Stamps can overlap one another, and real sources may be present. These are
descriptive comparisons for structured sky and confusion, never a null sample.
"""

from __future__ import annotations

import math

import numpy as np

from .detection import forced_photometry
from .skygeom import inverse_gnomonic

N_SKY = 24
SKY_RADIUS_ARCSEC = 112.0
SKY_METHOD = "target_tangent_ring/1"


def sky_control_positions(ra, dec):
    """Position angle increases east of north, even at the RA seam."""
    theta = np.arange(N_SKY) * 2 * np.pi / N_SKY
    x = SKY_RADIUS_ARCSEC * np.sin(theta)
    y = SKY_RADIUS_ARCSEC * np.cos(theta)
    ra0, dec0 = inverse_gnomonic(x / 3600.0, y / 3600.0, ra, dec)
    for k in range(N_SKY):
        yield {
            "index": k,
            "east_arcsec": float(x[k]),
            "north_arcsec": float(y[k]),
            "ra_deg": float(ra0[k]),
            "dec_deg": float(dec0[k]),
        }


def _measure(an, entry, origin, cfg, saturation_flags):
    image = an.image
    ra, dec = entry["ra_deg"], entry["dec_deg"]
    x, y = map(float, image.world_to_pixel(ra, dec))
    left, right, bottom, top = image.window
    n = cfg.detection.psf_stamp_px
    i, j = math.floor(x + 0.5), math.floor(y + 0.5)
    if not (left + n // 2 <= i < right - n // 2 and bottom + n // 2 <= j < top - n // 2):
        return "EDGE"
    if max(abs(i - math.floor(origin.x + 0.5)), abs(j - math.floor(origin.y + 0.5))) < n:
        return "TARGET_STAMP_OVERLAP"
    fit = forced_photometry(an, ra, dec, cfg)
    if fit.status != "MEASURED":
        return "MASKED"
    if saturation_flags.intersection(fit.peak_flags + fit.footprint_warning_flags):
        return "SATURATED"
    if (
        not all(
            v is not None and math.isfinite(v) and v > 0
            for v in (
                fit.flux_sigma_ujy,
                fit.wavelength_um,
                fit.bandwidth_um,
                origin.wavelength_um,
                origin.bandwidth_um,
            )
        )
        or fit.flux_ujy is None
        or not math.isfinite(fit.flux_ujy)
    ):
        return "INVALID"
    fraction = cfg.temporal.wavelength_tolerance_fraction
    if fit.wavelength_source != origin.wavelength_source or abs(
        fit.wavelength_um - origin.wavelength_um
    ) > fraction * min(fit.bandwidth_um, origin.bandwidth_um):
        return "PASSBAND"
    entry.update(
        flux_ujy=fit.flux_ujy,
        sigma_ujy=fit.flux_sigma_ujy,
        wavelength_um=fit.wavelength_um,
        bandwidth_um=fit.bandwidth_um,
    )
    return None


def sky_controls(analysis, forced, config, saturation_flags):
    points = []
    saturation = set(saturation_flags)
    for entry in sky_control_positions(forced.ra, forced.dec):
        try:
            reason = _measure(analysis, entry, forced, config, saturation)
        except (ArithmeticError, ValueError):
            reason = "INVALID_PROJECTION"
        if reason:
            entry["excluded"] = reason
        points.append(entry)
    return {"method": SKY_METHOD, "radius_arcsec": SKY_RADIUS_ARCSEC, "positions": points}
