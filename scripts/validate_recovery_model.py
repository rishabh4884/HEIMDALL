"""Reproduce a spatially held-out comparison of simulated recovery forecasts.

PYTHONPATH=. python3 scripts/validate_recovery_model.py collect RUN_ID ... > training.json
PYTHONPATH=. python3 scripts/validate_recovery_model.py audit training.json [heldout.json]
These are local reads. A search identifier selects a full, checksum-verified
real field. Intermediate JSON contains derived features and recovery counts.
"""

from __future__ import annotations

import argparse
import json
from collections import Counter
from dataclasses import replace
from pathlib import Path

import numpy as np

from heimdall.api import Engine
from heimdall.config import load_settings
from heimdall.engine.skygeom import angular_separation_deg
from heimdall.pipeline.results import canonical_hash
from heimdall.server import RE_RUN
from heimdall.targets import blind_replay
from heimdall.targets.contrast_review import ContrastReview
from heimdall.targets.recovery_model import (
    ARMS,
    CONFIG_HASH,
    MODEL,
    PIPELINE,
    PRIMARY,
    SCOPE,
    inputs,
    predict,
    train,
    training_count,
)

SEED = 947251
DRAWS = 10000
SCHEMA = "heimdall.recovery_sample/1"


def collect_field(engine, run_id):
    if not RE_RUN.fullmatch(run_id):
        raise ValueError("Supply only local, full run IDs")
    run = engine.load(run_id)
    exp = ContrastReview(engine, run)
    req = run["replay"]["request"]
    if req["method"] != blind_replay.METHOD or exp.base["data_origin"] != "REAL" or req["band_id"]:
        raise ValueError("Use current real, full-image searches only")
    field = req["version"].split(":")[1]
    out = {
        "field": field,
        "position": list(exp.crop[:2]),
        "radius": exp.crop[2],
        "config_hash": req["config_hash"],
        "pipeline": req["pipeline"],
        "version": req["version"],
        "source_hash": req["source_hash"],
        "result": run["results_hash"],
        "run": run_id,
        "rows": [],
        "observations": sorted(exp.observed),
        "hashes": sorted(p["sha256"] for p in exp.products.values()),
    }
    skipped = Counter()
    for obs in out["observations"]:
        base = exp.rows[obs]
        if base.get("excluded"):
            skipped[base["excluded"]] += 1
            continue
        features, reason = inputs(exp.observed[obs], exp.measurements[obs])
        if reason:
            skipped[reason] += 1
            continue
        response = exp.evaluate(obs, include_map=False)
        counts = training_count(response)
        if not counts:
            skipped[response.get("reason", "INSUFFICIENT_CONTROLS")] += 1
            continue
        hits, total = counts
        out["rows"].append(
            {
                "field": field,
                "observation": obs,
                "detector": base["detector"],
                "release": exp.measurements[obs]["release"],
                "hits": hits,
                "tested": total,
                "response": response["response_hash"],
                **features,
            }
        )
    out["excluded"] = dict(skipped)
    return out


def check_fields(fields):
    seen_obs, seen_hash, seen_fields = set(), set(), set()
    for i, group in enumerate(fields):
        obs = group["observations"]
        images = group["hashes"]
        included = [row["observation"] for row in group["rows"]]
        if (
            not obs
            or len(set(obs)) != len(obs)
            or len(set(images)) != len(images)
            or len(images) != len(obs)
            or len(included) != len(set(included))
            or not set(included).issubset(obs)
            or any(row["field"] != group["field"] for row in group["rows"])
            or sum(group["excluded"].values()) + len(included) != len(obs)
        ):
            raise ValueError("Inconsistent experiment membership")
        ra, dec = group["position"]
        if not (0 <= ra < 360 and -90 <= dec <= 90 and 0.04 <= group["radius"] <= 0.06):
            raise ValueError("Position or cutout scale outside the study design")
        if (
            group["field"] in seen_fields
            or seen_obs.intersection(group["observations"])
            or seen_hash.intersection(group["hashes"])
        ):
            raise ValueError("Duplicate field, observation or image bytes")
        if group["pipeline"] != PIPELINE or group["config_hash"] != CONFIG_HASH:
            raise ValueError("The trials used different configurations")
        if any(angular_separation_deg(*group["position"], *s["position"]) < 1 for s in fields[:i]):
            raise ValueError("Keep independent test directions at least a degree apart")
        seen_fields.add(group["field"])
        seen_obs.update(group["observations"])
        seen_hash.update(group["hashes"])


def package(fields):
    fields = sorted(fields, key=lambda g: g["field"])
    check_fields(fields)
    body = {"schema": SCHEMA, "model": MODEL, "fields": fields}
    return body | {"sample_hash": canonical_hash(body)}


def read(path):
    data = json.loads(Path(path).read_text())
    if package(data["fields"]) != data:
        raise ValueError("Sample method, order or digest changed")
    return data


def training_rows(fields):
    if any(not g["field"].startswith("COORD-") for g in fields):
        raise ValueError("Use only coordinate-selected directions for fitting")
    return [r for g in fields for r in g["rows"]]


