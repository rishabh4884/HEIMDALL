"""Registration, passband, masked interpolation and PSF display checks."""

import base64
import json
import unittest
from types import SimpleNamespace

import numpy as np

from heimdall.engine import image_pair as ip
from heimdall.engine.pair_frames import frame_plan, residual_check
from heimdall.engine.skygeom import inverse_gnomonic, offsets_arcsec
from heimdall.server import ApiError
from heimdall.web_pair import _check, aligned_pair


def decode(data, key, dtype="<f4"):
    return np.frombuffer(base64.b64decode(data[key]), dtype=dtype)


def marker(offset, shift, n=5):
    ra, dec = inverse_gnomonic(offset / 3600, 0.0, 359.999, 80.0)
    return {
        "expected": {"ra_deg": float(ra), "dec_deg": float(dec)},
        "registration": {
            "status": "ESTIMATED",
            "shift_arcsec": shift,
            "cov_arcsec2": [[0.02, 0.001], [0.001, 0.015]],
            "n_used": n,
        },
    }


class ProjectedNoiseTests(unittest.TestCase):
    def test_edges_and_zero_weight_nan_do_not_poison_real_pixels(self):
        mapping = ip.projection(
            (2, 2), [0.0, 1.0, 1.0, np.nan, -1.0e-10, -0.2], [0.0, 1.0, 0.0, 0.0, 0.0, 1.0]
        )
        native = np.array([[2.0, np.nan], [5.0, 7.0]])
        np.testing.assert_allclose(mapping.values(native), [2.0, 7.0, np.nan, np.nan, 2.0, np.nan])
        np.testing.assert_array_equal(mapping.covered, [1, 1, 1, 0, 1, 0])
        m = ip.projection((2, 2), np.array([0.5, 2.0]), [0.5, 2.0])
        self.assertTrue(np.isnan(m.values(native)).all())
        np.testing.assert_allclose(m.values(np.full((2, 2), 16.0), variance=True), [4.0, np.nan])

    def test_squared_native_weights_preserve_shared_noise(self):
        # Three sky samples use the same two native data with weights
        # (1,0), (1/2,1/2), (0,1). The central result is .6A + .4B.
        mapping = ip.projection((1, 2), [[0.0, 0.5, 1.0]], [[0.0, 0.0, 0.0]])
        sample = SimpleNamespace(
            mapping=mapping, brightness=mapping.values([2.0, 4.0]), native_var=np.array([1.0, 9.0])
        )
        kernel = ip.Kernel(np.array([[0, -1], [0, 0], [0, 1]]), np.array([0.1, 0.6, 0.3]), {})
        v, var, support = ip.convolve(sample, kernel, np.ones((1, 3), bool), 1.0)
        self.assertAlmostEqual(v[0, 1], 0.6 * 1 + 0.4 * 3)
        self.assertAlmostEqual(var[0, 1], 0.6**2 + 9 * 0.4**2)
        self.assertTrue(np.isnan(v[0, 0]) and np.isnan(v[0, 2]))
        np.testing.assert_allclose(support[0], [0.7, 1, 0.9])
        bad = np.ones((1, 3), bool)
        bad[0, 2] = False
        self.assertTrue(np.isnan(ip.convolve(sample, kernel, bad, 0.0)[0]).all())

    def test_reweight_tiny_masked_wing_without_losing_covariance(self):
        m = ip.projection((1, 2), [[0.0, 0.2, 1.0]], [[0.0, 0.0, 0.0]])
        sample = SimpleNamespace(mapping=m, brightness=m.values([2.0, 4.0]), native_var=np.array([1.0, 9.0]))
        kernel = ip.Kernel(np.array([[0, -1], [0, 0], [0, 1]]), np.array([0.002, 0.499, 0.499]), {})
        val, var, frac = ip.convolve(sample, kernel, np.array([[True, True, False]]), 0.0)
        self.assertAlmostEqual(frac[0, 1], 0.998)
        self.assertAlmostEqual(val[0, 1], 2.2)
        self.assertAlmostEqual(var[0, 1], 0.9**2 + 0.1**2 * 9)

    def test_local_wavelengths_and_reasons(self):
        first = SimpleNamespace(
            usable=np.array([True, True, True, False, True]),
            wavelength=np.array([1.0, 1.0, 1.0, 1.0, 1.0]),
            bandwidth=np.full(5, 0.04),
        )
        second = SimpleNamespace(
            usable=np.array([True, True, True, False, True]),
            wavelength=np.array([1.009, 1.011, np.nan, 1.3, 1.0001]),
            bandwidth=np.array([0.02, 0.02, 0.01, 0.01, 0.0]),
        )
        np.testing.assert_array_equal(ip.difference_mask(first, second, 0.5), [0, 8, 4, 11, 4])

    def test_wavelength_source_uses_full_detector_offsets_and_masks_bad_widths(self):
        mapping = ip.projection((2, 2), [0.0, 0.5, 1.0, 2.0], [0.0, 0.5, 1.0, 1.0])
        fake = SimpleNamespace(
            image=np.zeros((2, 2)),
            origin=(1, 1),
            meta=SimpleNamespace(parent_offset=(2.0, 1.0)),
            cwave=np.arange(20.0).reshape(4, 5),
            cband=np.ones((4, 5)),
        )
        fake.cband[3, 4] = 0
        wave, bw = ip._passbands(fake, mapping)
        np.testing.assert_allclose(wave, [13.0, 16.0, 19.0, np.nan])
        np.testing.assert_allclose(bw, [1.0, np.nan, np.nan, np.nan])

    def test_controls_use_predicted_location_never_measured_target_or_name(self):
        a, b = marker(0, [1.0, 0.0]), marker(9, [0.0, -1.0])
        b["centroid"] = {"fit_status": "CONVERGED", "ra_deg": 0.01, "dec_deg": 80.0}
        p = frame_plan([(a, 6.0), (b, 6.0)], 359.999, 80.0, "registered_track")
        self.assertEqual(p["available"], ["sky", "registered", "track", "registered_track"])
        self.assertAlmostEqual(p["predicted_displacement_arcsec"], 9.0)
        self.assertAlmostEqual(p["frames"][0]["sample_offset_arcsec"][0], 1.0)
        self.assertAlmostEqual(p["frames"][1]["sample_offset_arcsec"][1], -1.0, places=5)
        for f in p["frames"]:
            ra, dec = ip.tangent_grid(359.999, 80.0, 240.0, 97, f["sample_offset_arcsec"])
            np.testing.assert_allclose([ra[48, 48], dec[48, 48]], f["sample_centre_deg"], atol=1.0e-10)
            np.testing.assert_allclose(
                offsets_arcsec(ra[48, 48], dec[48, 48], 359.999, 80.0), f["sample_offset_arcsec"], atol=1.0e-8
            )
        self.assertLess(p["frames"][1]["sample_centre_deg"][0], 0.1)

    def test_no_registration_from_two_stars_impossible_covariance_or_stale_data(self):
        good = marker(0, [0.5, 0.5])
        invalid = marker(0, [0.2, 0.2])
        invalid["registration"]["cov_arcsec2"] = [[0.01, 2.0], [2.0, 0.01]]
        for other in [invalid, marker(0, [0.0, 0.0], 2), marker(0, [9.0, 0.0]), None]:
            plan = frame_plan([(good, 6.0), (other, 6.0)], 359.999, 80.0, "registered")
            self.assertEqual(plan["available"], ["sky"])
            self.assertEqual(plan["mode"], "sky")
            self.assertTrue(plan["fallback"])
        with self.assertRaises(ValueError):
            frame_plan([(good, 6.0), (good, 6.0)], 359.999, 80.0, "other")

    def test_field_warning_uses_off_centre_pixels_and_minimum_sample(self):
        data = np.zeros((51, 51))
        data[25, 25] = 300.0
        sigma = np.ones_like(data)
        valid = np.ones_like(data, dtype=bool)
        self.assertFalse(residual_check(data, sigma, valid, 3, 6)["review"])
        data[::3, :] = 5.0
        self.assertTrue(residual_check(data, sigma, valid, 3, 6)["review"])
        valid[:50] = False
        self.assertIsNone(residual_check(data, sigma, valid, 3, 6)["review"])

    def test_metadata_rejects_false_pairs_without_rounding_passband(self):
        a = {
            "obs_id": "one",
            "mjd": 61000.0,
            "synthetic": False,
            "release": "r",
            "pipeline_version": "v",
            "detector": 2,
            "contains_centre": True,
            "wavelength_um": 1.0,
            "bandwidth_um": 0.03,
            "wavelength_source": "table",
        }
        b = a | {"obs_id": "two", "mjd": 61100.0, "wavelength_um": 1.014999}
        reasons = []
        _check(a, b, 0.5, reasons)
        self.assertFalse(reasons)
        for key, value in [
            ("wavelength_um", 1.015001),
            ("bandwidth_um", None),
            ("release", "q"),
            ("pipeline_version", "z"),
            ("obs_id", "one"),
            ("mjd", 61000.0),
            ("mjd", None),
            ("synthetic", True),
            ("contains_centre", False),
        ]:
            reasons = []
            _check(a, b | {key: value}, 0.5, reasons)
            self.assertTrue(reasons, key)


class PairEndToEndTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from tests.test_web_pair import PairTests

        PairTests.setUpClass()
        cls.testbed = PairTests()
        cls.addClassCleanup(PairTests.tearDownClass)
        cls.a, cls.b = [s for s, (det, _) in cls.testbed.files.items() if det == 1]

    def test_actual_projected_samples_and_reversed_order(self):
        first = self.testbed.pair(self.a, self.b, npix=65)
        second = self.testbed.pair(self.b, self.a, npix=65)
        json.dumps(first, allow_nan=False)
        for key in ["difference", "psf_difference"]:
            a, b = first[key], second[key]
            self.assertIsNotNone(a, first["psf_unavailable"])
            self.assertEqual(a["psf_matched"], key == "psf_difference")
            self.assertEqual(a["interpretation"], "DISPLAY_ONLY_NOT_EVIDENCE")
            np.testing.assert_allclose(decode(a, "delta_f32le"), -decode(b, "delta_f32le"))
            np.testing.assert_allclose(decode(a, "sigma_f32le"), decode(b, "sigma_f32le"))
            good = decode(a, "mask_u8", "u1") == 0
            np.testing.assert_array_equal(good, decode(a, "pixels", "u1") != 0)
            self.assertTrue(good.any())
            self.assertTrue(np.isnan(decode(a, "delta_f32le")[~good]).all())
        for img in first["images"]:
            self.assertTrue(np.isfinite(decode(img, "wavelength_um_f32le")).any())
            self.assertEqual(len(decode(img, "brightness_f32le")), 65**2)

    def test_series_needs_exact_observations_and_checksums(self):
        api = self.testbed.api
        pair = self.testbed.pair(self.a, self.b)
        rows = pair["images"]
        doc = {
            "products": rows,
            "analyses": {
                "variability": {
                    "series": [
                        {
                            "series_id": "t1",
                            "points": rows,
                            "comparability": {
                                "status": "NOT_COMPARABLE",
                                "change_significance_allowed": False,
                                "dimensions": [{"dimension": "sampling", "status": "NOT_COMPARABLE"}],
                            },
                        }
                    ]
                }
            },
        }

        def run():
            return aligned_pair(
                api.svc, api.engine.settings.cache_dir, self.a, self.b, 30.0, -10.0, 180.0, 65, doc
            )

        same = run()
        self.assertIsNotNone(same["difference"])
        self.assertFalse(same["comparability"]["series"]["change_significance_allowed"])
        doc["analyses"]["variability"]["series"][0]["comparability"]["dimensions"][0]["dimension"] = (
            "passband"
        )
        self.assertIsNone(run()["difference"])
        rows[0]["sha256"] = "0" * 64
        other = run()
        self.assertIsNone(other["comparability"]["series"])
        self.assertIsNone(other["difference"])
        self.assertIsNone(other["psf_difference"])
        self.assertIn("exact product", other["comparability"]["reasons"][0])

    def test_unknown_frame_refused_and_unsupported_request_returns_explicit_fallback(self):
        with self.assertRaises(ApiError):
            self.testbed.pair(self.a, self.b, frame="any")
        data = self.testbed.pair(self.a, self.b, frame="track", size_arcsec=40, npix=96)
        self.assertEqual(data["alignment"]["mode"], "sky")
        self.assertTrue(data["alignment"]["fallback"])
        self.assertIsNone(data["psf_difference"])
        self.assertTrue(data["psf_unavailable"])
