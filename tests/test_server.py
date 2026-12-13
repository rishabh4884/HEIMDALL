"""HTTP transport (heimdall.server): routing, validation, readiness-first behaviour, stable errors. Offline engine; no network."""

from __future__ import annotations

import json
import shutil
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

from heimdall.api import Engine
from heimdall.config import load_settings
from heimdall.server import Api, ApiError, make_handler


class ApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        env = {"HEIMDALL_STATE_DIR": str(self.tmp / "state"), "HEIMDALL_CACHE_DIR": str(self.tmp / "cache"), "HEIMDALL_OFFLINE": "1"}
        self.engine = Engine(settings=load_settings(environ=env))
        self.api = Api(self.engine)

    def tearDown(self):
        self.engine.data_service().close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def call(self, method, path, query=None, body=None):
        return self.api.handle(method, path, query or {}, body)

    def err(self, method, path, query=None, body=None):
        with self.assertRaises(ApiError) as cm:
            self.call(method, path, query, body)
        return cm.exception

    def test_health_reports_versions_offline_and_worker(self):
        code, h = self.call("GET", "/api/v1/health")
        self.assertEqual(code, 200)
        self.assertEqual(h["schema"], "heimdall.http/1.0")
        self.assertTrue(h["offline"])
        self.assertFalse(h["worker"]["running"])

    def test_submit_returns_202_job_and_reconnects_to_the_same_job(self):
        code, a = self.call("POST", "/api/v1/investigations", body={"target_id": "NASA-04"})
        self.assertEqual(code, 202)
        self.assertEqual(a["readiness"], "PREPARING")
        self.assertFalse(a["must_resubmit"])
        _, b = self.call("POST", "/api/v1/investigations", body={"target_id": "NASA-04"})
        self.assertEqual(a["job"]["job_id"], b["job"]["job_id"])
        code, st = self.call("GET", f"/api/v1/jobs/{a['job']['job_id']}")
        self.assertEqual((code, st["status"]["execution"]), (200, "PREPARING_DATA"))
        self.assertIn("not a non-detection", st["investigation"]["note"])
        _, lst = self.call("GET", "/api/v1/jobs", {"state": ["QUEUED"]})
        self.assertEqual(lst["total"], 1)
        code, c = self.call("POST", f"/api/v1/jobs/{a['job']['job_id']}/cancel")
        self.assertEqual(c["readiness"], "CANCELLED")
        self.assertTrue(c["must_resubmit"])

    def test_coordinate_submission_and_option_validation(self):
        code, a = self.call("POST", "/api/v1/investigations", body={"ra": 150.1, "dec": 2.2, "category": "VARIABLE_STAR", "options": {"max_observations": 8}})
        self.assertEqual(code, 202)
        self.assertEqual(a["investigation"]["target"], "COORD-150.10000+2.20000")
        for bad in ({"ra": 1.0}, {"ra": 1.0, "dec": 95.0}, {"target_id": "../etc"}, {"target_id": "NASA-04", "options": {"max_observations": 10_000}},
                    {"target_id": "NASA-04", "options": {"rm": 1}}, {"target_id": "NASA-04", "evil": 1}, {"ra": 1, "dec": 1, "category": "PLANET_X"},
                    {"target_id": "NASA-04", "options": {"detectors": [7]}}):
            self.assertEqual(self.err("POST", "/api/v1/investigations", body=bad).status, 400, bad)

    def test_coverage_of_an_unindexed_region_is_a_job_not_no_observations(self):
        code, c = self.call("GET", "/api/v1/coverage", {"ra": ["10"], "dec": ["-5"], "radius": ["0.05"]})
        self.assertEqual(code, 200)
        self.assertEqual(c["readiness"], "PREPARING")
        self.assertIsNone(c["observations"])
        self.assertIn("not 'no observations'", c["note"])
        self.assertEqual(self.err("GET", "/api/v1/coverage", {"ra": ["10"], "dec": ["-5"], "radius": ["40"]}).status, 400)
        self.assertEqual(self.err("GET", "/api/v1/coverage", {"ra": ["x"], "dec": ["-5"]}).status, 400)

    def test_saved_results_are_read_safely_and_versions_by_id(self):
        self.assertEqual(self.err("GET", "/api/v1/targets/NASA-01").status, 404)
        d = Path(self.engine.settings.state_dir) / "targets" / "NASA-01"
        d.mkdir(parents=True)
        doc = {"investigation_id": "tinv:NASA-01:0123abcd", "status": {"execution": "COMPLETED"}}
        (d / "0123abcd.json").write_text(json.dumps(doc))
        (d / "latest.json").write_text(json.dumps(doc))
        self.assertEqual(self.call("GET", "/api/v1/targets/NASA-01")[1]["investigation_id"], doc["investigation_id"])
        self.assertEqual(self.call("GET", "/api/v1/investigations/tinv:NASA-01:0123abcd")[1], doc)
        (d / "deadbeef.json").write_text(json.dumps(doc))  # file name and id disagree -> not served under the wrong id
        self.assertEqual(self.err("GET", "/api/v1/investigations/tinv:NASA-01:deadbeef").status, 404)
        self.assertEqual(self.err("GET", "/api/v1/targets/NASA-01/attempt").status, 404)
        newer = {"investigation_id": "tinv:NASA-01:1111beef", "created_at": "2026-11-15T09:00:00+00:00", "status": {"execution": "COMPLETED"},
                 "supersedes": {"investigation_id": "tinv:NASA-01:0123abcd", "reason": "rule fix"}}
        (d / "1111beef.json").write_text(json.dumps(newer))
        (d / "latest.json").write_text(json.dumps(newer))
        v = self.call("GET", "/api/v1/targets/NASA-01/versions")[1]
        self.assertEqual(v["latest_usable"], "tinv:NASA-01:1111beef")
        self.assertEqual(v["versions"][0]["investigation_id"], "tinv:NASA-01:1111beef")
        old = next(x for x in v["versions"] if x["investigation_id"] == "tinv:NASA-01:0123abcd")
        self.assertEqual(old["superseded_by"], "tinv:NASA-01:1111beef")
        self.assertEqual(self.err("GET", "/api/v1/targets/NASA-03/versions").status, 404)
        for bad in ("/api/v1/targets/..", "/api/v1/jobs/job;drop", "/api/v1/manifests/x", "/api/v1/targets/NASA-01%2F..%2F..%2Fx"):
            self.assertEqual(self.err("GET", bad).status, 400, bad)
        self.assertIn(self.err("GET", "/api/v1/investigations/tinv:NASA-01:../../x").status, (400, 404))  # rejected, never read
        self.assertEqual(self.err("GET", "/api/v1/nope").status, 404)
        self.assertEqual(self.err("GET", "/elsewhere").status, 404)


