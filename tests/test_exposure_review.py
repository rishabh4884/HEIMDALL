import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from heimdall.dataservice.db import ServiceDB
from heimdall.targets.exposure_review import review, save_review


def exposure(obs, mjd):
    f = {"status": "MEASURED", "snr": 80, "chi2_red": 8, "wavelength_um": 1.3, "bandwidth_um": .04}
    controls = [dict(f, gaia_source_id=str(10+i), snr=snr, chi2_red=i+1) for i, snr in enumerate([79, 81, 82, 100])]
    return {"obs_id": obs, "mjd": mjd, "status": "MEASURED", "detector": 2, "forced": f, "control_fluxes": controls}


def snapshot():
    ms = [exposure("a", 51000), exposure("b", 51002), exposure("c", 51008)]
    return {"investigation_id": "tinv:NASA-02:1234abcd", "data_origin": "SYNTHETIC", "target": {"name": "Test star"},
            "measurements": ms, "analyses": {"motion": {"track": [{"obs_id": m["obs_id"], "mjd": m["mjd"]} for m in reversed(ms)]}}}


class ExposureReviewTests(unittest.TestCase):
    def test_prediction_uses_independent_stars_in_the_same_band_and_exposure(self):
        doc = snapshot()
        row = doc["measurements"][0]
        row["control_fluxes"].append(dict(row["forced"], gaia_source_id="999", wavelength_um=1.8, chi2_red=30))
        fit = review(doc, "image_fit")["image_fit"]["ranked"][0]
        self.assertEqual(fit["ratio"], 4)
        self.assertTrue(fit["flagged"])
        self.assertEqual({c["gaia_source_id"] for c in fit["controls"]}, {"10", "11", "12"})
        self.assertEqual(fit["n_matched"], 4)

    def test_abstains_on_duplicates_target_leakage_and_detector_flags(self):
        doc = snapshot()
        doc["reference"] = {"catalogue": "Gaia DR3", "source_id": "Gaia DR3 11"}
        m = doc["measurements"][0]
        m["control_fluxes"].append(m["control_fluxes"][0])
        doc["measurements"][1]["saturation_risk"] = True
        doc["measurements"][2]["forced"]["chi2_red"] = None
        result = review(doc)["image_fit"]
        self.assertEqual(result["ranked"], [])
        self.assertEqual(len(result["skipped"]), 3)
        self.assertIn("three matched", result["skipped"][0]["reason"])

    def test_largest_observed_gap_links_actual_fit_endpoints(self):
        doc = snapshot()
        result = review(doc, "motion_sampling")
        self.assertNotIn("image_fit", result)
        gap = result["motion_sampling"]
        self.assertEqual((gap["from_obs"], gap["to_obs"], gap["gap_days"]), ("b", "c", 6))
        self.assertEqual(gap["baseline_days"], 8)

    def test_excluded_photometry_is_never_ranked_even_with_matching_stars(self):
        doc = snapshot()
        doc["analyses"]["variability"] = {"light_curve": [{"obs_id": "a", "usable": False}]}
        fit = review(doc)["image_fit"]
        self.assertEqual([row["obs_id"] for row in fit["ranked"]], ["b", "c"])
        self.assertIn("excludes", fit["skipped"][0]["reason"])

    def test_repeated_requests_persist_one_immutable_report(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "service.sqlite3"
            db = ServiceDB(path)
            try:
                doc = snapshot()
                with ThreadPoolExecutor(4) as pool:
                    results = list(pool.map(lambda _: save_review(db, doc, "full"), range(4)))
                self.assertEqual(sum(created for _, created in results), 1)
                self.assertTrue(all(r == results[0][0] for r, _ in results))
                self.assertTrue(save_review(db, doc, "image_fit")[1])
            finally:
                db.close()
            db = ServiceDB(path)
            try:
                data = db.one("SELECT result FROM exposure_reviews WHERE review_id=?", (results[0][0]["review_id"],))
                self.assertEqual(json.loads(data["result"]), results[0][0])
            finally:
                db.close()
