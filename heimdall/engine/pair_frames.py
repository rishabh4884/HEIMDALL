"""Projection anchors for local SPHEREx comparison of saved image measurements."""

from __future__ import annotations

import math

import numpy as np

from .skygeom import inverse_gnomonic, offsets_arcsec

MODES = ("sky", "registered", "track", "registered_track")


def _position(record):
    if not record:
        return None
    ra, dec = record.get("ra_deg"), record.get("dec_deg")
    if not all(isinstance(q, (float, int)) and math.isfinite(q) for q in (ra, dec)) or abs(dec) > 90:
        return None
    return (ra, dec)


def _frame(m, ra, dec, scale):
    row = {
        "expected_arcsec": None,
        "centroid_arcsec": None,
        "registration_arcsec": None,
        "controls_used": 0,
        "registration_rms_arcsec": None,
    }
    if not m:
        return row
    p = _position(m.get("expected"))
    if not p:
        return row
    offset = offsets_arcsec(*p, ra, dec)
    if not np.isfinite(offset).all() or np.linalg.norm(offset) > 900:
        return row
    row["expected_arcsec"] = offset.tolist()
    centroid = m.get("centroid") or {}
    c = _position(centroid)
    if c and centroid.get("fit_status") == "CONVERGED":
        measured = offsets_arcsec(*c, ra, dec)
        if np.isfinite(measured).all():
            row["centroid_arcsec"] = measured.tolist()
    reg = m.get("registration") or {}
    row["controls_used"] = reg.get("n_used") or 0
    if reg.get("status") != "ESTIMATED" or row["controls_used"] < 3:
        return row
    shift = np.asarray(reg.get("shift_arcsec"), float)
    cov = np.asarray(reg.get("cov_arcsec2"), float)
    if (
        shift.shape != (2,)
        or cov.shape != (2, 2)
        or not np.isfinite(shift).all()
        or not np.isfinite(cov).all()
        or not np.allclose(cov, cov.T)
        or np.linalg.eigvalsh(cov)[0] < 0
    ):
        return row
    rms = math.sqrt(np.trace(cov))
    row["registration_rms_arcsec"] = rms
    if rms > scale / 2 or np.linalg.norm(shift) > scale:
        return row
    # Offsets are detector-WCS measured minus expected. Add the offset
    # when *sampling* the detector, so that the displayed position is corrected.
    shifted = inverse_gnomonic(*(shift / 3600), *p)
    local = offsets_arcsec(*shifted, ra, dec) - offset
    if np.isfinite(local).all():
        row["registration_arcsec"] = local.tolist()
    return row


def frame_plan(rows, ra, dec, requested):
    """Choose a common tangent basis. Never fit or use the target centroid to align it."""
    if requested not in MODES:
        raise ValueError("Unknown comparison frame")
    frames = [_frame(m, ra, dec, scale) for m, scale in rows]
    registered = all(f["registration_arcsec"] is not None for f in frames)
    track = all(f["expected_arcsec"] is not None for f in frames)
    delta = None
    if track:
        delta = float(np.linalg.norm(np.subtract(frames[1]["expected_arcsec"], frames[0]["expected_arcsec"])))
        track = delta > 1.0e-5
    available = ["sky"]
    if registered:
        available.append("registered")
    if track:
        available.append("track")
        if registered:
            available.append("registered_track")
    reasons = []
    if not registered:
        reasons.append(
            "Registration needs a measured translation in both images, at least three controls, a shift within one native pixel and a combined positional error within half a pixel."
        )
    if not track:
        reasons.append("Tracking needs two distinct predicted positions from the same saved investigation.")
    mode = requested if requested in available else "sky"
    for f in frames:
        shift = np.zeros(2)
        if "track" in mode:
            shift += f["expected_arcsec"]
        if "registered" in mode:
            shift += f["registration_arcsec"]
        f["sample_offset_arcsec"] = shift.tolist()
        f["sample_centre_deg"] = [float(v) for v in inverse_gnomonic(*(shift / 3600), ra, dec)]
    return {
        "requested": requested,
        "mode": mode,
        "available": available,
        "frames": frames,
        "predicted_displacement_arcsec": delta,
        "constraints": reasons,
        "fallback": None
        if requested == mode
        else "Selected alignment unavailable for this pair. Showing the original sky coordinates.",
    }


def residual_check(diff, sigma, valid, step, native):
    """Describe field scatter outside the central four native pixels. No independence claim."""
    h, w = valid.shape
    stride = max(1, math.ceil(native / step))
    y, x = np.indices((h, w))
    outside = np.hypot(x - (w - 1) / 2, y - (h - 1) / 2) * step >= 4 * native
    chosen = valid & outside & ((x - w // 2) % stride == 0) & ((y - h // 2) % stride == 0)
    n = int(chosen.sum())
    out = {
        "n_locations": n,
        "spacing_arcsec": stride * step,
        "exclusion_arcsec": 4 * native,
        "median_sigma": None,
        "width_sigma": None,
        "review": None,
        "interpretation": "Descriptive field check only. Sources, masks, motion and shared noise affect the spread.",
    }
    if n >= 16:
        p16, median, p84 = np.percentile(diff[chosen] / sigma[chosen], [16, 50, 84])
        width = (p84 - p16) / 2
        out.update(
            median_sigma=float(median),
            width_sigma=float(width),
            review=bool(width > 1.5 or abs(median) > 0.5),
        )
    return out
