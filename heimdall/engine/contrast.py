"""Compare matched-filter peaks in the recorded sky and above a local plane.

The filter, masks, variance and empirical field scale are frozen before adding
any source. The injection response is linear under that restriction. This is
a local seed test, not photometry, a complete search or a validation gate.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from scipy.ndimage import correlate, maximum_filter

METHOD = "contrast_response/1"
LEVELS = (3, 5, 7, 10, 15, 25, 50)
GATE_PX = 1.5
PATCH = 3
MAX_AXIS = 192
MIN_SKY = 100
MODES = ("field", "plane", "spread")


class NoContrast(ValueError):
    """Information insufficient for the local filter."""


def _sum(image, kernel):
    return correlate(image, kernel, mode="constant", cval=0.0)


def _spread(values):
    if values.size < MIN_SKY:
        return None
    return float(np.median(np.abs(values - np.median(values))) * 1.482602218505602)


def _maxima(values, valid, threshold):
    # A peak must exceed the threshold and be a local maximum on the
    # common support. The comparison is before centroiding or deblending.
    use = np.where(valid, values, -np.inf)
    return valid & (use >= threshold) & (use == maximum_filter(use, size=3, mode="constant", cval=-np.inf))


@dataclass
class Scan:
    kernel: np.ndarray
    bases: np.ndarray
    projection: np.ndarray
    valid: np.ndarray
    norms: np.ndarray
    values: np.ndarray
    spread: float | None
    threshold: float

    @property
    def modes(self):
        return MODES if self.spread is not None else MODES[:2]

    def scores(self):
        if self.spread is None:
            return self.values
        return np.concatenate((self.values, self.values[1:2] / max(1.0, self.spread)))

    def report(self):
        out = {}
        for key, z in zip(self.modes, self.scores()):
            out[key] = {
                "positive": int(_maxima(z, self.valid, self.threshold).sum()),
                "negative": int(_maxima(-z, self.valid, self.threshold).sum()),
                "median": float(np.median(z[self.valid])),
                "mad_scale": _spread(z[self.valid]),
            }
        out["paired"] = {
            key: int(
                (
                    _maxima(sign * self.values[0], self.valid, self.threshold)
                    & (sign * self.values[1] >= self.threshold)
                ).sum()
            )
            for key, sign in (("positive", 1), ("negative", -1))
        }
        return out


def scan(analysis, params):
    """Compute direct and plane-projected scores on exactly the same cells.

    For a local design X=(1,dx,dy), q=P-X (X'WX)^-1 X'WP. The signed
    numerator is q'Wd and the nominal variance of that numerator is q'Wq.
    P is the same centre-of-image PSF kernel used by the original scan.
    The actual shifted PSF is rendered separately at each injection site.
    """
    im = analysis.image
    n = params.psf_stamp_px
    w = np.asarray(analysis.weight, dtype=float)
    ny, nx = w.shape
    if not im.psf or n < 5 or n > 25 or n % 2 == 0 or max(ny, nx) > MAX_AXIS:
        raise NoContrast("Use a verified PSF and a cutout no larger than 192 pixels per side.")
    if not np.isfinite(w).all() or (w < 0).any():
        raise NoContrast("Invalid image weights.")
    kernel, _, _ = im.psf.stamp(im.origin[0] + nx // 2, im.origin[1] + ny // 2, n)
    kernel = np.asarray(kernel, dtype=float)
    if kernel.shape != (n, n) or not np.isfinite(kernel).all() or kernel.max() <= 0:
        raise NoContrast("The PSF is missing or empty.")
    half = n // 2
    yy, xx = (np.indices((n, n), dtype=float) - half) / half
    bases = np.array([np.ones_like(xx), xx, yy])
    normal = np.empty((*w.shape, 3, 3))
    proj = np.empty((*w.shape, 3))
    for i, b in enumerate(bases):
        proj[..., i] = _sum(w, kernel * b)
        for j in range(i + 1):
            normal[..., i, j] = normal[..., j, i] = _sum(w, b * bases[j])
    # Condition numbers are checked before solving, including at masks.
    eigen = np.linalg.eigvalsh(normal)
    ok = eigen[..., 0] > eigen[..., -1] * 1.0e-8
    beta = np.zeros_like(proj)
    beta[ok] = np.linalg.solve(normal[ok], proj[ok, :, None])[..., 0]
    direct = _sum(w, kernel**2)
    projected = direct - np.sum(beta * proj, axis=-1)
    use = (w > 0).astype(float)
    footprint = (kernel >= params.footprint_level * kernel.max()).astype(float)
    ok &= (w > 0) & (direct > 0) & (projected > direct * 0.01)
    ok &= _sum(use, bases[0]) >= max(20, math.ceil(0.5 * n * n))
    ok &= _sum(use, footprint) >= (1 - params.max_masked_fraction) * footprint.sum()
    yy0, xx0 = np.indices(w.shape)
    ok &= np.minimum.reduce([yy0, xx0, ny - 1 - yy0, nx - 1 - xx0]) >= max(PATCH, params.edge_margin_px)
    if not ok.any():
        raise NoContrast("No unmasked pixels can separate a point source from a local sky plane.")
    norms = np.sqrt(np.where(ok, np.array([direct, projected]), 1.0))
    # Only the direct arm uses the archived, spatially varying background.
    # Subtract one constant for conditioning. The projected arm annihilates it.
    raw = np.asarray(im.image, dtype=float)
    weighted = w * np.where(w > 0, raw - np.median(raw[w > 0]), 0.0)
    first = _sum(w * analysis.residual, kernel)
    second = _sum(weighted, kernel)
    for i, b in enumerate(bases):
        second -= beta[..., i] * _sum(weighted, b)
    values = np.where(ok, np.array([first, second]) / norms, 0.0)
    if not np.isfinite(values).all():
        raise NoContrast("Nonfinite filter response.")
    return Scan(kernel, bases, beta, ok, norms, values, _spread(values[1, ok]), float(params.threshold_sigma))


def _tiles(a, reach, ix, iy, half):
    """Zero weight beyond an image boundary, never opposite-edge wrapping."""
    n = 2 * (reach + half) + 1
    dst = np.zeros((n, n))
    x, y = ix - half - reach, iy - half - reach
    x1, y1 = max(0, x), max(0, y)
    x2, y2 = min(a.shape[1], x + n), min(a.shape[0], y + n)
    dst[y1 - y : y2 - y, x1 - x : x2 - x] = a[y1:y2, x1:x2]
    return dst


def patch_response(analysis, lookup, x, y):
    """Exact local response per µJy at a known (possibly subpixel) position."""
    im = analysis.image
    ox, oy = im.origin
    ix, iy = math.floor(x + 0.5) - ox, math.floor(y + 0.5) - oy
    if not (0 <= iy < lookup.valid.shape[0] and 0 <= ix < lookup.valid.shape[1] and lookup.valid[iy, ix]):
        raise NoContrast("UNSUPPORTED_CENTRE")
    p = PATCH
    region = np.s_[iy - p : iy + p + 1, ix - p : ix + p + 1]
    n = len(lookup.kernel)
    half = n // 2
    delta = p + half
    width = 2 * delta + 1
    fake = im.psf.render(x, y, ix + ox - delta, iy + oy - delta, width, width)
    omega, source = im.pixel_solid_angle_sr(x, y)
    if not math.isfinite(omega) or omega <= 0 or not np.isfinite(fake).all():
        raise NoContrast("UNUSABLE_PSF_OR_SOLID_ANGLE")
    flux_factor = omega * 1.0e12
    weight = _tiles(analysis.weight, p, ix, iy, half)
    norm2 = float((fake[p:-p, p:-p] ** 2 * weight[p:-p, p:-p]).sum())
    if not math.isfinite(norm2) or norm2 <= 0:
        raise NoContrast("UNUSABLE_PROFILE")
    sigma = flux_factor / math.sqrt(norm2)
    window = np.lib.stride_tricks.sliding_window_view(fake * weight / flux_factor, (n, n))
    projection = lookup.projection[region]
    num = np.einsum("ijyx,yx->ij", window, lookup.kernel)
    sub = np.einsum("ijyx,kyx->ijk", window, lookup.bases)
    cor = num - np.sum(sub * projection, axis=-1)
    slope = np.array([num, cor]) / lookup.norms[:, region[0], region[1]]
    if lookup.spread is not None:
        slope = np.concatenate((slope, slope[1:2] / max(1.0, lookup.spread)))
    if not np.isfinite(slope).all():
        raise NoContrast("INVALID_RESPONSE")
    yy, xx = np.indices((2 * p + 1, 2 * p + 1))
    gate = (xx - p + ix + ox - x) ** 2 + (yy - p + iy + oy - y) ** 2 <= GATE_PX**2
    return region, gate, slope, sigma, source


def trial(analysis, lookup, x, y, fluxes):
    """Add one shifted profile at a time, counting only newly seeded peaks."""
    region, gate, response, sigma, source = patch_response(analysis, lookup, x, y)
    valid = lookup.valid[region]

    def cells(before, baseline_mask, after, new):
        # Return an index in each flattened patch, preserving subpixel sites.
        # A pre-existing seed disqualifies a trial even if it later moves.
        first = int(np.where(baseline_mask, before, -np.inf).argmax()) if baseline_mask.any() else None
        if new is None:
            return [first] + [None] * len(fluxes)
        best = np.where(new, after, -np.inf).reshape(len(fluxes), -1).argmax(axis=1)
        return [first] + [int(k) if hit else None for hit, k in zip(new.any(axis=(1, 2)), best)]

    out = {
        "x": float(x),
        "y": float(y),
        "sigma_ujy": sigma,
        "solid_angle_source": source,
        "n_gate": int((valid & gate).sum()),
        "modes": {},
    }
    for mode, baseline, change in zip(lookup.modes, lookup.scores(), response):
        before = baseline[region]
        maxima = _maxima(before, valid, lookup.threshold) & gate
        occupied = bool(maxima.any())
        additions = np.asarray(fluxes)[:, None, None] * change
        after = np.where(valid, before + additions, -np.inf)
        tops = maximum_filter(after, size=(1, 3, 3), mode="constant", cval=-np.inf)
        hit = gate & valid & (after >= lookup.threshold) & (after == tops)
        # A seed must respond positively to the injection. A neighbour
        # disappearing cannot make an unchanged peak a recovery.
        new = hit & (additions > 0)
        hits = np.any(new, axis=(1, 2))
        if mode == "field":
            # Ask whether the very same seed clears the plane threshold.
            # An existing direct peak cannot be a new paired recovery.
            other = lookup.values[1][region]
            matches = other + np.asarray(fluxes)[:, None, None] * response[1]
            initial = maxima & (other >= lookup.threshold)
            agreed = new & (matches >= lookup.threshold) & (response[1] > 0)
            out["paired"] = {
                "occupied": bool(initial.any()),
                "new_peak": None if occupied else agreed.any(axis=(1, 2)).tolist(),
                "peak_cells": cells(before, initial, after, None if occupied else agreed),
            }
        out["modes"][mode] = {
            "centre": float(before[PATCH, PATCH]),
            "peak": float(before[gate & valid].max()),
            "occupied": occupied,
            "new_peak": None if occupied else hits.tolist(),
            "peak_cells": cells(before, maxima, after, None if occupied else new),
        }
    return out


def _site(analysis, lookup, site, fluxes):
    copy = {k: site[k] for k in ("index", "ra_deg", "dec_deg", "wavelength_um") if k in site}
    if site.get("excluded"):
        return copy | {"excluded": site["excluded"]}
    try:
        x, y = map(float, analysis.image.world_to_pixel(site["ra_deg"], site["dec_deg"]))
        if not (math.isfinite(x) and math.isfinite(y)):
            raise NoContrast("OUTSIDE_IMAGE")
        return copy | trial(analysis, lookup, x, y, fluxes)
    except NoContrast as exc:
        return copy | {"excluded": str(exc)}


def contrast(analysis, params, row, *, include_map=True):
    """Run the same experiment at a target and its wavelength-compatible offsets."""
    if row.get("excluded"):
        return {"status": "EXCLUDED", "reason": row["excluded"]}
    try:
        lookup = scan(analysis, params)
        x, y = map(float, analysis.image.world_to_pixel(row["ra_deg"], row["dec_deg"]))
        if not (math.isfinite(x) and math.isfinite(y)):
            raise NoContrast("OUTSIDE_IMAGE")
        _, _, _, sigma, _ = patch_response(analysis, lookup, x, y)
    except NoContrast as exc:
        return {"status": "EXCLUDED", "reason": str(exc)}
    fluxes = [sigma * f for f in LEVELS]
    target = _site(analysis, lookup, row, fluxes)
    sites = [_site(analysis, lookup, c, fluxes) for c in row["controls"]]
    clean = [s for s in sites if s.get("modes") and not any(q["occupied"] for q in s["modes"].values())]
    summaries = {}
    for name in lookup.modes:
        tested = [s["modes"][name] for s in sites if s.get("modes") and not s["modes"][name]["occupied"]]
        summaries[name] = {
            "tested": len(tested),
            "recovered": [sum(t["new_peak"][i] for t in tested) for i in range(len(fluxes))],
            "common_recovered": [
                sum(s["modes"][name]["new_peak"][i] for s in clean) for i in range(len(fluxes))
            ],
        }
    paired = [s["paired"]["new_peak"] for s in sites if s.get("paired", {}).get("new_peak") is not None]
    summaries["paired"] = {
        "tested": len(paired),
        "recovered": [sum(t[i] for t in paired) for i in range(len(fluxes))],
        "common_recovered": [sum(s["paired"]["new_peak"][i] for s in clean) for i in range(len(fluxes))],
    }
    out = {
        "status": "COMPLETED",
        "threshold": lookup.threshold,
        "match_radius_px": GATE_PX,
        "n_pixels": int(lookup.valid.sum()),
        "field": lookup.report(),
        "levels": list(LEVELS),
        "fluxes_ujy": fluxes,
        "target": target,
        "sites": sites,
        "summary": summaries,
        "common": len(clean),
        "n_supported": sum("modes" in s for s in sites),
    }
    if include_map:
        # Small unquantised local score grids. Nulls mark unsupported cells.
        width = 2 * PATCH + 1

        def patch(site):
            if site.get("excluded"):
                return
            reg, _, change, _, _ = patch_response(analysis, lookup, site["x"], site["y"])
            site["patch"] = {
                "left": int(reg[1].start + analysis.image.origin[0]),
                "bottom": int(reg[0].start + analysis.image.origin[1]),
                "width": width,
            }
            for mode, base, d in zip(lookup.modes, lookup.scores(), change):
                site["patch"][mode] = {
                    "before": np.where(lookup.valid[reg], base[reg], None).ravel().tolist(),
                    "per_ujy": np.where(lookup.valid[reg], d, None).ravel().tolist(),
                }

        patch(target)
        for s in sites:
            patch(s)
    return out
