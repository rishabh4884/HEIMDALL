"""Stress test two-visit pixel omissions with known, pixel-integrated profiles.

This isolates one review screen. The nominal and local photometry use the
same joint fit here. No archive selection, source classification, sky controls
or calibrated survey false-alarm rate is simulated.
"""

from __future__ import annotations

import argparse
import json
from collections import Counter

import numpy as np

from heimdall.engine.psf import GaussianPsfModel
from heimdall.engine.scene import pixel_omissions, solve_scene
from heimdall.targets.repeat_fit import _estimate
from heimdall.targets.repeat_pixels import pixel_stress

CASES = ("empty", "marginal", "strong", "narrow", "spike", "repeated_spike", "coincident_light")


def exposure(i, psf, signal, noise, defect):
    result = solve_scene(psf * signal + noise + defect, np.ones_like(noise), [psf])
    f, s = float(result["values"][0]), float(result["sigma"][0])
    row = {
        "obs_id": str(i),
        "epoch_index": i,
        "mjd": 61000 + i * 35,
        "grid_scale": 1.0,
        "flux_ujy": f,
        "sigma_ujy": s,
        "alternate": {"flux_ujy": f, "sigma_ujy": s},
    }
    scene = {
        "formal_sigma_ujy": s,
        "flux_ujy": f,
        "stamp": {"size": 11, "data_mjy_sr": (psf * signal + noise + defect).ravel().tolist()},
        "pixel_omissions": pixel_omissions(result, 1.0),
    }
    return row, {"local_scene": scene}


def validate(trials, seed):
    rng = np.random.default_rng(seed)
    totals = {case: Counter() for case in CASES}
    for _ in range(trials):
        # Same noise and detector phases in all scenarios of this replicate.
        phase = rng.uniform(-0.5, 0.5, (2, 2))
        noise = rng.normal(size=(2, 11, 11))
        for case in CASES:
            width = 0.46 if case == "narrow" else 0.80
            model = GaussianPsfModel(width, "generated")
            profiles = [model.render(5 + x, 5 + y, 0, 0, 11, 11) for x, y in phase]
            typical = np.mean(
                [solve_scene(np.zeros((11, 11)), np.ones((11, 11)), [p])["sigma"][0] for p in profiles]
            )
            signal = (
                typical
                * {
                    "empty": 0.0,
                    "marginal": 4.0,
                    "strong": 7.0,
                    "narrow": 7.0,
                    "spike": 4.0,
                    "repeated_spike": 0.0,
                    "coincident_light": 7.0,
                }[case]
            )
            ms, rows = {}, []
            for i, p in enumerate(profiles):
                defect = np.zeros_like(p)
                if (case == "spike" and i == 0) or case == "repeated_spike":
                    defect[5, 5] = 9.0
                row, ms[str(i)] = exposure(i, p, signal, noise[i], defect)
                rows.append(row)
            fit = _estimate(rows, 1.0, 0.02)
            test = pixel_stress(rows, ms, fit)
            c = totals[case]
            c["pairs"] += 1
            if fit["snr"] >= 3 and all(x["snr"] >= 3 for x in fit["omitted"]):
                c["passes_epoch_omissions"] += 1
                c[test["check"] or "no_pixel_warning"] += 1
            if test["weakest"]["snr"] < 3 <= test["reference"]["snr"]:
                c["combined_lost_all_pairs"] += 1
    return {
        "seed": seed,
        "trials_per_scenario": trials,
        "scope": "Conditional sensitivity of a fixed model. Co-spatial unresolved light shares the strong-source inputs.",
        "counts": totals,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed", type=int, default=120344)
    parser.add_argument("--trials", type=int, default=500)
    args = parser.parse_args()
    if args.trials < 1:
        parser.error("--trials must be positive")
    print(json.dumps(validate(args.trials, args.seed), allow_nan=False, indent=2))
