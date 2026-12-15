"""Read-only preview of a specific synthetic-source experiment.

The stored detector outputs and the pinned parent are verified before the
model sees them. Scores never enter detections, quality cuts or target claims.
"""

from __future__ import annotations

import json
from collections import Counter
from importlib.resources import files

from ..contracts.outcomes import HeimdallError
from ..engine.skygeom import angular_separation_deg
from ..pipeline.results import canonical_hash
from . import blind_replay
from .contrast_review import ContrastReview
from .recovery_model import (
    CONFIG_HASH,
    FEATURES,
    MIN_SITES,
    MODEL,
    MULTIPLE,
    PIPELINE,
    SCOPE,
    inputs,
    predict,
)

CALIBRATION_HASH = "sha256:0e0c6892c52d5dd6fe4bdcf07d4822ee0330083ae479ef2430714177111b0471"
SCHEMA = "heimdall.recovery_forecast/1"


def calibration():
    data = json.loads(
        files("heimdall.targets").joinpath("recovery_calibration.json").read_text(encoding="utf-8")
    )
    if (
        canonical_hash(data) != CALIBRATION_HASH
        or data["model"] != MODEL
        or data["config_hash"] != CONFIG_HASH
        or data["pipeline"] != PIPELINE
    ):
        raise ValueError("Unrecognised recovery calibration")
    return data


def select_fit(model, field, centre, products):
    """Never use a fit trained on this direction, observation or product."""
    ids = set(products)
    hashes = {p["sha256"] for p in products.values()}
    overlaps = [
        g
        for g in model["groups"]
        if g["field"] == field
        or angular_separation_deg(*centre, *g["position"]) < 1
        or ids.intersection(g["observations"])
        or hashes.intersection(g["hashes"])
    ]
    if not overlaps:
        return model["global"], None
    if len(overlaps) == 1:
        return overlaps[0]["omitted_fit"], overlaps[0]["field"]
    return None, None


def _preview(record, measured, row, fit):
    base = {"obs_id": row["obs_id"], "sha256": record["product_checksum"], "detector": row["detector"]}
    if row.get("excluded"):
        return base | {"status": "WITHHELD", "reason": row["excluded"]}
    x, reason = inputs(record, measured)
    if reason:
        return base | {"status": "WITHHELD", "reason": reason}
    outcome = predict(fit, x)
    if outcome["outside"]:
        return base | {"status": "WITHHELD", "reason": "OUTSIDE_TRAINING_RANGE", "inputs": x}
    return base | {
        "status": "PREVIEW",
        "inputs": x,
        "estimate": outcome["estimate"],
        "clipped": outcome["clipped"],
        "log_odds_terms": dict(zip(FEATURES, outcome["terms"], strict=True)),
    }


def _project(engine, run):
    request = (run.get("replay") or {}).get("request") or {}
    if (
        not request
        or run.get("data_origin") != "REAL"
        or request.get("pipeline") != PIPELINE
        or request.get("method") != blind_replay.METHOD
        or request.get("config_hash") != CONFIG_HASH
    ):
        return {"status": "UNAVAILABLE", "reason": "DIFFERENT_METHOD"}
    review = ContrastReview(engine, run)
    if not 0.04 <= review.crop[2] <= 0.06:
        return {"status": "UNAVAILABLE", "reason": "CUTOUT_SCALE"}
    model = calibration()
    chosen, omitted = select_fit(model, request["version"].split(":")[1], review.crop[:2], review.products)
    if chosen is None:
        return {"status": "UNAVAILABLE", "reason": "OVERLAPPING_FIELDS"}
    rows = {
        obs: _preview(review.observed[obs], review.measurements[obs], row, chosen["fit"])
        for obs, row in review.rows.items()
    }
    excluded = Counter(r["reason"] for r in rows.values() if r["status"] == "WITHHELD")
    return {
        **chosen,
        "status": "COMPLETED",
        "omitted_field": omitted,
        "test_hash": model["test_hash"],
        "calibration_hash": CALIBRATION_HASH,
        "n_available": len(rows) - sum(excluded.values()),
        "excluded": dict(excluded),
        "rows": rows,
    }


def forecast(engine, run):
    """Never make a direct signal test depend on availability of a forecast."""
    try:
        out = _project(engine, run)
    except (HeimdallError, OSError, ValueError, TypeError, KeyError, AttributeError, ArithmeticError):
        out = {"status": "UNAVAILABLE", "reason": "UNVERIFIED_INPUTS"}
    report = {
        "schema": SCHEMA,
        "model": MODEL,
        "scope": SCOPE,
        "authority": "review_only",
        "multiple": MULTIPLE,
        "min_sites": MIN_SITES,
        "run_id": run.get("run_id"),
        "results_hash": run.get("results_hash"),
        "source_hash": ((run.get("replay") or {}).get("request") or {}).get("source_hash"),
        **out,
    }
    return report | {"forecast_hash": canonical_hash(report)}
