"""Independent input, fit, split and evaluation checks for the recovery forecast."""

from __future__ import annotations

import json
import math
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path

import numpy as np

from heimdall.engine.contrast import LEVELS, METHOD
from heimdall.targets import recovery_model as rm
from scripts import validate_recovery_model as audit


def fixture(j):
    group = f"COORD-{j}"
    rows = []
    for k in range(1 + j % 3):
        rows.append(
            {
                "observation": f"image_{j}_{k}",
                "field": group,
                "detector": j % 6 + 1,
                "release": "spherex_dr1",
                "noise_ratio": 1 + j * 0.02,
                "peak_density": 0.1 / (k + j + 1),
                "tested": 20,
                "hits": (j + 1) % 21,
            }
        )
    return {
        "field": group,
        "position": [(j * 5) % 360, 0],
        "radius": 0.05,
        "pipeline": rm.PIPELINE,
        "config_hash": rm.CONFIG_HASH,
        "excluded": {},
        "observations": [r["observation"] for r in rows],
        "hashes": ["sha:" + r["observation"] for r in rows],
        "rows": rows,
    }


class RecoveryModelTests(unittest.TestCase):
    def test_independent_result_and_review_criteria(self):
        root = Path(__file__).resolve().parents[1] / "docs/recovery"
        sample = audit.read(root / "training.json")
        held = audit.read(root / "heldout.json")
        report = audit.audit(sample, held)
        self.assertEqual(report["split"], "unseen")
        self.assertTrue(report["review_decision"]["allowed"])
        self.assertEqual(report["review_decision"]["authority"], "review_only")
        evaluation = report["evaluation"]
        score = evaluation["all"]
        self.assertEqual([score[k] for k in ("directions", "images", "placements")], [12, 132, 2525])
        self.assertAlmostEqual(score["combined"]["mae"], 0.103819014, places=6)
        self.assertEqual(score["paired"]["constant"]["wins"], 12)
        self.assertEqual(evaluation["in_range"]["images"], 130)
        for fail in (
            {"all": score | {"directions": 7}},
            {"all": score | {"noise": {"mae": 0.01}}},
            {"all": score | {"paired": {"constant": {"interval": [-0.4, 0.0]}}}},
            {"in_range": {"directions": 0}},
        ):
            self.assertFalse(audit.review_decision(evaluation | fail)["allowed"])

    def test_input_units_identity_and_scope(self):
        # 100 independent footprints, each covering 4 pixels.
        record = {
            "obs_id": "x",
            "product_checksum": "a",
            "meta": {"release": "spherex_dr1", "pipeline_version": "7.0.5"},
            "detection": {
                "status": "COMPLETED",
                "threshold_sigma": 5,
                "searchable_pixels": 400,
                "nominal_false_positives": 100 * 0.5 * math.erfc(5 / math.sqrt(2)),
                "n_peaks": 6,
                "method_id": "matched_filter_psf_fit",
                "method_version": "1.0.2",
                "background": {"method": "global sigma-clipped median", "rms": 4},
                "psf": {"kind": "EPSF_EMBEDDED", "approximation": False},
            },
        }
        target = {
            "obs_id": "x",
            "release": "spherex_dr1",
            "pipeline_version": "7.0.5",
            "product_checksum": "a",
            "saturation_risk": False,
            "forced": {"amplitude_sigma": 12, "status": "MEASURED"},
        }
        x, err = rm.inputs(record, target)
        self.assertIsNone(err)
        self.assertAlmostEqual(x["area_px"], 4)
        self.assertAlmostEqual(x["noise_ratio"], 1.5)
        self.assertAlmostEqual(x["peak_density"], 0.06)
        target["forced"]["flux_ujy"] = -50000
        target.update(name="named", expected=[1, 2])
        self.assertEqual(x, rm.inputs(record, target)[0])
        for bad in (
            {"obs_id": "y"},
            {"product_checksum": "b"},
            {"release": "different"},
            {"saturation_risk": None},
            {"forced": {"amplitude_sigma": np.nan, "status": "MEASURED"}},
        ):
            self.assertIsNone(rm.inputs(record, target | bad)[0])
        for bad in (
            {"n_peaks": -1},
            {"threshold_sigma": 7},
            {"searchable_pixels": 50},
            {"background": {}},
            {"method_version": "unknown"},
            {"psf": {"kind": "GAUSSIAN"}},
            {"n_peaks": False},
        ):
            d = record | {"detection": record["detection"] | bad}
            self.assertIsNone(rm.inputs(d, target)[0])

    def test_exclude_sparse_sites_and_incompatible_trials(self):
        data = {
            "method": METHOD,
            "data_origin": "REAL",
            "status": "COMPLETED",
            "levels": list(LEVELS),
            "threshold": 5,
            "common": 10,
            "summary": {"field": {"common_recovered": [1, 2, 6, 7, 8, 9, 10]}, "spread": {}},
        }
        self.assertEqual(rm.training_count(data), (6, 10))
        for change in (
            {"common": 7},
            {"common": 25},
            {"data_origin": "SYNTHETIC"},
            {"levels": [7]},
            {"threshold": 4},
            {"method": "foreign"},
            {"status": "EXCLUDED"},
        ):
            self.assertIsNone(rm.training_count(data | change))

    def test_region_balance_held_out_and_frozen_fit(self):
        groups = [fixture(j) for j in range(11)]
        rows = audit.training_rows(groups)
        baseline = rm.train(rows, "constant")
        expected = np.mean([g["rows"][0]["hits"] / 20 for g in groups])
        self.assertAlmostEqual(rm.predict(baseline, rows[0])["estimate"], expected)
        a = rm.train(rows)
        # Duplicating an entire direction cannot increase its weight in the fit.
        b = rm.train(rows + groups[0]["rows"] * 50)
        np.testing.assert_allclose(a["beta"], b["beta"], atol=1e-6)
        self.assertTrue(rm.predict(a, rows[0] | {"noise_ratio": 0.00001})["outside"])
        left = audit.evaluate(groups)
        changed = deepcopy(groups)
        changed[3]["rows"][0]["hits"] = 20
        right = audit.evaluate(changed)
        self.assertEqual(
            [r["combined"] for r in left["rows"] if r["field"] == "COORD-3"],
            [r["combined"] for r in right["rows"] if r["field"] == "COORD-3"],
        )
        self.assertEqual(left, audit.evaluate(groups))
        empty = fixture(12)
        empty.update(rows=[], excluded={"SATURATED": len(empty["rows"])})
        result = audit.evaluate(groups, [fixture(11), empty])
        self.assertEqual(result["all"]["directions"], 1)
        self.assertEqual(result["fields"][1]["usable"], 0)
        self.assertNotIn("paired", result["all"])
        with self.assertRaises(ValueError):
            rm.train(rows[:4])
        with self.assertRaises(ValueError):
            rm.train(rows + [rows[0] | {"field": "NASA-02"}])
        with self.assertRaises(ValueError):
            rm.train(rows + [rows[0] | {"tested": 7}])

    def test_no_leakage_by_alias_product_field_or_across_ra_zero(self):
        g = fixture(0)
        for key, value in [
            ("hashes", g["hashes"]),
            ("position", [359.98, 0]),
            ("config_hash", "other"),
            ("rows", g["rows"]),
            ("field", g["field"]),
            ("observations", g["observations"]),
        ]:
            with self.assertRaises(ValueError):
                audit.check_fields([g, fixture(3) | {key: value}])
        with self.assertRaises(ValueError):
            audit.check_fields([g, fixture(3) | {"radius": 8}])
        with self.assertRaises(ValueError):
            audit.audit(audit.package([fixture(i) for i in range(10)]), audit.package([]))
        with tempfile.TemporaryDirectory() as t:
            path = Path(t) / "sample.json"
            data = audit.package([g])
            path.write_text(json.dumps(data))
            self.assertEqual(audit.read(path), data)
            data["fields"][0]["rows"][0]["hits"] += 1
            path.write_text(json.dumps(data))
            with self.assertRaises(ValueError):
                audit.read(path)
