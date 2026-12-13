"""Stress the aligned display residual, not a transient significance test.

Run PYTHONPATH=. python3 scripts/validate_pair.py --trials 500 --seed 728349
The input is independent pixel-integrated Gaussian light, not the renderer
used to generate the comparison kernels. The two views differ in detector
rotation, pointing phase, subpixel response and PSF size. Keep the same
random noise in related trials to isolate the effect of changing the scene.
"""

from __future__ import annotations

import argparse
import json
from types import SimpleNamespace

import numpy as np
from scipy.ndimage import gaussian_filter
from scipy.special import ndtr

from heimdall.engine.image_pair import (
    clipped_median,
    convolve,
    local_kernel,
    resample,
    tangent_grid,
)
from heimdall.engine.psf import EpsfModel
from heimdall.engine.skygeom import offsets_arcsec
from heimdall.synthetic import _epsf_array

N, SCALE, STEP = 39, 6.15, 3.0
CENTRE = (359.998, 67.0)
MID = (N // 2, N // 2)
CASES = ("empty", "constant", "change", "wrong_response", "pointing_error", "correlated_noise")


class Image:
    def __init__(self, rng):
        self.sigma = rng.uniform(0.43, 0.95)
        self.phase = rng.uniform(-0.5, 0.5, 2) + 19.0
        angle = rng.uniform(0, 2 * np.pi)
        self.matrix = np.array([[np.cos(angle), np.sin(angle)], [np.sin(angle), -np.cos(angle)]])
        self.meta = SimpleNamespace(pixel_scale_arcsec=SCALE)
        self.psf = EpsfModel(
            _epsf_array(self.sigma, 5, 28)[None],
            np.array([self.phase]),
            (5, 5),
            (0, 0),
            "SYNTHETIC",
            "simulation",
        )
        self.origin = (0, 0)
        self.variance = rng.uniform(0.7, 1.3, (N, N))
        self.noise = rng.standard_normal((N, N))
        self.image = self.noise * np.sqrt(self.variance)
        self.cwave = self.cband = self.spectral_wcs = None

    def world_to_pixel(self, ra, dec):
        off = offsets_arcsec(ra, dec, *CENTRE) @ self.matrix / SCALE
        return np.moveaxis(off + self.phase, -1, 0)

    def bad_mask(self):
        return np.zeros_like(self.variance, dtype=bool)

    def star(self, scale=1.0, shift=0.0):
        x, y = self.phase
        edges = np.arange(N + 1) - 0.5
        dx = np.diff(ndtr((edges - x - shift) / (self.sigma * scale)))
        dy = np.diff(ndtr((edges - y) / (self.sigma * scale)))
        return np.outer(dy, dx)


def project(image, kernel, coords, second):
    # Report the central sample after the common-grid background step.
    sample = resample(image, *coords)
    scene = image.star() * 300.0
    blurred = gaussian_filter(image.noise, 0.75)
    variant = blurred / blurred.std() * np.sqrt(image.variance)
    values = []
    for source in (
        image.image,
        image.image + scene,
        image.image + scene * (1.3 if second else 1.0),
        image.image + (image.star(scale=1.15) * 300 if second else scene),
        image.image + (image.star(shift=0.15) * 300 if second else scene),
        variant,
    ):
        sample.brightness = sample.mapping.values(source)
        median = clipped_median(sample.brightness)
        v, var, _ = convolve(sample, kernel, sample.usable, median)
        values.append([sample.brightness[MID] - median, v[MID]])
    return np.array(values), np.array([sample.variance[MID], var[MID]])


def validate(trials, seed):
    rng = np.random.default_rng(seed)
    coords = tangent_grid(*CENTRE, N * STEP, N)
    results = []
    for _ in range(trials):
        a, b = Image(rng), Image(rng)
        ka, kb = [local_kernel(i, *CENTRE, STEP) for i in (a, b)]
        first, va = project(a, kb, coords, False)
        second, vb = project(b, ka, coords, True)
        results.append((second - first) / np.sqrt(va + vb))
    z = np.array(results)
    if not np.isfinite(z).all():
        raise ValueError("Unexpected missing central sample")
    summary = {}
    for i, name in enumerate(CASES):
        summary[name] = {}
        for k, method in enumerate(("direct", "cross_convolution")):
            pulls = z[:, i, k]
            summary[name][method] = {
                "median": round(float(np.median(pulls)), 3),
                "standard_deviation": round(float(pulls.std(ddof=1)), 3),
                "n_abs_over_3": int((np.abs(pulls) > 3).sum()),
                "n_positive_over_3": int((pulls > 3).sum()),
            }
    return {"seed": seed, "paired_trials_per_case": trials, "synthetic": True, "cases": summary}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trials", type=int, default=500)
    parser.add_argument("--seed", type=int, default=728349)
    args = parser.parse_args()
    if args.trials < 2:
        parser.error("Use at least two trials.")
    print(json.dumps(validate(args.trials, args.seed), indent=2, allow_nan=False))