def evaluate(train_fields, holdout=None):
    """Keep image-level and field-level denominators visible for each arm."""
    check_fields(train_fields + (holdout or []))
    by_field = []
    results = []
    for group in train_fields if holdout is None else holdout:
        rows = group["rows"]
        report = {
            "field": group["field"],
            "total": len(group["observations"]),
            "usable": len(rows),
            "excluded": group["excluded"],
            "images_outside": 0,
        }
        by_field.append(report)
        if not rows:
            continue
        use = [g for g in train_fields if g["field"] != group["field"]]
        fit = {k: train(training_rows(use), k) for k in ARMS}
        for row in rows:
            estimates = {k: predict(f, row) for k, f in fit.items()}
            outside = estimates[PRIMARY]["outside"]
            report["images_outside"] += int(outside)
            results.append(
                {
                    "field": row["field"],
                    "obs": row["observation"],
                    "outside": outside,
                    "detector": row["detector"],
                    "release": row["release"],
                    "observed": row["hits"] / row["tested"],
                    "tested": row["tested"],
                    **{k: d["estimate"] for k, d in estimates.items()},
                }
            )
    inside = [r for r in results if not r["outside"]]
    return {
        "fields": by_field,
        "all": summarize(results),
        "in_range": summarize(inside),
        "by_detector": {
            f"D{d}": summarize([r for r in results if r["detector"] == d], False) for d in range(1, 7)
        },
        "by_release": {
            k: summarize([r for r in results if r["release"] == k], False)
            for k in sorted({r["release"] for r in results})
        },
        "rows": results,
    }


def summarize(results, bootstrap=True):
    groups = sorted({r["field"] for r in results})
    n = len(groups)
    out = {"images": len(results), "directions": n, "placements": sum(r["tested"] for r in results)}
    if not n:
        return out
    truth = np.array([r["observed"] for r in results])
    by_field = np.array([np.array([g == r["field"] for r in results], float) for g in groups])
    by_field /= by_field.sum(axis=1, keepdims=True)
    maes = {}
    for k in ARMS:
        pred = np.array([r[k] for r in results])
        error = pred - truth
        maes[k] = by_field @ np.abs(error)
        out[k] = {
            "mae": float(np.mean(maes[k])),
            "rmse": float(np.sqrt(np.mean(by_field @ (error**2)))),
            "bias": float(np.mean(by_field @ error)),
        }
    if not bootstrap or n < 2:
        return out
    rng = np.random.default_rng(SEED)
    draw = rng.integers(0, n, size=(DRAWS, n))
    quantiles = [0.025, 0.975]
    out["paired"] = {}
    for k in ARMS:
        if k == PRIMARY:
            continue
        diff = maes[PRIMARY] - maes[k]
        out["paired"][k] = {
            "wins": int((diff < 0).sum()),
            "ties": int((diff == 0).sum()),
            "mae_change": float(diff.mean()),
            "interval": np.quantile(diff[draw].mean(axis=1), quantiles).tolist(),
        }
    out["field_mae"] = {name: {k: float(maes[k][i]) for k in ARMS} for i, name in enumerate(groups)}
    return out


def review_decision(evaluation):
    """Apply the criteria recorded before scoring the independent fields."""
    score = evaluation["all"]
    supported = evaluation["in_range"]
    valid = score["directions"] >= 8
    thresholds = {
        "at_least_eight_directions": valid,
        "better_than_all_references": bool(
            valid and all(score[PRIMARY]["mae"] < score[k]["mae"] for k in ARMS if k != PRIMARY)
        ),
        "interval_below_constant": bool(valid and score["paired"]["constant"]["interval"][1] < 0),
        "in_range_gain": bool(
            supported["directions"] and supported[PRIMARY]["mae"] < supported["constant"]["mae"]
        ),
    }
    return {"checks": thresholds, "allowed": all(thresholds.values()), "authority": "review_only"}


def audit(sample, other=None):
    fields = sample["fields"]
    rows = training_rows(fields)
    fit = {arm: train(rows, arm) for arm in ARMS}
    if other and not other["fields"]:
        raise ValueError("An empty test cannot stand in for an independent evaluation")
    evaluation = evaluate(fields, other["fields"] if other else None)
    return {
        "schema": "heimdall.recovery_audit/1",
        "method": MODEL,
        "scope": SCOPE,
        "training_hash": sample["sample_hash"],
        "test_hash": other["sample_hash"] if other else None,
        "split": "unseen" if other else "leave_one_direction_out",
        "review_decision": review_decision(evaluation) if other else None,
        "seed": SEED,
        "draws": DRAWS,
        "fit": fit,
        "evaluation": evaluation,
    }


def main():
    p = argparse.ArgumentParser(description=__doc__)
    action = p.add_subparsers(dest="action", required=True)
    action.add_parser("collect").add_argument("ids", nargs="+")
    t = action.add_parser("audit")
    t.add_argument("train")
    t.add_argument("test", nargs="?")
    args = p.parse_args()
    if args.action == "collect":
        e = Engine(settings=replace(load_settings(), offline=True))
        output = package([collect_field(e, r) for r in args.ids])
    else:
        output = audit(read(args.train), read(args.test) if args.test else None)
    print(json.dumps(output, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
