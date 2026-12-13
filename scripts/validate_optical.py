"""Reproducible stress test of the optical screen. Run with PYTHONPATH=. python3 scripts/validate_optical.py.

The synthetic records use visit-level observations. No archive access, fit
parameters or target identities are used. Counts describe these simulations only.
"""

from __future__ import annotations

import argparse
import json

import numpy as np
from astropy.timeseries import LombScargle

from heimdall.context.optical_time import screen


def validate(trials, seed=37341):
    rng = np.random.default_rng(seed)
    modes = ("white_noise", "correlated_noise", "isolated_spike", "linear_drift", "periodic", "seasonal_sampling")
    counts = {m: {"review": 0, "recovered": 0, "different_period": 0, "model_sensitive": 0, "sensitive_correct": 0} for m in modes}
    worst = 0
    for _ in range(trials):
        n = int(rng.integers(21, 44))
        t = np.sort(rng.choice(900, n, replace=False)) * 1.05 + rng.uniform(0, .04, n)
        ts = np.sort(rng.choice(225, n, replace=False))
        seasonal = (ts // 75) * 365.25 + (ts % 75) * 1.1
        white = rng.normal(0, .04, n)
        # Exponential covariance, no repeating component.
        corr = np.linalg.cholesky(np.exp(-np.abs(t[:, None] - t)/85)) @ rng.normal(0, .2, n)
        period = rng.uniform(35, 260)
        phase = rng.uniform(0, 2*np.pi)
        i = int(rng.integers(n))
        for mode in modes:
            x = seasonal if mode == "seasonal_sampling" else t
            y = white.copy()
            if mode == "correlated_noise":
                y += corr
            elif mode == "isolated_spike":
                y[i] += 1
            elif mode == "linear_drift":
                y += x / 800
            elif mode in ("periodic", "seasonal_sampling"):
                y += .18 * np.sin(phase + 2*np.pi*x/period)
            result = screen([{"time": a, "median_mag": b, "median_sigma_mag": .04, "start": a, "end": a} for a, b in zip(x, y)])
            if result["status"] in ("REVIEW", "MODEL_SENSITIVE"):
                review = result["status"] == "REVIEW"
                counts[mode]["review" if review else "model_sensitive"] += 1
                if mode in ("periodic", "seasonal_sampling"):
                    delta = abs(1 / result["best"]["period_days"] - 1/period) * np.ptp(x)
                    if review:
                        counts[mode]["recovered" if delta <= .5 else "different_period"] += 1
                    elif delta <= .5:
                        counts[mode]["sensitive_correct"] += 1
            if mode == "white_noise":
                spectrum = result["spectrum"]
                compare = LombScargle(x, y).power(np.asarray(spectrum["frequency_per_day"]), method="chi2")
                worst = max(worst, float(np.abs(compare - spectrum["power"]).max()))
    return {"seed": seed, "trials_per_scenario": trials, "counts": counts, "max_absolute_power_error_vs_astropy": worst}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trials", type=int, default=100)
    parser.add_argument("--seed", type=int, default=37341)
    args = parser.parse_args()
    if args.trials < 1:
        parser.error("Choose at least one trial.")
    print(json.dumps(validate(args.trials, args.seed), indent=2))
