"""Regression checks for evidence paths, saved versions and the follow-up cutout budget."""
import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from heimdall.api import Engine
from heimdall.config import load_settings
from heimdall.contracts import HeimdallError
from heimdall.followup import plan, propose, run
from heimdall.server import Api
from heimdall.targets.evidence_paths import evidence_paths
from heimdall.targets.registry import TargetSpec


def record():
    spec = TargetSpec.from_coordinates(359.987654321, 3.123456789, category="VARIABLE_STAR")
    return {"investigation_id": f"tinv:{spec.target_id}:1234abcd", "target": spec.to_dict(), "data_origin": "REAL",
            "options": {"max_observations": 8, "mjd_start": 60000, "detectors": [1, 4]},
            "selection": {"n_selected": 8, "n_available": 25, "n_epochs_available": 3},
            "reference": {"status": "COORDINATE_ONLY"},
            "analyses": {"motion": {"verdict": "NOT_ASSESSABLE", "reasons": ["FEWER_THAN_2_EPOCHS"]},
                         "variability": {"verdict": "NOT_ASSESSABLE", "n_points_usable": 5}},
            "measurements": [{"obs_id": f"O{i}", "status": "MEASURED", "detector": 1, "saturation_risk": i == 1} for i in range(3)]}


class PathTests(unittest.TestCase):
    def test_limited_fit_leads_to_recorded_measurements_without_positive_inference(self):
        from heimdall.targets.claims import reading
        claim = {"analysis":"motion", "claim_id":"example", "claim_type":"NOT_ASSESSABLE", "statement":"No motion fit."}
        doc = {"analyses":{"motion":{"n_usable":1,"n_images":4}, "variability":{"light_curve":[
            {"usable":True,"wavelength_um":1.1},{"usable":False,"wavelength_um":.5},{"usable":True,"wavelength_um":4.2}],
            "upper_limits":[{"obs_id":"x","upper_limit_3sigma_ujy":3.}]}}}
        got = reading(claim,doc)
        self.assertEqual([x["chart"] for x in got["available"]],["spectrum","flux"])
        self.assertIn("1.100–4.200",got["available"][0]["detail"])
        self.assertEqual(reading(claim, {})["available"],[])
        self.assertEqual(got["claim_type"], "NOT_ASSESSABLE")

    def test_compact_reading_never_restores_an_assertion_downgraded_by_the_gate(self):
        from heimdall.targets.claims import reading
        claim = {"analysis": "motion", "claim_id": "example", "statement": "The obsolete claim.",
                 "claim_type": "INCONCLUSIVE", "downgraded_from": "DETECTION", "gate": {"failed_required": ["provenance"]}}
        summary = reading(claim, {})
        self.assertNotIn("obsolete", summary["text"])
        self.assertIn("failed checks", summary["text"])
        summary = reading(claim | {"claim_type": "CANDIDATE", "gate": {}}, {})
        self.assertIn("candidate", summary["text"])
        self.assertNotIn("obsolete", summary["text"])

    def test_merges_predictions_and_does_not_invent_a_catalogue_or_a_saturation_majority(self):
        doc = record()
        acts = propose(doc)
        self.assertNotIn("other_detectors", [a["kind"] for a in acts])
        sample, = [a for a in acts if a["kind"] == "more_epochs"]
        self.assertTrue({"apparent_motion", "intrinsic_variability", "registration_artifact"} <= set(sample["predictions"]))
        self.assertNotIn("catalogue_motion", sample["predictions"])
        self.assertEqual(sample["cost"]["new_products_max"], 16)
        self.assertEqual(next(a["params"] for a in acts if a["kind"] == "extend_dates"), {"mjd_start": None, "mjd_end": None})
        doc["measurements"][0]["saturation_risk"] = True
        other = propose(doc)[0]
        self.assertEqual(other["kind"], "other_detectors")
        self.assertEqual(other["params"]["detectors"], [2, 3, 5, 6])
        self.assertEqual(evidence_paths(doc)[0]["ref"], "O0")

    def test_exhausted_selection_and_local_records_do_not_queue_pointless_jobs(self):
        doc = record()
        doc["selection"]["n_available"] = 8
        doc["options"].pop("detectors")
        for m in doc["measurements"]:
            m["saturation_risk"] = True
        self.assertEqual({a["kind"] for a in propose(doc) if a["available"]}, {"extend_dates"})
        self.assertIn("coverage", [p["problem"] for p in evidence_paths(doc)])
        doc["data_origin"] = "SYNTHETIC"
        self.assertFalse(any(a["available"] for a in propose(doc)))
        doc["analyses"] = {}
        doc["measurements"] = []
        doc["field_catalogue"] = {"status": "FAILED"}
        doc["blind_pipeline"] = {"status": "FAILED", "reason": "processing failure"}
        self.assertTrue({"catalogue", "blind_failed"} <= {p["problem"] for p in evidence_paths(doc)})

    def test_no_coverage_and_source_identity_are_distinct(self):
        doc = record() | {"analyses": {}, "measurements": [], "discovery": {"outcome": "NO_OBSERVATIONS"},
                          "reference": {"status": "AMBIGUOUS", "reason": "two matches"}}
        self.assertEqual([p["problem"] for p in evidence_paths(doc)], ["identity", "coverage"])
        self.assertEqual([a["kind"] for a in propose(doc)], ["relax_filters"])


class FollowupVersionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.engine = Engine(settings=load_settings(environ={"HEIMDALL_STATE_DIR": self.tmp.name, "HEIMDALL_OFFLINE": "1",
                                                            "HEIMDALL_CACHE_DIR": self.tmp.name + "/cache"}))
        self.api = Api(self.engine)
        self.svc = self.engine.data_service()
        self.addCleanup(self.svc.close)
        self.doc = record()
        self.tid = self.doc["target"]["target_id"]
        self.inv = self.doc["investigation_id"]
        self.folder = Path(self.tmp.name) / "targets" / self.tid
        self.folder.mkdir(parents=True)
        (self.folder / "1234abcd.json").write_text(json.dumps(self.doc))
        self.latest = record() | {"investigation_id": f"tinv:{self.tid}:cccccccc"}
        self.latest["options"]["mjd_start"] = 61000
        (self.folder / "latest.json").write_text(json.dumps(self.latest))

    def test_coordinate_snapshot_round_trip_preserves_precision_and_original_dates(self):
        status, data = self.api.handle("GET", f"/api/v1/investigations/{self.inv}/followup", {}, None)
        self.assertEqual(status, 200)
        status, latest = self.api.handle("GET", f"/api/v1/targets/{self.tid}/followup", {}, None)
        self.assertNotEqual(data["from_investigation"], latest["from_investigation"])
        self.assertTrue(set(a["action_id"] for a in data["actions"]).isdisjoint(a["action_id"] for a in latest["actions"]))
        self.assertEqual(self.svc.db.one("SELECT COUNT(*) FROM jobs")[0], 0)
        aid = next(a["action_id"] for a in data["actions"] if a["kind"] == "more_epochs")
        code, result = self.api.handle("POST", f"/api/v1/followup/{aid}/run", {}, {})
        self.assertEqual(code, 202)
        payload = self.svc.jobs.get(result["job_id"])["payload"]
        self.assertEqual(payload["spec"]["seed_ra_deg"], 359.987654321)
        self.assertEqual(payload["spec"]["seed_dec_deg"], 3.123456789)
        self.assertEqual(payload["spec"]["category"], "VARIABLE_STAR")
        self.assertEqual(payload["options"]["mjd_start"], 60000)
        self.assertEqual(payload["options"]["max_observations"], 16)
        self.assertEqual(payload["options"]["detectors"], [1, 4])
        self.assertEqual(plan(self.engine, self.tid)["budget"]["committed"], 0)

    def test_unavailable_version_cannot_redirect_to_latest(self):
        action = plan(self.engine, self.tid, snapshot=self.doc)["next_action"]
        (self.folder / "1234abcd.json").unlink()
        with self.assertRaises(HeimdallError):
            run(self.engine, action)
        self.assertEqual(self.svc.db.one("SELECT COUNT(*) FROM jobs")[0], 0)

    def test_parallel_requests_share_a_reservation_and_failed_submissions_release_it(self):
        data = plan(self.engine, self.tid, snapshot=self.doc, budget_products=8)
        actions = [a["action_id"] for a in data["actions"] if a["within_budget"] and a["available"]]
        self.assertGreaterEqual(len(actions), 2)
        with patch("heimdall.targets.prepare.request_investigation", side_effect=RuntimeError("queue offline")):
            with self.assertRaises(RuntimeError):
                run(self.engine, actions[0], budget_products=8)
        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda a: run(self.engine, a, budget_products=8), actions[:2]))
        self.assertEqual(sorted(r["state"] for r in results), ["PROPOSED", "SUBMITTED"])
        self.assertEqual(plan(self.engine, self.tid, snapshot=self.doc)["budget"]["committed"], 8)