class HardeningTests(ApiTests):
    def test_ra_rounding_edge_and_coverage_snapping(self):
        code, _ = self.call("POST", "/api/v1/investigations", body={"ra": -1e-20, "dec": 0.0, "category": "VARIABLE_STAR"})
        self.assertEqual(code, 202)
        a = self.call("GET", "/api/v1/coverage", {"ra": ["10.00001"], "dec": ["-5.00002"], "radius": ["0.05"]})[1]
        b = self.call("GET", "/api/v1/coverage", {"ra": ["10.00003"], "dec": ["-5.00001"], "radius": ["0.05"]})[1]
        self.assertEqual(a["job"]["job_id"], b["job"]["job_id"])  # nearby pans share one index job
        q = a["queried_cone"]
        self.assertGreaterEqual(q["radius_deg"], 0.05)

    def test_corrupt_saved_record_is_a_server_error(self):
        d = Path(self.engine.settings.state_dir) / "targets" / "NASA-01"
        d.mkdir(parents=True)
        (d / "latest.json").write_text("{truncated")
        e = self.err("GET", "/api/v1/targets/NASA-01")
        self.assertEqual((e.status, e.code), (500, "RECORD_UNREADABLE"))


class FieldRunApiTests(ApiTests):
    def test_field_controls_are_opt_in_and_survive_the_job_boundary(self):
        from heimdall.fieldruns import _request
        field = {"ra": 96.911, "dec": -37, "detectors": [2]}
        for bad in [None, 0, 1, "false", []]:
            self.assertEqual(self.err("POST", "/api/v1/runs", body=field | {"run_validation": bad}).status, 400)
        ids = []
        for toggle in [{}, {"run_validation": False}, {"run_validation": True}]:
            code, res = self.call("POST", "/api/v1/runs", body=field | toggle)
            self.assertEqual(code, 202)
            ids.append(res["job"]["job_id"])
            job = self.engine.data_service().jobs.get(ids[-1])
            self.assertIs(_request(job["payload"]).run_validation, toggle.get("run_validation", False))
        self.assertEqual(ids[0], ids[1])
        self.assertNotEqual(ids[0], ids[2])
        self.assertEqual(self.engine.runs(), [])

    def test_field_run_is_an_explicit_durable_job_and_inputs_are_bounded(self):
        code, a = self.call("POST", "/api/v1/runs", body={"ra": 150.1, "dec": 2.2, "radius": 0.05, "detectors": [2], "max_observations": 4})
        self.assertEqual(code, 202)
        self.assertEqual(a["job"]["kind"], "FIELD_INVESTIGATION")
        self.assertFalse(a["must_resubmit"])
        self.assertIn("not a non-detection", a["note"])
        _, b = self.call("POST", "/api/v1/runs", body={"ra": 150.1, "dec": 2.2, "radius": 0.05, "detectors": [2], "max_observations": 4})
        self.assertEqual(a["job"]["job_id"], b["job"]["job_id"])
        st = self.call("GET", f"/api/v1/jobs/{a['job']['job_id']}")[1]
        self.assertEqual(st["readiness"], "PREPARING")
        for bad in ({"ra": 1, "dec": 1, "radius": 3}, {"ra": 1, "dec": 1, "max_observations": 500}, {"ra": 1, "dec": 1, "x": 1}, {"dec": 1}):
            self.assertEqual(self.err("POST", "/api/v1/runs", body=bad).status, 400, bad)
        self.assertEqual(self.err("GET", "/api/v1/runs/../../etc").status, 404)
        self.assertEqual(self.err("GET", "/api/v1/runs/R20990101T000000-deadbeef").status, 404)
        self.assertEqual(self.err("GET", "/api/v1/runs/notarun").status, 400)


class SocketTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        env = {"HEIMDALL_STATE_DIR": str(self.tmp / "state"), "HEIMDALL_CACHE_DIR": str(self.tmp / "cache"), "HEIMDALL_OFFLINE": "1"}
        self.engine = Engine(settings=load_settings(environ=env))

    def tearDown(self):
        self.engine.data_service().close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _serve(self, token=None):
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(Api(self.engine), token, None))
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        self.addCleanup(lambda: (httpd.shutdown(), httpd.server_close()))
        return f"http://127.0.0.1:{httpd.server_address[1]}"

    def _req(self, url, data=None, headers=None):
        req = urllib.request.Request(url, data=data, headers=headers or {}, method="POST" if data is not None else "GET")
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read()), dict(r.headers)
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.loads(e.read()), dict(e.headers)

    def test_round_trip_errors_and_cors(self):
        base = self._serve()
        code, body, hdr = self._req(base + "/api/v1/health", headers={"Origin": "http://localhost:5173"})
        self.assertEqual(code, 200)
        self.assertEqual(hdr.get("Access-Control-Allow-Origin"), "http://localhost:5173")
        code, body, hdr = self._req(base + "/api/v1/health", headers={"Origin": "http://evil.example"})
        self.assertIsNone(hdr.get("Access-Control-Allow-Origin"))
        code, body, _ = self._req(base + "/api/v1/investigations", data=b"{not json", headers={"Content-Type": "application/json"})
        self.assertEqual((code, body["error"]["code"]), (400, "INPUT_INVALID"))
        code, body, _ = self._req(base + "/api/v1/investigations", data=json.dumps({"target_id": "NASA-05"}).encode())
        self.assertEqual(code, 202)
        self.assertEqual(body["schema"], "heimdall.data_status/1.0")

    def test_negative_content_length_is_rejected(self):
        import http.client
        base = self._serve()
        host, port = base.split("//")[1].split(":")
        c = http.client.HTTPConnection(host, int(port), timeout=5)
        c.putrequest("POST", "/api/v1/investigations")
        c.putheader("Content-Length", "-1")
        c.endheaders()
        r = c.getresponse()
        self.assertEqual(r.status, 400)
        r.read()
        c.close()

    def test_bearer_token_is_enforced_when_configured(self):
        base = self._serve(token="t0k")
        self.assertEqual(self._req(base + "/api/v1/health")[0], 401)
        self.assertEqual(self._req(base + "/api/v1/health", headers={"Authorization": "Bearer t0k"})[0], 200)


