"""Fixed-period transfer under synthetic, irregular ground-based sampling.

PYTHONPATH=. python3 scripts/validate_ztf.py --trials 250 --seed 24319
Reduced rotations for simulation speed. Pass --draws 9999 to match production.
"""

from __future__ import annotations

import argparse
import json
from collections import Counter

import numpy as np

from heimdall.context.ztf_time import DRAWS, YEAR, transfer

SCENARIOS = (
    "coherent",
    "noise",
    "block_offsets",
    "outlier",
    "red_noise",
    "one_year",
    "phase_resets",
    "drift",
    "annual",
    "wrong_period",
)


def experiment(rng, scenario, draws):
    period = YEAR if scenario == "annual" else 133.75
    proposal = {"period_days": period, "status": "REVIEW", "band": "RP", "source_id": "simulation"}
    years = np.repeat(np.arange(7), 26)
    t = years * YEAR + np.sort(rng.uniform(0, 218, size=(7, 26)), axis=1).ravel()
    y = 16 + rng.normal(0, 0.04, len(t))
    waves = 0.34 * np.sin(2 * np.pi * t / period + 0.3)
    if scenario in ("coherent", "annual"):
        y += waves
    if scenario == "one_year":
        y[years == 2] += waves[years == 2]
    if scenario == "wrong_period":
        y += 0.34 * np.sin(2 * np.pi * t / 157.3)
    if scenario == "drift":
        y += 0.0005 * t
    if scenario == "outlier":
        y[rng.integers(len(y))] += 2
    if scenario == "red_noise":
        x = rng.normal(size=len(t))
        for j, a in enumerate(np.exp(-np.diff(t) / 55), start=1):
            x[j] = a * x[j - 1] + np.sqrt(1 - a * a) * x[j]
        y += 0.19 * x
    if scenario == "phase_resets":
        y += 0.34 * np.sin(2 * np.pi * t / period + rng.uniform(0, 2 * np.pi, 7)[years])
    if scenario == "block_offsets":
        y += rng.normal(0, 0.45, 7)[years]
    obs = [{"hjd": float(tt + 2458170.0), "mag": float(v), "sigma": 0.04} for tt, v in zip(t, y)]
    return transfer(obs, proposal, 4, "POSITION_ONLY", draws=draws)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trials", type=int, default=250)
    parser.add_argument("--seed", type=int, default=24319)
    parser.add_argument("--draws", type=int, default=999)
    args = parser.parse_args()
    if not 1 <= args.trials <= 10000 or not 1 <= args.draws <= DRAWS:
        parser.error("Set 1 to 10000 trials and 1 to 9999 rotations")
    rng = np.random.default_rng(args.seed)
    outcome = {}
    for s in SCENARIOS:
        results = [experiment(rng, s, args.draws) for _ in range(args.trials)]
        outcome[s] = {
            "decisions": dict(Counter(r["status"] for r in results)),
            "positive_prediction_gain": sum(r.get("relative_gain", 0) > 0 for r in results),
            "median_gain": float(np.median([r["relative_gain"] for r in results if "relative_gain" in r])),
        }
    print(
        json.dumps({"settings": vars(args), "series_count": 4, "results": outcome}, indent=2, allow_nan=False)
    )


if __name__ == "__main__":
    main()
