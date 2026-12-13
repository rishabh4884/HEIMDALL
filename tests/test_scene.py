"""Numerical, image, interpretation and provenance checks for local scene review."""

import json
import unittest
from dataclasses import replace

import numpy as np

from heimdall.context.gaia import Star
from heimdall.engine.config import EngineConfig
from heimdall.engine.detection import forced_photometry, prepare
from heimdall.engine.psf import GaussianPsfModel
from heimdall.engine.scene import (
    UnresolvedScene,
    _blur,
    move_neighbour,
    pixel_omissions,
    scene_check,
    solve_scene,
)
from heimdall.targets.astrometry import ReferenceAstrometry
from heimdall.targets.evidence_paths import evidence_paths
from heimdall.targets.flux_checks import hold_reasons, supported_limits
from heimdall.targets.investigate import _detectability
from heimdall.targets.measure import SATURATION_FLAGS, contamination
from heimdall.targets.variability import analyse_variability
from tests.helpers import generated
from tests.test_ingest_detection import ingest


class SolverTests(unittest.TestCase):
    def setUp(self):
        self.psf = GaussianPsfModel(0.78, "synthetic")
        self.a = self.psf.render(4.9, 5.2, 0, 0, 11, 11)
        self.b = self.psf.render(7.0, 4.4, 0, 0, 11, 11)
        y, x = np.indices((11, 11))
        self.plane = 7.0 + 0.6 * (x - 5) - 1.1 * (y - 5)
        self.w = 1.0 / (1.0 + 0.04 * x)
        self.w[4, 4] = 0.0
        self.data = -8.0 * self.a + 214.0 * self.b + self.plane
        self.data[4, 4] = 1e9

    def test_signed_solution_with_tilt_mask_and_bright_neighbour(self):
        result = solve_scene(self.data, self.w, [self.a, self.b])
        np.testing.assert_allclose(result["values"], [-8.0, 214.0, 7.0, 0.6, -1.1], atol=1e-9)
        self.assertLess(result["chi2_red"], 1e-20)
        self.assertEqual(result["dof"], 115)
        self.assertFalse(result["valid"][4, 4])
        self.assertLess(abs(result["target_correlations"][1]), 1.0)

    def test_all_joint_pixel_omissions_match_explicit_refits(self):
        rng = np.random.default_rng(336911)
        data = self.data + rng.normal(size=self.data.shape)
        data[2, 3] = np.nan
        result = solve_scene(data, self.w, [self.a, self.b])
        factor = 6.32
        omit = pixel_omissions(result, factor)
        self.assertEqual(omit["n"], 119)
        json.dumps(omit, allow_nan=False)
        snr, loss = {}, {}
        for index, valid in enumerate(result["valid"].ravel()):
            if not valid:
                self.assertIsNone(omit["flux_ujy"][index])
                self.assertIsNone(omit["sigma_ujy"][index])
                continue
            weights = self.w.copy()
            weights.ravel()[index] = 0
            direct = solve_scene(data, weights, [self.a, self.b])
            self.assertAlmostEqual(omit["flux_ujy"][index], direct["values"][0] * factor, places=8)
            self.assertAlmostEqual(omit["sigma_ujy"][index], direct["sigma"][0] * factor, places=8)
            snr[index] = direct["values"][0] / direct["sigma"][0]
            loss[index] = 1 - (result["sigma"][0] / direct["sigma"][0]) ** 2
        self.assertAlmostEqual(omit["max_information_loss"], max(loss.values()))
        self.assertEqual(omit["max_loss_index"], max(loss, key=loss.get))
        self.assertAlmostEqual(omit["min_snr"], min(snr.values()))
        self.assertEqual(omit["min_snr_index"], min(snr, key=snr.get))
        self.assertAlmostEqual(omit["max_snr"], max(snr.values()))
        self.assertEqual(omit["max_snr_index"], max(snr, key=snr.get))

    def test_pixel_omission_matches_direct_fit_and_refitted_covariance(self):
        self.data[5, 5] += 8.0
        result = solve_scene(self.data, self.w, [self.a, self.b])
        self.assertEqual(result["worst_pixel"], 60)
        self.w[5, 5] = 0
        direct = solve_scene(self.data, self.w, [self.a, self.b])
        self.assertAlmostEqual(direct["values"][0], result["omitted_flux"])
        self.assertAlmostEqual(direct["sigma"][0], result["omitted_sigma"])
        self.assertGreater(result["omitted_sigma"], result["sigma"][0])

    def test_projected_shape_term_matches_explicit_joint_solve(self):
        change = _blur(self.a) - self.a
        data = self.data + change * 125.0
        result = solve_scene(data, self.w, [self.a, self.b])
        direct = solve_scene(data, self.w, [self.a, self.b, change], check_shape=False)
        self.assertAlmostEqual(result["shape"]["flux"], -8.0)
        self.assertAlmostEqual(result["shape"]["flux"], direct["values"][0])
        self.assertAlmostEqual(result["shape"]["sigma"], direct["sigma"][0])
        self.assertAlmostEqual(result["shape"]["pull"], direct["values"][2] / direct["sigma"][2])

    def test_degenerate_and_sparsely_sampled_images_abstain(self):
        with self.assertRaises(UnresolvedScene):
            solve_scene(self.data, self.w, [self.a, self.a])
        with self.assertRaises(UnresolvedScene):
            solve_scene(self.data, np.eye(11), [self.a])
        with self.assertRaises(UnresolvedScene):
            solve_scene(self.data, self.w, [self.a, np.zeros_like(self.b)])

    def test_offset_profile_recovers_signed_target_and_abstains_out_of_bounds(self):
        def render(i, dx, dy):
            return self.psf.render(7.0 + dx, 4.4 + dy, 0, 0, 11, 11)

        def check(x):
            data = self.data - 214 * self.b + 214 * render(1, x, 0.13)
            fixed = solve_scene(data, self.w, [self.a, self.b])
            return move_neighbour(data, self.w, [self.a, self.b], render, fixed)

        fit = check(-0.32)
        self.assertEqual(fit["status"], "FITTED")
        self.assertAlmostEqual(fit["dx"], -0.32, places=5)
        self.assertAlmostEqual(fit["dy"], 0.13, places=5)
        self.assertAlmostEqual(fit["flux"], -8.0, places=4)
        self.assertGreater(fit["sigma_x"], 0.0)
        self.assertEqual(fit["dof"], 113)
        self.assertEqual(check(0.93)["status"], "UNRESOLVED")