if __name__ == "__main__":
    unittest.main()


class ScientistApiTests(ApiTests):
    def test_exposure_review_routes_freeze_and_page_requests(self):
        d = self.api.targets_dir / "NASA-02"
        d.mkdir(parents=True, exist_ok=True)
        inv = "tinv:NASA-02:abcd1234"
        (d / "abcd1234.json").write_text(json.dumps({"investigation_id": inv, "target": {"name": "Epsilon Indi B"}}))
        path = f"/api/v1/investigations/{inv}/exposure-review"
        self.assertEqual(self.call("GET", path)[1]["n_exposures"], 0)
        self.assertEqual(self.call("GET", path)[1]["method_version"], "exposure-review/3")
        self.assertEqual(self.call("GET", path, {"method": ["exposure-review/2"]})[1]["method_version"], "exposure-review/2")
        old = self.call("GET", path, {"method": ["exposure-review/1"]})[1]
        self.assertNotIn("learning", old["image_fit"])
        self.assertEqual(self.err("GET", path, {"method": ["exposure-review/42"]}).status, 400)
        self.assertEqual(self.call("GET", "/api/v1/exposure-reviews")[1]["reviews"], [])
        status, full = self.call("POST", path+"s", body={"scope": "full"})
        self.assertEqual(status, 201)
        self.assertEqual(self.call("POST", path+"s", body={"scope": "full"}), (200, full))
        result = self.call("GET", "/api/v1/exposure-reviews")[1]["reviews"][0]
        self.assertEqual(result["investigation_id"], inv)
        self.assertEqual(self.call("GET", "/api/v1/exposure-reviews/" + result["review_id"])[1], full)
        self.assertEqual(self.call("GET", "/api/v1/exposure-reviews", {"before": [str(result["cursor"])]})[1]["reviews"], [])
        self.assertEqual(self.err("POST", path+"s", body={"scope": "other"}).status, 400)

    def _save(self, tid, h, **over):
        d = Path(self.engine.settings.state_dir) / "targets" / tid
        d.mkdir(parents=True, exist_ok=True)
        doc = {"investigation_id": f"tinv:{tid}:{h}", "target": {"target_id": tid, "category": "MOVING_OBJECT"}, "data_origin": "REAL",
               "config_hash": "c1", "options": {"max_observations": 16}, "status": {"execution": "COMPLETED", "test_status": "PASSED"},
               "analyses": {"motion": {"verdict": "NOT_ASSESSABLE", "method_version": "1.0.0-provisional"}},
               "products": [{"obs_id": "OBS_A", "sha256": "ab" * 32, "release": "spherex_dr1", "retrieved_at": "t", "access_reference": "x"}],
               "measurements": [{"obs_id": "OBS_A", "status": "MEASURED"}], "hypotheses": [], "conclusion": {"quick_answer": "q"}}
        doc.update(over)
        (d / f"{h}.json").write_text(json.dumps(doc))
        return doc

    def test_capabilities_compare_and_reverse_lookup(self):
        caps = self.call("GET", "/api/v1/capabilities")[1]
        self.assertEqual(caps["schema"], "heimdall.capabilities/1.0")
        self.assertIn("field_run", [a["id"] for a in caps["analyses"]])
        self.assertIn("period_search", [n["id"] for n in caps["not_available"]])
        self._save("NASA-01", "0000aaaa")
        self._save("NASA-01", "1111bbbb", options={"max_observations": 8}, analyses={"motion": {"verdict": "NO_SIGNIFICANT_MOTION", "method_version": "1.0.0-provisional"}})
        self._save("NASA-02", "2222cccc", target={"target_id": "NASA-02", "category": "MOVING_OBJECT"})
        c = self.call("GET", "/api/v1/compare", {"a": ["tinv:NASA-01:0000aaaa"], "b": ["tinv:NASA-01:1111bbbb"]})[1]
        self.assertEqual(c["comparability"]["status"], "COMPARABLE")
        self.assertEqual(c["parameters"], {"max_observations": {"a": 16, "b": 8}})
        self.assertEqual(c["changes"]["verdicts"]["motion"], {"a": "NOT_ASSESSABLE", "b": "NO_SIGNIFICANT_MOTION"})
        x = self.call("GET", "/api/v1/compare", {"a": ["tinv:NASA-01:0000aaaa"], "b": ["tinv:NASA-02:2222cccc"]})[1]
        self.assertEqual((x["comparability"]["status"], x["changes"]), ("NOT_COMPARABLE", None))  # incompatible comparison excluded
        self.assertEqual(self.err("GET", "/api/v1/compare", {"a": ["x"], "b": ["y"]}).status, 400)
        lk = self.call("GET", "/api/v1/evidence/lookup", {"obs_id": ["OBS_A"]})[1]
        self.assertEqual(sorted(v["investigation_id"] for v in lk["versions"]),
                         ["tinv:NASA-01:0000aaaa", "tinv:NASA-01:1111bbbb", "tinv:NASA-02:2222cccc"])
        self.assertEqual(self.call("GET", "/api/v1/evidence/lookup", {"sha256": ["ab" * 32]})[1]["products"][0]["obs_id"], "OBS_A")
        for bad in ({"obs_id": ["../x"]}, {"sha256": ["zz"]}, {}):
            self.assertEqual(self.err("GET", "/api/v1/evidence/lookup", bad).status, 400)


