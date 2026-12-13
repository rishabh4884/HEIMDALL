"""Synthetic stress test of fixed-position amplitude estimates. Run with PYTHONPATH=.

No estimates from this script determine catalogue or detection thresholds.
"""

from __future__ import annotations

import argparse
import json

import numpy as np

from heimdall.engine.psf import GaussianPsfModel
from heimdall.engine.scene import move_neighbour, solve_scene, stress_test


def validate(trials=500, seed=915707):
    rng = np.random.default_rng(seed)
    rows = {}
    yy, xx = np.indices((11, 11))
    for case in (
        "isolated",
        "sky_gradient",
        "known_neighbour",
        "offset_neighbour",
        "wrong_width",
        "correlated_noise",
    ):
        samples = []
        moved = []
        for _ in range(trials):
            centre = 5 + rng.uniform(-0.5, 0.5, 2)
            theta = rng.uniform(0, 2 * np.pi)
            second = centre + rng.uniform(1.1, 3.8) * np.array([np.cos(theta), np.sin(theta)])
            sigma = rng.uniform(0.58, 0.9)
            psf = GaussianPsfModel(sigma, "synthetic")
            first = psf.render(*centre, 0, 0, 11, 11)
            model = psf
            truth = rng.uniform(0.0, 80.0)
            plane = rng.normal(0, 2) + rng.normal(0, 0.7) * (xx - 5) + rng.normal(0, 0.7) * (yy - 5)
            noise = rng.normal(size=xx.shape)
            if case == "correlated_noise":
                noise = (noise + np.roll(noise, 1, axis=0)) / np.sqrt(2)
            sky = plane if case != "isolated" else 0.0
            data = first * truth + sky + noise
            templates = [first]
            pos = None
            if case == "wrong_width":
                model = GaussianPsfModel(sigma * 0.85, "wrong")
                templates = [model.render(*centre, 0, 0, 11, 11)]
            if case in ("known_neighbour", "offset_neighbour"):
                data += psf.render(*second, 0, 0, 11, 11) * rng.uniform(150.0, 750.0)
                pos = second + (rng.normal(0, 0.25, 2) if case == "offset_neighbour" else 0.0)
                templates.append(psf.render(*pos, 0, 0, 11, 11))
            w = (rng.random(xx.shape) > 0.06).astype(float)
            result = solve_scene(data, w, templates)
            nominal = np.sum(w * data * templates[0]) / np.sum(w * templates[0] ** 2)
            err = result["values"][0] - truth

            def render(k, dx, dy, psf=model, target=centre, other=pos):
                x, y = target if k == 0 else other
                return psf.render(x + dx, y + dy, 0, 0, 11, 11)

            tests = stress_test(data, w, templates, render, result)
            shift = move_neighbour(data, w, templates, render, result)
            if shift and shift["status"] == "FITTED":
                moved.append([abs(shift["flux"] - truth), (shift["flux"] - truth) / shift["sigma"]])
            sensitive = any(t.get("change", 0) >= 3 or t.get("unresolved") for t in tests)
            shape = result["shape"]
            samples.append(
                [
                    abs(nominal - truth),
                    abs(err),
                    err / result["sigma"][0],
                    result["chi2_red"],
                    sensitive,
                    abs(shape["flux"] - truth),
                    (shape["flux"] - truth) / shape["sigma"],
                    shape["pull"],
                ]
            )
        raw, local, pull, chi2, sensitive, profiled, alt_pull, shape_z = np.array(samples).T
        rows[case] = {
            "median_abs_error_raw": float(np.median(raw)),
            "median_abs_error_scene": float(np.median(local)),
            "median_pull": float(np.median(pull)),
            "sd_pull": float(np.std(pull, ddof=1)),
            "within_1sigma": int(np.sum(abs(pull) <= 1)),
            "beyond_3sigma": int(np.sum(abs(pull) > 3)),
            "large_residuals": int(np.sum(chi2 >= 5)),
            "template_sensitive": int(np.sum(sensitive)),
            "median_abs_error_profiled": float(np.median(profiled)),
            "profiled_beyond_3sigma": int(np.sum(abs(alt_pull) > 3)),
            "shape_flags": int(np.sum(abs(shape_z) >= 3)),
            "missed_large_errors": int(
                np.sum((abs(pull) > 3) & (chi2 < 5) & (sensitive == 0) & (abs(shape_z) < 3))
            ),
        }
        if moved:
            err, scaled = np.array(moved).T
            rows[case].update(
                moved_n=len(err),
                moved_abs_error=float(np.median(err)),
                moved_beyond_3sigma=int(np.sum(abs(scaled) > 3)),
                moved_sd=float(np.std(scaled)),
            )
    return {"trials_per_case": trials, "seed": seed, "synthetic": rows}


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--trials", type=int, default=500)
    p.add_argument("--seed", type=int, default=915707)
    args = p.parse_args()
    if args.trials < 2:
        p.error("Choose two or more trials.")
    print(json.dumps(validate(args.trials, args.seed), allow_nan=False, indent=2))
