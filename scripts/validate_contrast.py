"""Compare controlled seed experiments without downloading data or changing saved searches.

PYTHONPATH=. python3 scripts/validate_contrast.py RUN_ID [RUN_ID ...]
Use one full search per direction. Distinct control positions within a field
are correlated. The bootstrap samples whole fields, never individual pixels.
"""

from __future__ import annotations

import argparse
import json
from collections import Counter
from dataclasses import replace

import numpy as np

from heimdall.api import Engine
from heimdall.config import load_settings
from heimdall.engine.contrast import LEVELS, METHOD
from heimdall.server import RE_RUN
from heimdall.targets.contrast_review import ContrastReview

MODES = ("field", "plane", "paired", "spread")


def evaluate(engine, run_id, seen, used):
    if not RE_RUN.fullmatch(run_id):
        raise ValueError("Supply only run identifiers")
    result = engine.load(run_id)
    exp = ContrastReview(engine, result)
    version = exp.base["version"]
    field = version.split(":")[1]
    inputs = {p["sha256"] for p in exp.products.values()}
    if (
        result["data_origin"] != "REAL"
        or result["replay"]["request"]["band_id"]
        or field in seen
        or used & inputs
    ):
        raise ValueError("Use each field and image once, with real full-image searches only")
    used.update(inputs)
    seen.add(field)
    placed = next(
        (
            r["metrics"].get("by_observation", [])
            for r in result["validation"]["runs"]
            if r["procedure"] == "injection_recovery"
        ),
        [],
    )
    zero = {r["obs_id"] for r in placed if r["injected"] == 0}
    recovery = np.zeros((len(MODES), len(LEVELS)), int)
    counts = Counter(images=len(exp.rows), eligible=0, common=0)
    exclusions = Counter()
    for obs in exp.rows:
        r = exp.evaluate(obs, include_map=False)
        if r["status"] != "COMPLETED" or any(m not in r["summary"] for m in MODES):
            exclusions[r.get("reason", "SPREAD_UNAVAILABLE")] += 1
            continue
        counts["eligible"] += 1
        counts["common"] += r["common"]
        if obs in zero:
            counts["no_isolated"] += 1
            counts["offsets_available_when_isolated_empty"] += int(r["common"] > 0)
        for i, key in enumerate(MODES):
            counts[key + "_positive"] += r["field"][key]["positive"]
            counts[key + "_negative"] += r["field"][key]["negative"]
            recovery[i] += r["summary"][key]["common_recovered"]
    return {
        "version": version,
        "run_id": run_id,
        "hash": result["results_hash"],
        "excluded": dict(exclusions),
        "counts": dict(counts),
        "recovered": dict(zip(MODES, recovery.tolist())),
    }


def summary(fields, seed=184103):
    counts = Counter()
    for f in fields:
        counts.update(f["counts"])
    rec = {k: np.sum([f["recovered"][k] for f in fields], axis=0).tolist() for k in MODES}
    active = [f for f in fields if f["counts"]["common"]]
    out = {"counts": dict(counts), "fields_with_trials": len(active), "recovered": rec}
    if len(active) < 2:
        return out
    # Pooled ratio of counts. Keep each field's denominator and numerator paired.
    n = len(active)
    rng = np.random.default_rng(seed)
    sample = rng.integers(0, n, (10000, n))
    support = np.array([f["counts"]["common"] for f in active])
    delta = np.array([np.array(f["recovered"]["paired"]) - np.array(f["recovered"]["field"]) for f in active])
    boot = delta[sample].sum(axis=1) / support[sample].sum(axis=1)[:, None]
    neg = np.array([f["counts"]["paired_negative"] - f["counts"]["field_negative"] for f in active])
    images = np.array([f["counts"]["eligible"] for f in active])
    out["paired_minus_field"] = {
        "seed": seed,
        "field_resamples": len(sample),
        "negative_count_change_per_image": float(neg.sum() / images.sum()),
        "negative_change_interval": np.quantile(
            neg[sample].sum(axis=1) / images[sample].sum(axis=1), [0.025, 0.975]
        ).tolist(),
        "recovery_fraction_change": (delta.sum(axis=0) / support.sum()).tolist(),
        "recovery_change_intervals": np.quantile(boot, [0.025, 0.975], axis=0).T.tolist(),
    }
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("runs", nargs="+")
    args = parser.parse_args()
    e = Engine(settings=replace(load_settings(), offline=True))
    seen, used = set(), set()
    fields = [evaluate(e, run_id, seen, used) for run_id in args.runs]
    print(
        json.dumps(
            {
                "method": METHOD,
                "levels": LEVELS,
                "fields": fields,
                "summary": summary(fields),
                "scope": "Same detector images, matched offset sites, no pre-existing filter peak in either arm. The sky directions are the resampling unit. Negative maxima are diagnostic, not a false-alarm rate.",
            },
            indent=2,
            allow_nan=False,
        )
    )


if __name__ == "__main__":
    main()
