"""Stress the interpretation of synthetic matched bands. Use PYTHONPATH=.

The unit is one exposure's formal standard error. These are generated fluxes,
not a survey completeness estimate or a sample of astrophysical sources.
"""

from __future__ import annotations

import argparse
import json
import math
from collections import Counter

import numpy as np

from heimdall.engine.config import EngineConfig
from heimdall.engine.sky_controls import (
    N_SKY,
    SKY_METHOD,
    SKY_RADIUS_ARCSEC,
    sky_control_positions,
)
from heimdall.targets.variability import analyse_variability


def sample(i, epoch):
    ra, dec = (359.998 + i * 0.001) % 360, 63.0
    points = [
        dict(p, sigma_ujy=1.0, wavelength_um=1.2, bandwidth_um=0.03) for p in sky_control_positions(ra, dec)
    ]
    return {
        "obs_id": f"S{i:02d}",
        "status": "MEASURED",
        "detector": 2,
        "mjd": 61000.0 + 60.0 * epoch,
        "pipeline_version": "test",
        "release": "synthetic",
        "expected": {"ra_deg": ra, "dec_deg": dec},
        "forced": {
            "status": "MEASURED",
            "wavelength_um": 1.2,
            "bandwidth_um": 0.03,
            "wavelength_source": "test",
            "flux_sigma_ujy": 1.0,
        },
        "local_scene": {
            "status": "MEASURED",
            "formal_sigma_ujy": 1.0,
            "off_position": {"n": 24, "scatter_snr": 1.0},
            "sky_controls": {"method": SKY_METHOD, "radius_arcsec": SKY_RADIUS_ARCSEC, "positions": points},
        },
    }


def validate(trials=1000, seed=991153):
    cfg = EngineConfig()
    rng = np.random.default_rng(seed)
    result = {}
    for case in (
        "noise",
        "same_epoch_duplicates",
        "isolated_spike",
        "common_sky",
        "target_only_bias",
        "faint_constant",
        "steady",
    ):
        n = 4
        copies = 4 if case == "same_epoch_duplicates" else 1
        rows = [sample(i, i // copies) for i in range(n * copies)]
        counts = Counter()
        base = 2.0 if case == "faint_constant" else 4.0 if case == "steady" else 0.0
        fluxes = []
        naive = []
        for _ in range(trials):
            samples = rng.normal(size=(n, 1 + N_SKY))
            if case == "isolated_spike":
                samples[0, 0] += 9.0
            if case == "common_sky":
                samples += 2.5
            if case == "target_only_bias":
                samples[:, 0] += 2.5
            samples[:, 0] += base
            simple = samples[:, 0].mean() * math.sqrt(n * copies)
            counts["naive_above_3"] += int(simple >= 3)
            for i, row in enumerate(rows):
                visit = samples[i // copies]
                row["forced"]["flux_ujy"] = float(visit[0])
                # Same pixels. Deliberately give the alternative fit the same bias in every trial.
                row["local_scene"]["flux_ujy"] = float(visit[0])
                for p, v in zip(row["local_scene"]["sky_controls"]["positions"], visit[1:]):
                    p["flux_ujy"] = float(v)
            band = analyse_variability(rows, cfg)["signed_repeats"]["bands"][0]
            counts[band["status"]] += 1
            if "estimate" in band:
                fit = band["estimate"]
                counts["mean_above_3"] += int(fit["snr"] >= 3.0)
                fluxes.append(fit["flux_ujy"])
                if fit.get("conditional_limit_ujy", math.inf) < base:
                    counts["bound_below_input"] += 1
            if (samples[:, 0] >= 3).any():
                naive.append(float(samples[samples[:, 0] >= 3, 0].mean()))
        result[case] = {
            "counts": dict(counts),
            "mean_of_signed_estimates": float(np.mean(fluxes)) if fluxes else None,
            "mean_of_only_positive_3sigma_samples": float(np.mean(naive)) if naive else None,
        }
    return {"trials_per_case": trials, "seed": seed, "cases": result}


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--trials", type=int, default=1000)
    cli.add_argument("--seed", type=int, default=991153)
    args = cli.parse_args()
    print(json.dumps(validate(args.trials, args.seed), indent=2, allow_nan=False))