class ImageTests(unittest.TestCase):
    def test_real_ingestion_path_uses_native_coordinates_and_masked_values(self):
        cfg = EngineConfig()
        img = ingest(generated().files[0]).image
        an = prepare(img, cfg)
        pos = img.pixel_to_world(47.3, 47.7)
        forced = forced_photometry(an, *map(float, pos), cfg)
        self.assertEqual(forced.status, "MEASURED")
        # Mask one pixel just inside the fitted corner.
        w = an.weight.copy()
        w[43, 42] = 0.0
        out = scene_check(replace(an, weight=w), forced, [], cfg, saturation_flags=SATURATION_FLAGS)
        json.dumps(out, allow_nan=False)
        self.assertEqual(len(out["perturbations"]), 5)
        self.assertEqual(len(out["off_position"]["positions"]), 24)
        self.assertEqual(len(out["sky_controls"]["positions"]), 24)
        self.assertTrue(any(p.get("sigma_ujy", 0) > 0 for p in out["sky_controls"]["positions"]))
        self.assertEqual(out["off_position"]["step_px"], cfg.detection.psf_stamp_px)
        self.assertFalse(any(not (x["ix"] or x["iy"]) for x in out["off_position"]["positions"]))
        self.assertEqual(out["stamp"]["left"], 42)
        self.assertEqual(out["stamp"]["bottom"], 43)
        self.assertIsNone(out["stamp"]["residual_sigma"][0])
        self.assertEqual(len(out["stamp"]["fitted_mjy_sr"]), 121)
        self.assertEqual(scene_check(an, forced, [], cfg, saturated=True)["status"], "EXCLUDED")
        self.assertEqual(scene_check(an, forced, [{}] * 9, cfg)["status"], "CROWDED")
        duplicate = {
            "ra_deg": float(pos[0]),
            "dec_deg": float(pos[1]),
            "gaia_source_id": "1",
            "separation_arcsec": 0.0,
        }
        self.assertEqual(scene_check(an, forced, [duplicate], cfg)["status"], "UNRESOLVED")

    def test_contamination_excludes_only_the_exact_gaia_identity(self):
        ref = ReferenceAstrometry(
            target_id="test",
            catalogue="Gaia DR3",
            status="RESOLVED",
            source_id="Gaia DR3 12345",
            ra_deg=10.0,
            dec_deg=25.0,
            epoch_jyear=2016.0,
        )
        stars = [
            Star(sid, 10.001, 25.0, 1.0, 1.0, 0.0, 0.0, 1.0, 1.0, None, None, None, 2016.0)
            for sid in ("123", "12345")
        ]
        found = contamination(stars, ref, 61000.0, 30.0, None)
        self.assertEqual([c["gaia_source_id"] for c in found], ["123"])
        self.assertAlmostEqual(found[0]["ra_deg"], 10.001)
        self.assertNotIn("optical_flux_ratio_to_target", found[0])


