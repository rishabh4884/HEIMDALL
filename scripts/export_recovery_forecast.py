"""Build the reviewed weights from the two published experiment tables.

Run with PYTHONPATH=. from the repository root. Only training field labels
are used for fitting. Evaluation determines whether a model can be displayed.
"""

from __future__ import annotations

import json
from pathlib import Path

from heimdall.targets.recovery_model import CONFIG_HASH, MODEL, PIPELINE, PRIMARY
from scripts.validate_recovery_model import audit, package, read

ROOT = Path(__file__).resolve().parents[1]


def _model(training, fresh):
    report = audit(training, fresh)
    score = report["evaluation"]
    if not report["review_decision"]["allowed"]:
        raise ValueError("The independently measured errors do not support displaying this model.")
    return {
        "fit": report["fit"][PRIMARY],
        "training_hash": report["training_hash"],
        "validation": {
            "fields": score["all"]["directions"],
            "images": score["all"]["images"],
            "placements": score["all"]["placements"],
            "all": score["all"][PRIMARY],
            "reference_mae": score["all"]["constant"]["mae"],
            "interval": score["all"]["paired"]["constant"]["interval"],
            "in_range": score["in_range"][PRIMARY],
            "in_range_images": score["in_range"]["images"],
            "detectors": {
                d: {"images": stats["images"], **stats[PRIMARY]}
                for d, stats in score["by_detector"].items()
                if stats["images"]
            },
        },
    }


def build():
    records = ROOT / "docs" / "recovery"
    training = read(records / "training.json")
    fresh = read(records / "heldout.json")
    fields = training["fields"]
    # Keep identifiers only for the overlap veto. They are never features.
    groups = []
    for i, g in enumerate(fields):
        left = package(fields[:i] + fields[i + 1 :])
        groups.append(
            {
                **{k: g[k] for k in ("field", "position", "observations", "hashes")},
                "omitted_fit": _model(left, fresh),
            }
        )
    return {
        "schema": "heimdall.recovery_calibration/1",
        "model": MODEL,
        "config_hash": CONFIG_HASH,
        "pipeline": PIPELINE,
        "test_hash": fresh["sample_hash"],
        "global": _model(training, fresh),
        "groups": groups,
    }


if __name__ == "__main__":
    model = build()
    print(json.dumps(model, allow_nan=False, indent=2, sort_keys=True))
