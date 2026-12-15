"""The position check must remain downstream of the unmodified peak search."""

import json
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

from heimdall.api import Engine
from heimdall.config import load_settings
from heimdall.contracts import HeimdallError
from heimdall.data_access.cache import sha256_file
from heimdall.data_access.local_fits import read_header_summary
from heimdall.dataservice.schemas import JobState
from heimdall.engine.sky_controls import sky_control_positions
from heimdall.pipeline.results import canonical_hash
from heimdall.server import Api, ApiError
from heimdall.targets import blind_replay
from heimdall.targets.blind_compare import compare_search
from heimdall.targets.investigate import TARGET_SCHEMA, target_result_hash
from tests.helpers import generated


def prediction(ra=30.0, dec=-10.0):
    return {"ra_deg": ra, "dec_deg": dec, "cov_arcsec2": [[0.01, 0.0], [0.0, 0.01]]}


class SavedSearch(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        self.engine = Engine(
            settings=load_settings(
                environ={
                    "HEIMDALL_OFFLINE": "1",
                    "HEIMDALL_STATE_DIR": str(root),
                    "HEIMDALL_CACHE_DIR": str(root / "cache"),
                }
            )
        )
        self.api = Api(self.engine)
        self.addCleanup(self.api.svc.close)
        tid = "COORD-30.00000-10.00000"
        self.version = f"tinv:{tid}:c0ffee42"
        self.route = "/api/v1/investigations/" + self.version + "/blind-search"
        self.source = root / "targets" / tid / "c0ffee42.json"
        self.source.parent.mkdir(parents=True)
        self.doc = {
            "schema": TARGET_SCHEMA,
            "investigation_id": self.version,
            "target": {"target_id": tid},
            "data_origin": "SYNTHETIC",
            "cutout": {"center_ra_deg": 30.0, "center_dec_deg": -10.0, "size_deg": 0.14},
            "products": [],
            "measurements": [],
        }
        self.files = []
        parent = root / "cache" / "irsa-spherex" / "a0"
        parent.mkdir(parents=True)
        for i, path in enumerate(
            generated("savedsearch", detectors=(1,), visits_per_epoch=1, n_stars=5).files
        ):
            meta = read_header_summary(path)
            obs = meta["observation_id"] + "D1"
            digest = sha256_file(path)
            dest = parent / f"product-{i}.bin"
            shutil.copyfile(path, dest)
            self.files.append(dest)
            dest.with_suffix(".json").write_text(
                json.dumps({"sha256": digest, "url": "ignore", "path": "/does-not-exist"})
            )
            self.doc["products"].append({"obs_id": obs, "sha256": digest, "release": "synthetic"})
            self.doc["measurements"].append(
                {
                    "obs_id": obs,
                    "detector": 1,
                    "status": "MEASURED",
                    "mjd": meta["mjd"],
                    "expected": prediction(),
                    "product_checksum": digest,
                }
            )
        self.band = "RPT:D1:001"
        self.doc["analyses"] = {
            "variability": {
                "signed_repeats": {
                    "bands": [
                        {
                            "band_id": self.band,
                            "rows": [{"obs_id": row["obs_id"]} for row in self.doc["products"][:2]],
                        }
                    ]
                }
            }
        }
        self.write()
        for name in ["latest.json", "latest_attempt.json"]:
            self.source.with_name(name).write_text("unrelated")

    def write(self):
        self.doc["results_hash"] = target_result_hash(self.doc)
        self.source.write_text(json.dumps(self.doc))

    def request(self, **kwargs):
        return self.api.handle("POST", self.route, {}, kwargs)

    def test_job_is_local_idempotent_reproducible_and_leaves_parent_alone(self):
        before = {p: p.read_bytes() for p in self.source.parent.glob("*.json")}
        with (
            patch("socket.create_connection", side_effect=AssertionError("network")),
            patch.object(self.engine, "source", side_effect=AssertionError("archive adapter")),
        ):
            code, preview = self.request(preview=True, band_id=self.band)
            self.assertTrue(preview["available"])
            self.assertEqual((code, preview["n_images"], preview["no_recorded_psf"]), (200, 2, [1]))
            self.assertFalse(self.api.svc.jobs.list())
            code, queued = self.request(band_id=self.band, source_hash=preview["request"]["source_hash"])
            self.assertEqual(code, 202)
            jid = queued["job"]["job_id"]
            self.assertEqual(self.request(band_id=self.band)[1]["job"]["job_id"], jid)
            self.assertNotIn("archive access", queued["message"])
            self.assertEqual(self.api.svc.run_job(jid)["state"], JobState.COMPLETE)
            status = self.api.job(jid)
            run_id = status["run"]["run_id"]
            self.assertEqual(self.request(band_id=self.band)[1]["run_id"], run_id)
            self.assertEqual(self.request(preview=True, band_id=self.band)[1]["prior"]["run_id"], run_id)
            self.assertIsNone(self.request(preview=True, band_id=self.band, run_validation=True)[1]["prior"])
            result = self.engine.load(run_id)
            self.assertEqual(result["data_origin"], "SYNTHETIC")
            self.assertEqual(result["replay"]["comparison"]["n_requested"], 2)
            self.assertEqual(result["replay"]["request"], preview["request"])
            self.assertEqual(set(preview["obs_ids"]), {x["obs_id"] for x in result["observations"]})
            self.assertEqual(len(self.engine.store.list()), 1)
            self.assertTrue(self.engine.reproduce(run_id)["identical"])
        self.assertEqual({p: p.read_bytes() for p in before}, before)

    def test_prediction_moves_comparison_only_and_queue_rejects_changed_source(self):
        p = self.request(preview=True)[1]["request"]
        a, _ = blind_replay.execute(self.engine, p, save=False)
        for m in self.doc["measurements"]:
            m["expected"] = prediction(30.2)
            m["flux_ujy"] = 1.0e8
        self.write()
        with self.assertRaises(HeimdallError):
            blind_replay.execute(self.engine, p, save=False)
        with self.assertRaises(HeimdallError):
            self.request(source_hash=p["source_hash"])
        b, _ = blind_replay.execute(self.engine, self.request(preview=True)[1]["request"], save=False)
        self.assertTrue(a["detections"])
        for key in ["detections", "rejected_detections", "sources", "associations", "epochs", "request"]:
            self.assertEqual(a[key], b[key], key)
        self.assertEqual(b["replay"]["comparison"]["excluded"], {"OUTSIDE_IMAGE": 3})
        self.assertNotEqual(a["results_hash"], b["results_hash"])

    def test_changed_inputs_block_partial_search_and_can_be_repaired(self):
        jid = self.request()[1]["job"]["job_id"]
        data = self.files[0].read_bytes()
        self.files[0].write_bytes(b"changed")
        self.assertEqual(self.request(preview=True)[1]["missing"][0]["reason"], "CHECKSUM_MISMATCH")
        self.assertEqual(self.api.svc.run_job(jid)["state"], JobState.FAILED)
        self.assertFalse(self.engine.store.list())
        self.files[0].unlink()
        self.assertEqual(self.request(preview=True)[1]["missing"][0]["reason"], "MISSING")
        with self.assertRaises(HeimdallError):
            self.request()
        self.files[0].write_bytes(data)
        self.assertEqual(self.request()[1]["job"]["generation"], 2)
        self.assertEqual(self.api.svc.run_job(jid)["state"], JobState.COMPLETE)

    def test_identity_calibration_and_origin_checks(self):
        self.doc["data_origin"] = "REAL"
        self.write()
        with self.assertRaisesRegex(HeimdallError, "origin"):
            blind_replay.execute(self.engine, self.request(preview=True)[1]["request"])
        self.doc["data_origin"] = "SYNTHETIC"
        self.doc["calibration_products"] = [
            {"product_id": "epsf_D1_synthetic", "checksum": "a" * 64, "checksum_algorithm": "sha256"}
        ]
        self.write()
        self.assertEqual(self.request(preview=True)[1]["missing"][0]["id"], "epsf_D1_synthetic")
        self.doc["calibration_products"] = []
        self.doc["products"][0]["obs_id"] = self.doc["measurements"][0]["obs_id"] = "WRONGD1"
        self.write()
        with self.assertRaisesRegex(HeimdallError, "disagrees"):
            blind_replay.execute(self.engine, self.request(preview=True)[1]["request"])
        self.doc["measurements"][0]["detector"] = 3
        self.write()
        with self.assertRaises(HeimdallError):
            self.request(preview=True)

    def test_reject_overrides_injection_and_unknown_bands(self):
        for kwargs in (
            {"preview": 1},
            {"ra": 4.0},
            {"files": []},
            {"source_hash": 3},
            {"preview": True, "source_hash": "a"},
        ):
            with self.assertRaises(ApiError):
                self.request(**kwargs)
        for kwargs in ({"band_id": "RPT:D2:001"}, {"band_id": []}, {"run_validation": "true"}):
            with self.assertRaises(HeimdallError):
                self.request(**kwargs)
        self.doc["analyses"]["variability"]["signed_repeats"]["bands"][0]["rows"][0]["obs_id"] = "extra"
        self.write()
        with self.assertRaises(HeimdallError):
            self.request(preview=True, band_id=self.band)

    def test_manifest_lookup_and_corruption(self):
        p = self.request(preview=True)[1]["request"]
        saved, root = blind_replay.execute(self.engine, p)
        self.assertEqual(self.request(preview=True)[1]["prior"]["run_id"], saved["run_id"])
        row = self.engine.store.list()[0]
        self.assertEqual(row["replay"], p)
        saved["replay"]["comparison"]["n_nearby"] = 999
        saved["candidates"] = []
        (root / "investigation.json").write_text(json.dumps(saved))
        self.assertIsNone(self.request(preview=True)[1]["prior"])
        self.assertEqual(self.engine.store.list()[0]["n_candidates"], 0)
        (root / "manifest.json").write_text("bad")
        self.assertEqual(self.engine.store.list()[0]["run_id"], saved["run_id"])

    def test_no_online_check_while_offline_or_with_query_overrides(self):
        payload = self.request(preview=True)[1]["request"]
        with patch("socket.create_connection", side_effect=AssertionError("network")):
            with self.assertRaises(HeimdallError):
                blind_replay.execute(self.engine, payload, collect_solar=True)
            run, _ = blind_replay.execute(self.engine, payload)
            path = f"/api/v1/runs/{run['run_id']}/ephemerides"
            with self.assertRaises(ApiError):
                self.api.handle("POST", path, {}, {"url": "https://example.invalid"})
            with self.assertRaises(HeimdallError):
                self.api.handle("POST", path, {}, {})
            self.assertFalse(self.api.svc.jobs.list())

    def test_peak_map_checks_the_exact_image_and_supporting_experiments(self):
        first, _ = blind_replay.execute(self.engine, self.request(preview=True)[1]["request"], save=False)
        det = first["detections"][0]
        row = next(r for r in self.doc["measurements"] if r["obs_id"] == det["obs_id"])
        row["expected"] = prediction(det["ra"], det["dec"])
        self.write()
        payload = self.request(preview=True, run_validation=True)[1]["request"]
        result, folder = blind_replay.execute(self.engine, payload)
        path = f"/api/v1/runs/{result['run_id']}/peak-map"
        with patch("socket.create_connection", side_effect=AssertionError("network")):
            code, view = self.api.handle("GET", path, {}, None)
        self.assertEqual((code, view["schema"], view["request"]), (200, "heimdall.peak_map/1", payload))
        self.assertEqual(view.pop("map_hash"), canonical_hash(view))
        self.assertNotIn("forecast", view)
        with patch("socket.create_connection", side_effect=AssertionError("network")):
            _, extended = self.api.handle("GET", path, {"forecast": ["1"]}, None)
        self.assertEqual(extended.pop("map_hash"), canonical_hash(extended))
        preview = extended.pop("forecast")
        self.assertEqual(extended, view)
        self.assertEqual(preview["reason"], "DIFFERENT_METHOD")
        self.assertNotIn("rows", preview)
        for query in ({"forecast": ["0"]}, {"forecast": ["1", "1"]}, {"method": ["ground_truth"]}):
            with self.assertRaises(ApiError):
                self.api.handle("GET", path, query, None)
        self.assertEqual(view["support_hash"], result["replay"]["support_hash"])
        self.assertEqual(len(view["validation"]["runs"]), 2)
        self.assertNotIn("detections", view)
        current = next(r for r in view["comparison"]["rows"] if r["obs_id"] == det["obs_id"])
        self.assertEqual(current["sha256"], row["product_checksum"])
        self.assertEqual(len(current["controls"]), 24)
        point = current["accepted"][0]
        self.assertEqual(point["det_id"], det["det_id"])
        self.assertAlmostEqual(point["east_arcsec"], 0, places=6)
        self.assertAlmostEqual(point["north_arcsec"], 0, places=6)
        self.assertEqual(
            view["comparison"]["n_nearby"], self.engine.store.list()[0]["peak_counts"]["n_nearby"]
        )
        original = json.dumps(result)
        for change in ("validation", "rejected", "checksum", "origin", "support"):
            data = json.loads(original)
            if change == "validation":
                exp = next(r for r in data["validation"]["runs"] if r["procedure"] == "injection_recovery")
                exp["metrics"]["n_injected"] += 10
            elif change == "rejected":
                data["rejected_detections"].append({"det_id": "bogus"})
            elif change == "checksum":
                data["observations"][0]["product_checksum"] = "f" * 64
            elif change == "origin":
                data["data_origin"] = "REAL"
            else:
                del data["replay"]["support_hash"]
            (folder / "investigation.json").write_text(json.dumps(data))
            with self.subTest(change=change), self.assertRaises(HeimdallError):
                self.api.handle("GET", path, {}, None)

    def test_legacy_map_and_reproduction_preserve_the_original_method(self):
        request = self.request(preview=True)[1]["request"]
        legacy = request | {"method": blind_replay.LEGACY_METHOD}
        run, _ = blind_replay.execute(self.engine, legacy)
        path = f"/api/v1/runs/{run['run_id']}/peak-map"
        self.assertIsNone(self.api.handle("GET", path, {}, None)[1]["support_hash"])
        self.assertTrue(self.engine.reproduce(run["run_id"])["identical"])
        self.assertIsNone(self.request(preview=True)[1]["prior"])
        with self.assertRaises(HeimdallError):
            blind_replay.execute(self.engine, request | {"method": "unknown"})

    def test_contrast_uses_only_matching_pinned_local_pixels(self):
        payload = self.request(preview=True, band_id=self.band)[1]["request"]
        with patch("socket.create_connection", side_effect=AssertionError("network")):
            result, _ = blind_replay.execute(self.engine, payload)
            url = f"/api/v1/runs/{result['run_id']}/contrast"
            obs = result["replay"]["comparison"]["rows"][0]["obs_id"]
            query = {"obs_id": [obs]}
            code, data = self.api.handle("GET", url, query, None)
            self.assertEqual(code, 200)
            self.assertEqual(data["status"], "COMPLETED")
            self.assertEqual(data["data_origin"], "SYNTHETIC")
            self.assertEqual(data["results_hash"], result["results_hash"])
            self.assertEqual(data["obs_id"], obs)
            self.assertEqual(len(data["sites"]), 24)
            self.assertEqual(data.pop("response_hash"), canonical_hash(data))
            self.assertEqual(len(self.engine.store.list()), 1)
            for malformed in ({}, {"obs_id": [obs, obs]}, query | {"ra": ["1"]}):
                with self.assertRaises(ApiError):
                    self.api.handle("GET", url, malformed, None)
            with self.assertRaises(HeimdallError):
                self.api.handle("GET", url, {"obs_id": ["not-in-run"]}, None)
            path = self.files[next(i for i, p in enumerate(self.doc["products"]) if p["obs_id"] == obs)]
            path.write_bytes(b"changed")
            with self.assertRaises(HeimdallError):
                self.api.handle("GET", url, query, None)

    def test_context_hash_binds_geometry_and_bytes_but_allows_cache_reproduction(self):
        q = {
            "obs_id": "a",
            "status": "COMPLETED",
            "params": {"fov-ra-hwidth": "0.23"},
            "response_sha256": "a" * 64,
        }
        result = {"context": {"small_bodies": {"queries": [q]}}}
        expected = blind_replay._context_hash(result)
        q["from_cache"] = True
        self.assertEqual(blind_replay._context_hash(result), expected)
        q["params"]["fov-ra-hwidth"] = "0.2"
        self.assertNotEqual(blind_replay._context_hash(result), expected)
        q["params"]["fov-ra-hwidth"] = "0.23"
        q["response_sha256"] = "b" * 64
        self.assertNotEqual(blind_replay._context_hash(result), expected)


class PositionGateTests(unittest.TestCase):
    def setUp(self):
        self.ms = [
            {"obs_id": o, "mjd": i, "expected": prediction(359.9999, 0.0), "status": "MEASURED"}
            for i, o in enumerate("abcd")
        ]
        self.run = {
            "observations": [
                {"obs_id": o, "detection": {"status": "COMPLETED", "threshold_sigma": 5.0}} for o in "abcd"
            ],
            "epochs": [
                {"index": 0, "obs_ids": ["a", "b"]},
                {"index": 1, "obs_ids": ["c"]},
                {"index": 2, "obs_ids": ["d"]},
            ],
            "detections": [],
            "rejected_detections": [],
        }
        self.images = {}
        for o in "abcd":
            image = SimpleNamespace(
                meta=SimpleNamespace(pixel_scale_arcsec=6.0),
                origin=(300, 400),
                world_to_pixel=lambda a, b: (
                    (304.0, 404.0) if a > 359.99 and abs(b) < 0.001 else (301.0, 402.0)
                ),
                wavelength_at=lambda x, y: (2.0, 0.03, "WCS-WAVE"),
            )
            self.images[o] = (image, np.ones((7, 7), bool))

    def peak(self, obs, name="p", ra=0.0001, dec=0.0, rejected=False):
        self.run["rejected_detections" if rejected else "detections"].append(
            {
                "det_id": obs + name,
                "ra": ra,
                "dec": dec,
                "obs_id": obs,
                "snr_fit": 8.0,
                "rejection_reasons": ["MASKED"] if rejected else [],
            }
        )

    def evaluate(self):
        return compare_search(self.run, self.ms, self.images, 0.5)

    def test_wrap_multiple_rejected_mask_and_unequal_comparisons(self):
        self.peak("a")
        self.peak("a", "second", 0.0004)
        self.peak("b")
        self.peak("c", rejected=True)
        self.peak("d")
        self.images["d"][1][4, 4] = False
        self.images["b"][1][2, 1] = False
        off = next(sky_control_positions(359.9999, 0.0))
        self.peak("c", "north", off["ra_deg"], off["dec_deg"])
        res = self.evaluate()
        self.assertEqual(
            (res["n_searchable"], res["n_hit_epochs"], res["n_nearby"], res["n_epochs"]), (3, 1, 2, 2)
        )
        a, b, c, d = res["rows"]
        self.assertEqual(
            [a["state"], b["state"], c["state"], d["excluded"]],
            ["MULTIPLE", "NEARBY", "REJECTED_ONLY", "MASK_OR_EDGE"],
        )
        self.assertAlmostEqual(a["accepted"][0]["separation_arcsec"], 0.72, places=5)
        self.assertEqual(c["rejected"][0]["reasons"], ["MASKED"])
        controls = res["controls"]
        self.assertEqual((controls["n_repeated"], controls["n_equal_or_more"]), (24, 1))
        first = controls["offsets"][0]
        self.assertEqual(
            (first["n_shared"], first["n_target"], first["target_epochs"], first["offset_epochs"]),
            (2, 1, 1, 1),
        )

    def test_different_passband_excludes_control_and_same_epoch_does_not_repeat(self):
        for o in "cd":
            self.images[o][0].wavelength_at = lambda x, y: (2.0 if x == 304.0 else 2.02, 0.03, "WCS-WAVE")
        res = self.evaluate()
        self.assertEqual(res["n_searchable"], 4)
        self.assertEqual(res["rows"][2]["controls"][0]["excluded"], "PASSBAND")
        self.assertEqual(res["controls"]["n_repeated"], 0)
        self.assertTrue(
            all(row["n_epochs"] == 1 and row["n_shared"] == 2 for row in res["controls"]["offsets"])
        )

    def test_no_matching_when_saturated_no_data_or_invalid_covariance(self):
        self.ms[0]["expected"]["cov_arcsec2"] = [[0.1, 0], [0, -1]]
        self.ms[1]["expected"]["cov_arcsec2"] = [[4, 1], [1, 100]]
        self.ms[2]["saturation_risk"] = True
        del self.images["d"]
        r = self.evaluate()
        self.assertEqual(r["n_searchable"], 0)
        self.assertEqual(r["excluded"], {"POSITION_UNCERTAIN": 2, "SATURATED": 1, "NO_BLIND_SEARCH": 1})
        self.assertFalse(r["controls"]["offsets"])

    def test_pole_and_not_measured_or_projection_failed(self):
        self.ms[0]["expected"] = prediction(0, 89.9999)
        self.peak("a", ra=180.0, dec=89.9999)
        self.ms[1]["expected"] = None
        self.ms[2]["status"] = "NO_RECORD"
        self.images["d"][0].world_to_pixel = lambda a, b: (np.nan, 0.0)
        res = self.evaluate()
        self.assertEqual(res["n_nearby"], 1)
        self.assertAlmostEqual(res["rows"][0]["accepted"][0]["separation_arcsec"], 0.72, places=5)
        self.assertEqual(res["excluded"], {"NO_PREDICTION": 1, "UNMEASURED": 1, "PROJECTION": 1})