def exposure(obs, snr):
    f = {
        "status": "MEASURED",
        "flux_ujy": snr * 10.0,
        "flux_sigma_ujy": 10.0,
        "wavelength_um": 1.23,
        "bandwidth_um": 0.05,
    }
    return {
        "obs_id": obs,
        "mjd": 60000.0 + int(obs) * 12.0,
        "detector": 1,
        "release": "dr",
        "pipeline_version": "a",
        "status": "MEASURED",
        "forced": f,
        "wavelength_um": 1.23,
    }


class QualityTests(unittest.TestCase):
    def test_extreme_negative_preserved_without_a_limit_even_for_an_older_record(self):
        ms = [exposure("1", -14.0), exposure("2", -0.1), exposure("3", 2.0)]
        v = analyse_variability(ms, EngineConfig())
        self.assertEqual(v["n_upper_limits"], 2)
        self.assertEqual(v["image_checks"]["n_limits_withheld"], 1)
        self.assertEqual(v["light_curve"][0]["flux_ujy"], -140.0)
        self.assertEqual(v["light_curve"][0]["reasons"], ["EXTREME_NEGATIVE_FLUX"])
        v["upper_limits"].append({"obs_id": "1", "upper_limit_3sigma_ujy": 30.0})
        doc = {"measurements": ms, "analyses": {"variability": v}}
        self.assertEqual([x["obs_id"] for x in supported_limits(doc)], ["2", "3"])
        path = next(p for p in evidence_paths(doc) if p["problem"] == "flux_quality")
        self.assertEqual(path["ref"], "1")
        self.assertEqual(_detectability(ms, None)["n_forced_measurements"], 2)

    def test_unstable_cases_are_reviewable_and_excluded_from_brightness_tests(self):
        ms = [exposure(str(i), x) for i, x in enumerate([4.0, 1.0, 3.7, 3.0, 2.0])]
        ms[0]["local_scene"] = {
            "flags": ["MODEL_SENSITIVE"],
            "flux_ujy": -15.0,
            "snr": -1.2,
            "change_in_error_units": 5.0,
        }
        ms[1]["local_scene"] = {"flags": ["FIELD_OFFSET", "FIELD_SCATTER"]}
        ms[2]["local_scene"] = {"status": "UNRESOLVED", "n_neighbours": 1}
        ms[3]["local_scene"] = {"snr": 1.0, "n_neighbours": 1, "change_in_error_units": 1.1}
        ms[4]["forced"]["chi2_red"] = 17.0
        v = analyse_variability(ms, EngineConfig())
        self.assertEqual(v["n_points_usable"], 0)
        self.assertEqual(v["n_upper_limits"], 0)
        self.assertEqual(v["image_checks"]["n_withheld"], 5)
        self.assertEqual(v["image_checks"]["n_limits_withheld"], 2)
        self.assertFalse(v["series"])
        self.assertEqual(_detectability(ms, None)["state"], "NOT_ASSESSABLE")

    def test_formal_bright_source_deviation_alone_does_not_erase_the_reading(self):
        m = exposure("1", 200.0)
        m["local_scene"] = {"flags": ["MODEL_SENSITIVE", "EXCESS_RESIDUALS"], "flux_ujy": 1930.0}
        self.assertFalse(hold_reasons(m, 200.0))
        m["local_scene"]["flags"].append("PIXEL_SENSITIVE")
        m["local_scene"]["most_influential_pixel"] = {"flux_without_ujy": 50.0, "sigma_without_ujy": 40.0}
        self.assertIn("UNSTABLE_WITHOUT_ONE_PIXEL", hold_reasons(m, 200.0))