class ReportApiTests(ScientistApiTests):
    def test_portable_report_identifies_data_methods_validation_and_limitations(self):
        self._save("NASA-01", "0000aaaa")
        d = Path(self.engine.settings.state_dir) / "targets" / "NASA-01"
        (d / "latest.json").write_text((d / "0000aaaa.json").read_text())
        rep = self.call("GET", "/api/v1/targets/NASA-01/report", {"format": ["json"]})[1]
        self.assertEqual(rep["schema"], "heimdall.report/1.0")
        self.assertEqual(rep["data"]["products"][0]["sha256"], "ab" * 32)
        self.assertIn("no method behind these claims is validated", rep["validation"]["statement"])
        self.assertEqual(rep["versions"][0]["investigation_id"], "tinv:NASA-01:0000aaaa")
        md = self.call("GET", "/api/v1/targets/NASA-01/report", {"format": ["md"]})[1]["markdown"]
        self.assertIn("## Claims", md)
        self.assertIn("## Limitations", md)
        self.assertEqual(self.err("GET", "/api/v1/targets/NASA-01/report", {"format": ["pdf"]}).status, 400)


class RunComparisonTests(unittest.TestCase):
    def test_run_comparison_reports_parameters_inputs_and_categories_and_refuses_disjoint_fields(self):
        from heimdall.scientist import compare_runs
        a = {"run_id": "R1", "data_origin": "REAL", "request": {"ra_deg": 150.1, "dec_deg": 2.2, "radius_deg": 0.05, "max_observations": 4},
             "observations": [{"obs_id": "X", "included": True}, {"obs_id": "Y", "included": True}], "detections": [1, 2], "sources": [1],
             "candidates": [{"category": "MOTION_CANDIDATE"}], "investigations": {"interpretation_counts": {"INCONCLUSIVE": 1}}, "results_hash": "h1"}
        b = dict(a, run_id="R2", request=dict(a["request"], max_observations=6), observations=[{"obs_id": "X", "included": True}, {"obs_id": "Z", "included": True}],
                 detections=[1, 2, 3], candidates=[], investigations={"interpretation_counts": {}}, results_hash="h2")
        c = compare_runs(a, b)
        self.assertEqual(c["comparability"]["status"], "COMPARABLE_WITH_LIMITATIONS")
        self.assertEqual(c["parameters"], {"max_observations": {"a": 4, "b": 6}})
        self.assertEqual((c["inputs"]["only_a"], c["inputs"]["only_b"]), (["Y"], ["Z"]))
        self.assertEqual(c["changes"]["candidate_categories"], {"a": {"MOTION_CANDIDATE": 1}, "b": {}})
        far = dict(b, request=dict(b["request"], ra_deg=200.0))
        self.assertEqual((compare_runs(a, far)["comparability"]["status"], compare_runs(a, far)["changes"]), ("NOT_COMPARABLE", None))
