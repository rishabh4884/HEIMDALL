"""Operational forecasts must respect the same evidence limits as validation."""

from __future__ import annotations

import copy
import math
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from heimdall.pipeline.results import canonical_hash
from heimdall.targets import blind_replay
from heimdall.targets import recovery_forecast as rf
from scripts.export_recovery_forecast import build


def request():
    return {
        "run_id": "R-test",
        "results_hash": "results",
        "data_origin": "REAL",
        "replay": {
            "request": {
                "pipeline": rf.PIPELINE,
                "method": blind_replay.METHOD,
                "config_hash": rf.CONFIG_HASH,
                "source_hash": "parent",
                "version": "tinv:COORD-123.10000+2.10000:12345678",
            }
        },
    }


def inputs():
    return SimpleNamespace(
        crop=(123.1, 2.1, 0.05),
        products={"test": {"sha256": "a" * 64}},
        observed={"test": {"product_checksum": "a" * 64}},
        measurements={"test": {}},
        rows={"test": {"obs_id": "test", "detector": 2}},
    )


class RecoveryForecastTests(unittest.TestCase):
    def test_package_is_reproducible_from_published_training_rows(self):
        actual, rebuilt = rf.calibration(), build()
        self.assertEqual(rf.CALIBRATION_HASH, canonical_hash(actual))
        self.assertEqual(actual["test_hash"], rebuilt["test_hash"])
        self.assertEqual(len(actual["groups"]), 11)
        for a, b in zip(actual["groups"], rebuilt["groups"], strict=True):
            self.assertEqual({**a, "omitted_fit": None}, {**b, "omitted_fit": None})
            self.assertEqual(a["omitted_fit"]["fit"]["fields"], 10)

        def models(data):
            return [data["global"]] + [g["omitted_fit"] for g in data["groups"]]

        for model, baseline in zip(models(actual), models(rebuilt), strict=True):
            self.assertEqual(model["training_hash"], baseline["training_hash"])
            self.assertEqual(model["validation"]["fields"], 12)
            np.testing.assert_allclose(model["fit"]["beta"], baseline["fit"]["beta"], atol=1.0e-6)
            self.assertAlmostEqual(
                model["validation"]["all"]["mae"], baseline["validation"]["all"]["mae"], places=6
            )
            self.assertLess(model["validation"]["interval"][1], 0)
        with patch.object(rf, "CALIBRATION_HASH", "changed"), self.assertRaises(ValueError):
            rf.calibration()

    def test_omit_entire_field_by_any_overlap_including_seam(self):
        model = rf.calibration()
        a, b = model["groups"][:2]
        sky = (123, 1)
        unrelated = {"new": {"sha256": "z"}}
        self.assertEqual(rf.select_fit(model, "new", sky, unrelated), (model["global"], None))
        for name, centre, products in (
            (a["field"], sky, unrelated),
            ("new", a["position"], unrelated),
            ("new", sky, {a["observations"][0]: {"sha256": "different"}}),
            ("new", sky, {"different": {"sha256": a["hashes"][0]}}),
        ):
            self.assertEqual(rf.select_fit(model, name, centre, products), (a["omitted_fit"], a["field"]))
        _, omitted = rf.select_fit(model, "new", (0.01, 28.4), unrelated)
        self.assertEqual(omitted, "COORD-359.98000+28.40000")
        self.assertEqual(rf.select_fit(model, b["field"], a["position"], unrelated), (None, None))

    def test_forecast_is_read_only_and_traces_terms(self):
        run = request()
        old = copy.deepcopy(run)
        with (
            patch.object(rf, "ContrastReview", return_value=inputs()),
            patch.object(rf, "inputs", return_value=({"noise_ratio": 1, "peak_density": 0.05}, None)),
        ):
            out = rf.forecast(None, run)
        self.assertEqual(old, run)
        self.assertEqual(out.pop("forecast_hash"), canonical_hash(out))
        self.assertEqual(
            (out["results_hash"], out["source_hash"], out["run_id"]), ("results", "parent", "R-test")
        )
        self.assertEqual(
            (out["authority"], out["n_available"], out["multiple"], out["min_sites"]),
            ("review_only", 1, 7, 8),
        )
        row = out["rows"]["test"]
        self.assertEqual(row["status"], "PREVIEW")
        self.assertEqual(row["sha256"], "a" * 64)
        log_odds = out["fit"]["beta"][0] + sum(row["log_odds_terms"].values())
        self.assertAlmostEqual(row["estimate"], 1 / (1 + math.exp(-log_odds)))

    def test_withhold_outside_domain_or_when_direct_test_is_blocked(self):
        for failure, x, reason, expected in (
            (None, {"noise_ratio": 2, "peak_density": 0.05}, None, "OUTSIDE_TRAINING_RANGE"),
            (None, {"noise_ratio": 1, "peak_density": 0}, None, "OUTSIDE_TRAINING_RANGE"),
            (None, None, "INSUFFICIENT_INPUTS", "INSUFFICIENT_INPUTS"),
            ("SATURATED", None, None, "SATURATED"),
        ):
            view = inputs()
            view.rows["test"]["excluded"] = failure
            with (
                patch.object(rf, "ContrastReview", return_value=view),
                patch.object(rf, "inputs", return_value=(x, reason)),
            ):
                out = rf.forecast(None, request())
            self.assertEqual(out["n_available"], 0)
            self.assertEqual(out["excluded"], {expected: 1})
            row = out["rows"]["test"]
            self.assertEqual(row["status"], "WITHHELD")
            self.assertNotIn("estimate", row)

    def test_no_numbers_when_provenance_or_scope_does_not_match(self):
        run = request()
        with patch.object(rf, "ContrastReview", side_effect=ValueError("cache")) as check:
            self.assertEqual(
                rf.forecast(None, run | {"data_origin": "SYNTHETIC"})["reason"], "DIFFERENT_METHOD"
            )
            for k in ("method", "config_hash", "pipeline"):
                req = run["replay"]["request"] | {k: "other"}
                self.assertEqual(
                    rf.forecast(None, run | {"replay": {"request": req}})["reason"], "DIFFERENT_METHOD"
                )
            check.assert_not_called()
            self.assertEqual(rf.forecast(None, run)["reason"], "UNVERIFIED_INPUTS")
        review = inputs()
        review.crop = (123, 2, 0.07)
        with patch.object(rf, "ContrastReview", return_value=review):
            self.assertEqual(rf.forecast(None, run)["reason"], "CUTOUT_SCALE")
            a, b = rf.calibration()["groups"][:2]
            review.crop = (*a["position"], 0.05)
            review.products["test"]["sha256"] = b["hashes"][0]
            out = rf.forecast(None, run)
            self.assertEqual(out["reason"], "OVERLAPPING_FIELDS")
            self.assertNotIn("rows", out)
