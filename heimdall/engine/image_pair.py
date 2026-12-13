"""Sky registration for a local image comparison, with native-pixel error propagation.

The interpolation matrix is kept until the last linear operation. Four
resampled pixels that share one detector sample do not have four independent
measurements of the sky. These uncertainties are conditional on the fitted
background, WCS and PSF. They cannot establish astrophysical significance.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from scipy.sparse import csr_matrix

A_UNUSABLE, B_UNUSABLE, UNKNOWN_BAND, OTHER_BAND, INCOMPLETE_KERNEL = 1, 2, 4, 8, 16
KERNEL_ENERGY = 0.995
MIN_SUPPORT = 0.995
MAX_KERNEL_RADIUS = 24
BLOCK_SIZE = 128


def tangent_grid(ra0: float, dec0: float, size_arcsec: float, npix: int, offset=(0.0, 0.0)):
    """ICRS degrees of a square TAN grid. Row zero is north. Column zero is east."""
    step = math.radians(size_arcsec / 3600.0 / npix)
    off = -(np.arange(npix) - (npix - 1) / 2.0) * step
    dx, dy = np.radians(np.asarray(offset) / 3600)
    xi, eta = np.broadcast_arrays(off[None, :] + dx, off[:, None] + dy)
    a0, d0 = math.radians(ra0), math.radians(dec0)
    den = math.cos(d0) - eta * math.sin(d0)
    ra = np.degrees(a0 + np.arctan2(xi, den)) % 360.0
    dec = np.degrees(np.arctan2(math.sin(d0) + eta * math.cos(d0), np.hypot(xi, den)))
    return ra, dec


@dataclass
class Projection:
    native: np.ndarray
    weights: csr_matrix
    covered: np.ndarray

    def values(self, data, *, variance=False):
        matrix = self.weights.power(2) if variance else self.weights
        vec = np.asarray(data).ravel()[self.native]
        out = (matrix @ vec).reshape(self.covered.shape)
        return np.where(self.covered, out, np.nan)


def projection(shape, x, y):
    """Map a bounded set of native pixels onto the grid without any zero-weight neighbours."""
    ny, nx = shape
    x, y = np.broadcast_arrays(np.asarray(x, float), np.asarray(y, float))

    # WCS round trips miss integer pixel centres by a few parts in 10^10.
    def snap(coord):
        rounded = np.rint(coord)
        with np.errstate(invalid="ignore"):
            return np.where(np.abs(rounded - coord) < 1.0e-8, rounded, coord)

    x, y = snap(x), snap(y)
    ok = np.isfinite(x) & np.isfinite(y) & (x >= 0) & (y >= 0) & (x <= nx - 1) & (y <= ny - 1)
    ix, iy = np.floor(x[ok]).astype(int), np.floor(y[ok]).astype(int)
    dx, dy = x[ok] - ix, y[ok] - iy
    index = iy * nx + ix
    support = index[:, None] + np.array([0, 1, nx, nx + 1])
    weight = np.column_stack(((1 - dx) * (1 - dy), dx * (1 - dy), (1 - dx) * dy, dx * dy))
    live = weight > 0
    rows = np.broadcast_to(np.flatnonzero(ok)[:, None], support.shape)
    native, cols = np.unique(support[live], return_inverse=True)
    operator = csr_matrix((weight[live], (rows[live], cols)), shape=(ok.size, native.size))
    return Projection(native, operator, ok)


def _passbands(img, mapping):
    """Interpolate native passband centres and widths with the same weights as the image.

    This is an effective wavelength for display, not a reconstruction of filter response.
    Never mix wavelength sources in a single map.
    """
    y, x = np.divmod(mapping.native, img.image.shape[1])
    x += img.origin[0]
    y += img.origin[1]
    lam = np.full(x.size, np.nan)
    width = lam.copy()
    if img.cwave is not None and img.cband is not None:
        px = np.rint(x + img.meta.parent_offset[0]).astype(int)
        py = np.rint(y + img.meta.parent_offset[1]).astype(int)
        ok = (px >= 0) & (py >= 0) & (px < img.cwave.shape[1]) & (py < img.cwave.shape[0])
        lam[ok] = img.cwave[py[ok], px[ok]]
        width[ok] = img.cband[py[ok], px[ok]]
    elif img.spectral_wcs is not None and x.size:
        try:
            lam[:], width[:] = img.spectral_wcs.pixel_to_world_values(x, y)
        except (ValueError, RuntimeError, IndexError, TypeError, ArithmeticError):
            lam[:] = width[:] = np.nan

    def mapped(v):
        values = mapping.weights @ np.where(np.isfinite(v) & (v > 0), v, np.nan)
        return np.where(mapping.covered, values.reshape(mapping.covered.shape), np.nan)

    return mapped(lam), mapped(width)


@dataclass
class Sample:
    mapping: Projection
    brightness: np.ndarray
    variance: np.ndarray
    native_var: np.ndarray
    usable: np.ndarray
    wavelength: np.ndarray
    bandwidth: np.ndarray


def resample(img, ra, dec):
    x, y = img.world_to_pixel(ra, dec)
    mapping = projection(img.image.shape, np.asarray(x) - img.origin[0], np.asarray(y) - img.origin[1])
    display = mapping.values(img.image)
    variance = mapping.values(img.variance, variance=True)
    usable = (
        (mapping.values(img.bad_mask()) == 0) & np.isfinite(display) & np.isfinite(variance) & (variance > 0)
    )
    native_var = img.variance.ravel()[mapping.native]
    lam, width = _passbands(img, mapping)
    return Sample(mapping, display, np.where(usable, variance, np.nan), native_var, usable, lam, width)


def difference_mask(a, b, tolerance):
    """Report the reason for withholding each grid position, including outside the centre."""
    codes = (~a.usable).astype(np.uint8) * A_UNUSABLE | (~b.usable).astype(np.uint8) * B_UNUSABLE
    limit = tolerance * np.minimum(a.bandwidth, b.bandwidth)
    delta = np.abs(a.wavelength - b.wavelength)
    known = np.isfinite(delta) & np.isfinite(limit) & (limit > 0)
    codes[~known] |= UNKNOWN_BAND
    codes[known & (delta > limit)] |= OTHER_BAND
    return codes


def clipped_median(a: np.ndarray) -> float:
    v = a[np.isfinite(a)]
    for _ in range(3):
        if v.size < 10:
            break
        med = np.median(v)
        mad = np.median(np.abs(v - med)) * 1.4826
        if not mad > 0:
            break
        v = v[np.abs(v - med) <= 3 * mad]
    return float(np.median(v)) if v.size else 0.0


@dataclass
class Kernel:
    offsets: np.ndarray
    weights: np.ndarray
    description: dict


def local_kernel(img, ra, dec, step_arcsec, offset=(0.0, 0.0)):
    """Local point response, sampled on the comparison axes at integer offsets from the target."""
    if img.psf is None or img.psf.approximation:
        raise ValueError(
            "Both images need an effective PSF. A header width or legacy model cannot substitute."
        )
    native = img.meta.pixel_scale_arcsec
    radius = math.ceil(5 * native / step_arcsec)
    if radius > MAX_KERNEL_RADIUS or step_arcsec > native:
        raise ValueError("Use a grid between 0.21 and 1 native pixels per sample for the PSF check.")
    n = 2 * radius + 1
    gra, gdec = tangent_grid(ra, dec, step_arcsec * n, n, offset)
    x, y = img.world_to_pixel(gra, gdec)
    cx, cy = float(x[radius, radius]), float(y[radius, radius])
    if not (math.isfinite(cx) and math.isfinite(cy)):
        raise ValueError("The central PSF position could not be mapped.")
    # The model, not the science stamp, extends beyond image edges.
    stamp, left, bottom = img.psf.stamp(cx, cy, 23)
    psf = projection(stamp.shape, x - left, y - bottom).values(stamp)
    mass = psf.sum()
    if not np.isfinite(psf).all() or (psf < 0).any() or not mass > 0:
        raise ValueError("A finite, positive PSF kernel could not be formed.")
    psf /= mass
    # Retain equal-valued wings symmetrically, even if this exceeds the requested fraction.
    ranked = np.sort(psf.ravel())[::-1]
    threshold = ranked[np.searchsorted(np.cumsum(ranked), KERNEL_ENERGY)]
    live = psf >= threshold
    kept = float(psf[live].sum())
    offsets = np.argwhere(live) - radius
    weights = psf[live] / kept
    if len(weights) < 3 or np.any(np.abs(offsets) >= radius):
        raise ValueError("The local PSF needs a wider or better sampled kernel.")
    return Kernel(
        offsets,
        weights,
        {
            "model": img.psf.kind,
            "n_weights": int(live.sum()),
            "half_width_grid_px": radius,
            "retained_fraction_of_stamp": kept,
            "centre_detector_xy": [cx, cy],
            "centroid_grid_xy": (weights @ offsets[:, ::-1]).tolist(),
        },
    )


def convolve(sample, kernel, valid, background):
    """Apply a normalized masked convolution and propagate variance through C @ R, blockwise.

    Rows with incomplete support are rejected. A small missing tail is
    renormalized and its weight included in the propagation. Build the
    sparse operator in blocks to bound temporary memory on fine grids.
    """
    h, w = valid.shape
    value = np.full(valid.size, np.nan)
    variance = value.copy()
    support = np.zeros(valid.size)
    selected = np.flatnonzero(valid)
    centred = np.where(valid, sample.brightness - background, 0.0).ravel()
    for start in range(0, selected.size, BLOCK_SIZE):
        out = selected[start : start + BLOCK_SIZE]
        y, x = np.divmod(out[:, None], w)
        # Convolution reverses the offsets. Correlation would mirror an asymmetric PSF.
        ry, rx = y - kernel.offsets[:, 0], x - kernel.offsets[:, 1]
        inside = (ry >= 0) & (ry < h) & (rx >= 0) & (rx < w)
        source = np.where(inside, ry * w + rx, 0)
        live = inside & valid.ravel()[source]
        frac = np.sum(live * kernel.weights, axis=1)
        support[out] = frac
        keep = frac >= MIN_SUPPORT
        if not keep.any():
            continue
        rows, taps = np.nonzero(live[keep])
        cols = source[keep][rows, taps]
        selected_out = out[keep]
        mix = csr_matrix(
            (kernel.weights[taps] / frac[keep][rows], (rows, cols)), shape=(len(selected_out), valid.size)
        )
        value[selected_out] = mix @ centred
        native = mix @ sample.mapping.weights
        variance[selected_out] = native.power(2) @ sample.native_var
    return value.reshape(valid.shape), variance.reshape(valid.shape), support.reshape(valid.shape)
