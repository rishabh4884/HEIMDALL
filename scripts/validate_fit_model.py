"""Nested star holdouts for Deep Dive. No network access and no fitted state.

Run PYTHONPATH=. python3 scripts/validate_fit_model.py --directory PATH
on a directory of individual investigation JSON files (one copy per field).
Synthetic tests also run without a directory. These are diagnostics of fit
prediction, never a test of source detections or astrophysical variability.
"""

from __future__ import annotations

import argparse
import json
import math
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median

import numpy as np

from heimdall.targets.control_series import gaia_id
from heimdall.targets.fit_model import (
    MAX_DISTANCE,
    _fields,
    _pooled_prediction,
    _prediction,
    _same_band,
    _select,
)


def outer_test(groups):
    """Test the entire selection procedure on one unseen star at a time, including fallbacks."""
    rows = []
    for frames in groups.values():
        for held in sorted({sid for stars in frames.values() for sid in stars}):
            train = {obs: {s: x for s, x in stars.items() if s != held} for obs, stars in frames.items()}
            model = _select({o: s for o, s in train.items() if s})
            for obs, stars in frames.items():
                if held not in stars:
                    continue
                p = stars[held]
                peers = sorted(
                    (abs(v.x - p.x), v.star, v.y)
                    for v in train[obs].values()
                    if _same_band(p, v) and abs(v.x - p.x) <= MAX_DISTANCE
                )
                if len(peers) < 3:
                    rows.append({"star": held, "decision": "NO_PEERS"})
                    continue
                raw = median(y for _, _, y in peers[:3])
                pred = _prediction(model, p, train[obs])
                expected = pred[0] if pred else raw
                xs = [train[obs][s].x for _, s, _ in peers]
                supported = min(xs) <= p.x <= max(xs)
                pooled = median(y for _, _, y in peers)
                use_pool = pred is None and supported and len(peers) >= 5
                candidate = pooled if use_pool else expected
                actual = pred or _pooled_prediction(p, train[obs])
                if not math.isclose(actual[0] if actual else raw, candidate, abs_tol=1.0e-12):
                    raise ValueError("Production selection diverged from the specified fallback.")
                rows.append(
                    {
                        "star": held,
                        "decision": model["status"] if pred else "NEAREST_THREE",
                        "nearest": abs(raw - p.y),
                        "selected": abs(expected - p.y),
                        "median": abs(pooled - p.y),
                        "candidate": abs(candidate - p.y),
                        "candidate_pooled": use_pool,
                        "candidate_flag": supported
                        and p.y - candidate >= math.log(2.0)
                        and p.y > max(y for _, _, y in peers[:3]),
                        "supported": supported,
                        "raw_flag": p.y - raw >= math.log(2.0) and p.y > max(y for _, _, y in peers[:3]),
                        "flag": supported
                        and p.y - expected >= math.log(2.0)
                        and p.y > max(y for _, _, y in peers[:3]),
                    }
                )
    return rows


def summary(rows):
    counts = Counter(row["decision"] for row in rows)
    per_star = defaultdict(list)
    scores = ["nearest", "median", "selected", "candidate"]
    for row in rows:
        if "selected" in row:
            per_star[row["star"]].append([row[k] for k in scores])
    result = {"profiles": len(rows), "decisions": dict(counts), "stars_scored": len(per_star)}
    if per_star:
        errors = np.array([np.median(v, axis=0) for v in per_star.values()])
        affected = [r for r in rows if r["decision"].startswith("USE_")]
        result.update(
            median_absolute_log_error=dict(zip(scores, np.median(errors, axis=0).tolist())),
            mean_star_error=dict(zip(scores, np.mean(errors, axis=0).tolist())),
            review_flags=sum(r.get("flag", False) for r in rows),
            candidate_flags=sum(r.get("candidate_flag", False) for r in rows),
            candidate_pooled=sum(r.get("candidate_pooled", False) for r in rows),
            baseline_flags=sum(r.get("raw_flag", False) for r in rows),
            bracketed=sum(r.get("supported", False) for r in rows),
            changed_only_mean_absolute_log_error={
                k: sum(r[k] for r in affected) / len(affected) for k in scores
            }
            if affected
            else None,
        )
    return result


def simulate(trials, seed):
    rng = np.random.default_rng(seed)
    results = {}
    for mode in ("flat", "trend", "unstable", "sparse"):
        rows = []
        for i in range(trials):
            n, count = (5, 3) if mode == "sparse" else (14, 5)
            brightness = rng.uniform(math.log(12), math.log(150), n)
            star_offset = rng.normal(0.0, 0.08, n)
            series = []
            for image in range(count):
                x = brightness + rng.normal(0.0, 0.12, n)
                slope = 1.4 if mode == "trend" else rng.uniform(0.0, 1.8) if mode == "unstable" else 0.0
                y = (
                    (x - math.log(60.0)) * slope
                    + star_offset
                    + rng.normal(0.0, 0.12, n)
                    + rng.normal(0.0, 0.3)
                )
                series.append(
                    {
                        "obs_id": str(image),
                        "detector": 1,
                        "status": "MEASURED",
                        "release": "sim",
                        "pipeline_version": "1",
                        "control_fluxes": [
                            {
                                "gaia_source_id": f"{i}-{s}",
                                "snr": math.exp(x[s]),
                                "chi2_red": math.exp(y[s]),
                                "wavelength_um": 1.0,
                                "bandwidth_um": 0.04,
                            }
                            for s in range(n)
                        ],
                    }
                )
            rows.extend(outer_test(_fields(series, "")))
        results[mode] = summary(rows)
    return results


def field_summary(fields, seed=77293861, resamples=20000):
    """Paired resampling of whole directions. Do not count images as independent trials."""
    scores = [f["mean_star_error"] for f in fields.values() if f["stars_scored"]]
    if not scores:
        return {"scored_fields": 0}
    means = {name: float(np.mean([s[name] for s in scores])) for name in scores[0]}
    delta = np.asarray([s["candidate"] - s["selected"] for s in scores])
    result = {
        "scored_fields": len(scores),
        "mean_field_error": means,
        "candidate_minus_selected": float(delta.mean()),
        "better_fields": int(np.count_nonzero(delta < 0)),
        "worse_fields": int(np.count_nonzero(delta > 0)),
    }
    if len(scores) > 1:
        replicates = np.random.default_rng(seed).choice(delta, (resamples, len(scores))).mean(axis=1)
        result.update(
            seed=seed,
            resamples=resamples,
            paired_field_interval_95=np.quantile(replicates, [0.025, 0.975]).tolist(),
        )
    return result


def archive(directory):
    all_rows = []
    result = {}
    for path in sorted(directory.glob("*.json")):
        doc = json.loads(path.read_text())
        if "measurements" not in doc:
            continue
        ref = doc.get("reference") or {}
        sid = gaia_id(ref.get("source_id")) if ref.get("catalogue") == "Gaia DR3" else ""
        rows = outer_test(_fields(doc["measurements"], sid))
        result[path.stem] = summary(rows)
        all_rows.extend(rows)
    if not result:
        raise ValueError("No investigation JSON containing measurements in this directory")
    return {"fields": result, "combined": summary(all_rows), "directions": field_summary(result)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path)
    parser.add_argument("--trials", type=int, default=20)
    parser.add_argument("--seed", type=int, default=903843)
    args = parser.parse_args()
    output = {"trials": args.trials, "seed": args.seed}
    if args.trials > 0:
        output["synthetic"] = simulate(args.trials, args.seed)
    if args.directory:
        output["archive"] = archive(args.directory)
    print(json.dumps(output, allow_nan=False, indent=2))
