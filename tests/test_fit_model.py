import json
import math
import statistics
import unittest
from copy import deepcopy

from heimdall.targets.exposure_review import LEGACY, METHOD, PREVIOUS, review
from heimdall.targets.fit_model import (
    _fields,
    _pair_slopes,
    _pooled_prediction,
    _score,
    _select,
)
from scripts.validate_fit_model import outer_test, summary


def scene(count=5, stars=14, slope=1.3):
    ms = []
    for i in range(count):

        def fit(snr, i=i):
            return {
                "snr": snr,
                "chi2_red": (snr / 40) ** slope * (i + 10) / 10,
                "wavelength_um": 1.3,
                "bandwidth_um": 0.04,
                "status": "MEASURED",
            }

        controls = [dict(fit(15 * 1.18**j), gaia_source_id=str(j + 100)) for j in range(stars)]
        ms.append(
            {
                "obs_id": f"image{i}",
                "detector": 2,
                "status": "MEASURED",
                "release": "a",
                "pipeline_version": "v1",
                "control_fluxes": controls,
                "forced": fit(45),
            }
        )
    return {"investigation_id": "mock", "measurements": ms, "data_origin": "SYNTHETIC"}


def frames(doc):
    return next(iter(_fields(doc["measurements"], "").values()))


class FitModelTests(unittest.TestCase):
    def test_matched_median_uses_all_eligible_references_with_a_versioned_fallback(self):
        doc = scene(count=1, stars=7, slope=0)
        obs = doc["measurements"][0]
        obs["forced"].update(snr=20.0, chi2_red=4.5)
        for r, snr, chi in zip(obs["control_fluxes"], [11, 15, 18, 20, 21, 27, 30], [4, 5, 1, 1, 1, 4, 5]):
            r.update(snr=snr, chi2_red=chi)
        a = review(doc, method=PREVIOUS)
        b = review(doc)
        self.assertEqual(b["method_version"], METHOD)
        prior = a["image_fit"]["ranked"][0]
        current = b["image_fit"]["ranked"][0]
        self.assertEqual(a["image_fit"]["learning"]["method"], "field_fit/1")
        self.assertNotIn("peer_check", prior)
        self.assertTrue(prior["flagged"])
        self.assertEqual(current["ratio"], prior["ratio"])
        self.assertEqual(current["prediction_method"], "POOLED_MEDIAN")
        self.assertEqual(len(current["prediction_peers"]), 7)
        self.assertFalse(current["flagged"])
        self.assertTrue(current["method_disagreement"])
        self.assertEqual(b["image_fit"]["learning"]["n_disagreements"], 1)
        self.assertEqual(b["image_fit"]["learning"]["n_pooled"], 1)
        self.assertAlmostEqual(current["review_ratio"], 4.5 / 4.0)
        self.assertEqual(current["peer_check"]["n_eligible"], 7)
        for step in current["peer_check"]["trials"]:
            rest = [c["chi2_red"] for c in obs["control_fluxes"] if c["gaia_source_id"] != step["star"]]
            self.assertAlmostEqual(step["ratio"], 4.5 / math.exp(statistics.median(map(math.log, rest))))
        self.assertTrue(current["peer_check"]["changes"])
        self.assertEqual(b["image_fit"]["learning"]["n_peer_sensitive"], 1)
        self.assertEqual(review(doc, method=PREVIOUS), a)

    def test_pool_needs_five_different_bracketing_stars_and_no_support_is_visible(self):
        d = scene(count=1, stars=6, slope=0)
        fields = frames(d)
        stars = fields["image0"]
        self.assertIsNone(_pooled_prediction(stars["100"], stars))
        self.assertIsNone(_pooled_prediction(stars["105"], stars))
        pooled = _pooled_prediction(stars["102"], stars)
        self.assertEqual(len(pooled[1]), 5)
        self.assertNotIn("102", pooled[1])
        self.assertIsNone(_pooled_prediction(stars["102"], {k: v for k, v in stars.items() if k != "101"}))
        d["measurements"][0]["forced"]["snr"] = 16.0
        row = review(d)["image_fit"]["ranked"][0]
        self.assertEqual(row["peer_check"]["n_without_support"], 1)
        self.assertEqual(row["peer_check"]["n_eligible"], 5)
        self.assertFalse(row["method_disagreement"])
        d["measurements"][0]["forced"]["snr"] = 14.0
        row = review(d)["image_fit"]["ranked"][0]
        self.assertFalse(row["bracketed"])
        self.assertNotIn("peer_check", row)
        self.assertFalse(row["flagged"])

    def test_known_trend_and_deliberately_poor_fit_without_changing_record(self):
        doc = scene()
        doc["measurements"][3]["forced"]["chi2_red"] *= 3
        before = deepcopy(doc)
        fit = review(doc)["image_fit"]
        self.assertEqual(doc, before)
        self.assertEqual(fit["learning"]["n_applied"], 5)
        self.assertAlmostEqual(fit["learning"]["models"][0]["slope"], 1.3)
        self.assertEqual([r["obs_id"] for r in fit["ranked"] if r["flagged"]], ["image3"])
        self.assertEqual(fit["ranked"][0]["prediction_method"], "ROBUST_TREND")
        self.assertAlmostEqual(fit["ranked"][0]["review_ratio"], 3)
        self.assertEqual(review(dict(doc, target={"name": "Unknown patch"}))["image_fit"], fit)
        json.dumps(fit, allow_nan=False)

    def test_held_star_does_not_affect_its_own_training_slope_or_prediction_support(self):
        doc = scene()

        def held():
            group = frames(doc)
            return next(fold for fold in _score(group, _pair_slopes(group)) if fold["star"] == "104")

        before = held()
        for m in doc["measurements"]:
            m["control_fluxes"][4]["chi2_red"] *= 100
        after = held()
        self.assertEqual(after["training_slope"], before["training_slope"])
        self.assertEqual(after["n"], before["n"])
        self.assertAlmostEqual(after["errors"][0], math.log(100))
        self.assertEqual(_select(frames(scene(stars=6)))["status"], "INSUFFICIENT_SUPPORT")

    def test_trend_with_no_gain_or_outside_training_range_is_never_applied(self):
        flat = review(scene(slope=0))["image_fit"]
        self.assertEqual(flat["learning"]["models"][0]["status"], "KEEP_BASELINE")
        self.assertEqual(flat["learning"]["n_applied"], 0)
        d = scene()
        for m in d["measurements"]:
            m["forced"]["snr"] = 160
        fit = review(d)["image_fit"]
        self.assertEqual(fit["learning"]["models"][0]["status"], "USE_TREND")
        self.assertEqual(fit["learning"]["n_applied"], 0)
        self.assertTrue(all("model_limit" in r for r in fit["ranked"]))
        for m in d["measurements"]:
            m["forced"]["chi2_red"] = 40.0
        rows = review(d)["image_fit"]["ranked"]
        self.assertTrue(all(r["baseline_flagged"] and not r["flagged"] and not r["bracketed"] for r in rows))
        self.assertTrue(all(r["flagged"] for r in review(d, method=LEGACY)["image_fit"]["ranked"]))

    def test_duplicate_images_id_aliases_quality_mismatched_bands_and_leakage(self):
        d = scene()
        d["reference"] = {"catalogue": "Gaia DR3", "source_id": "Gaia DR3 104"}
        for m in d["measurements"]:
            cs = m["control_fluxes"]
            cs.extend([dict(cs[0], gaia_source_id="Gaia DR3 100"), dict(cs[0], gaia_source_id=100.2)])
            cs[1]["footprint_warning_flags"] = ["NONLINEAR"]
            cs[2]["status"] = "UNUSABLE"
            cs[3]["wavelength_um"] = 1.5
        d["measurements"].append(deepcopy(d["measurements"][0]))
        d["measurements"][1]["forced"]["peak_flags"] = ["HALO"]
        d["measurements"][2]["control_fluxes"][4]["gaia_source_id"] = 104
        r = review(d)["image_fit"]
        self.assertEqual(len(r["skipped"]), 3)
        self.assertEqual(r["learning"]["models"][0]["n_stars"], 10)
        self.assertFalse(
            {"100", "101", "102", "103", "104"}
            & {fold["star"] for fold in r["learning"]["models"][0]["folds"]}
        )
        self.assertFalse(any(row["obs_id"] == "image0" for row in r["learning"]["field_checks"]))

    def test_no_pooling_across_release_pipeline_detector_or_missing_lineage(self):
        d = scene()
        ms = d["measurements"]
        ms[0]["release"] = "b"
        ms[1]["pipeline_version"] = "v2"
        ms[2]["detector"] = 5
        del ms[3]["release"]
        model = review(d)["image_fit"]["learning"]
        self.assertEqual([x["n_images"] for x in model["models"]], [1] * 4)
        self.assertEqual(model["field_checks"], [])
        self.assertEqual(model["n_applied"], 0)

    def test_shared_shift_identified_even_if_the_target_is_saturated(self):
        d = scene()
        for m in d["measurements"]:
            m["saturation_risk"] = True
        for c in d["measurements"][2]["control_fluxes"]:
            c["chi2_red"] *= 4
        fit = review(d)["image_fit"]
        self.assertEqual(fit["ranked"], [])
        checks = fit["learning"]["field_checks"]
        self.assertEqual([c["obs_id"] for c in checks if c["flagged"]], ["image2"])
        self.assertEqual(checks[0]["matched"], 14)
        self.assertEqual(checks[0]["higher"], 14)
        self.assertNotIn("image2", checks[0]["stars"][0]["references"])
        self.assertEqual(checks[0]["reference_image"]["obs_id"], "image0")
        for c in d["measurements"][0]["control_fluxes"]:
            c["wavelength_um"] = 1.4
        ref = review(d)["image_fit"]["learning"]["field_checks"][0]["reference_image"]
        self.assertEqual(ref, {"obs_id": "image1", "shared": 14, "matched_band": 14})
        self.assertNotIn("learning", review(d, method=LEGACY)["image_fit"])

    def test_independent_outer_folds_report_no_peers_and_fallback(self):
        d = scene()
        for m in d["measurements"]:
            m["control_fluxes"][0]["wavelength_um"] = 3.0
        out = summary(outer_test(_fields(d["measurements"], "")))
        self.assertEqual(out["decisions"]["NO_PEERS"], 5)
        self.assertGreater(out["decisions"]["NEAREST_THREE"], 0)
        self.assertGreater(out["decisions"]["USE_TREND"], 0)
        self.assertLess(out["mean_star_error"]["selected"], out["mean_star_error"]["nearest"])

    def test_independent_directions_get_equal_weight_in_model_comparison(self):
        from scripts.validate_fit_model import field_summary

        empty = {"stars_scored": 0}
        self.assertEqual(field_summary({"empty": empty}), {"scored_fields": 0})
        fields = {
            "empty": empty,
            "rich": {"stars_scored": 100, "mean_star_error": {"selected": 1.0, "candidate": 0.5}},
            "sparse": {"stars_scored": 3, "mean_star_error": {"selected": 0.25, "candidate": 0.75}},
        }
        stats = field_summary(fields)
        self.assertEqual(stats["scored_fields"], 2)
        self.assertEqual(stats["candidate_minus_selected"], 0.0)
        self.assertEqual(stats["better_fields"], 1)
        self.assertEqual(stats["worse_fields"], 1)
        self.assertEqual(stats["paired_field_interval_95"], [-0.5, 0.5])
        self.assertEqual(stats, field_summary(fields))
