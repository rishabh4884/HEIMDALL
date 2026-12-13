import json
import math
import unittest
from copy import deepcopy

from heimdall.targets.exposure_review import LEGACY, review
from heimdall.targets.fit_model import _fields, _pair_slopes, _score, _select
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
