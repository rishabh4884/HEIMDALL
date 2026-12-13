"""Bounded native FITS display layer and WCS control points from local products only."""

from __future__ import annotations

import base64
import math

import numpy as np

from .web_pair import _load

MAX_IMAGE_AXIS = 256
MESH_CELLS = 16


def _start(centre, lo, hi):
    if centre is None:
        centre = (lo + hi - 1) / 2
    return int(max(lo, min(hi - MAX_IMAGE_AXIS, math.floor(centre + 0.5) - MAX_IMAGE_AXIS // 2)))


def _encode(values):
    return base64.b64encode(np.ascontiguousarray(values).tobytes()).decode("ascii")


def sky_image(service, cache, sha256, x=None, y=None):
    """Display only. Row zero is the lowest FITS y, with integer pixel centres.

    The sky canvas verifies the WCS mapping in the current projection before
    painting. Returning surface brightness avoids repeating FITS reads when
    changing stretch or inspecting native pixels.
    """
    img = _load(service, cache, sha256)
    if img is None:
        return None
    xmin, xmax, ymin, ymax = img.window
    if (x is None) != (y is None) or (
        x is not None and not (xmin - 0.5 <= x < xmax - 0.5 and ymin - 0.5 <= y < ymax - 0.5)
    ):
        raise ValueError("The requested centre is outside this FITS image.")
    left, bottom = _start(x, xmin, xmax), _start(y, ymin, ymax)
    x0, y0 = left - img.origin[0], bottom - img.origin[1]
    region = np.s_[y0 : y0 + MAX_IMAGE_AXIS, x0 : x0 + MAX_IMAGE_AXIS]
    data = np.asarray(img.image[region], dtype="<f4")
    bad = img.bad_mask()[region]
    ny, nx = data.shape
    valid = np.isfinite(data)
    if not valid.any():
        return None
    sample = data[valid & ~bad]
    if not sample.size:
        sample = data[valid]
    lo, mid, hi = np.percentile(sample, [1.0, 50.0, 99.8]).tolist()
    if hi <= lo:
        lo, hi = float(np.min(sample)) - 0.5, float(np.max(sample)) + 0.5
    gx, gy = np.meshgrid(
        np.linspace(left - 0.5, left + nx - 0.5, MESH_CELLS + 1),
        np.linspace(bottom - 0.5, bottom + ny - 0.5, MESH_CELLS + 1),
    )
    ra, dec = img.pixel_to_world(gx, gy)
    if not np.all(np.isfinite(ra) & np.isfinite(dec) & (np.abs(dec) <= 90)):
        return None
    mask = np.where(valid, bad.astype(np.uint8), 2).astype(np.uint8)
    return {
        "schema": "heimdall.sky_image/1.0",
        "sha256": sha256,
        "obs_id": img.obs_id,
        "detector": img.meta.detector,
        "synthetic": bool(img.meta.synthetic),
        "mjd": img.meta.mjd_avg,
        "left": left,
        "bottom": bottom,
        "width": nx,
        "height": ny,
        "source_window": list(img.window),
        "cropped": nx < xmax - xmin or ny < ymax - ymin,
        "unit": "MJy/sr",
        "brightness_f32le": _encode(np.where(valid, data, 0.0).astype("<f4")),
        "mask_u8": _encode(mask),
        "mask_values": ["usable", "masked", "missing"],
        "stretch": [lo, mid, hi],
        "mesh_cells": MESH_CELLS,
        "icrs_deg": np.stack([ra, dec], axis=-1).reshape(-1, 2).tolist(),
        "interpretation": "DISPLAY_ONLY_NOT_EVIDENCE",
    }
