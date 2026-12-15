"""Independent numerical checks for the bounded counterfactual peak review."""

from __future__ import annotations

import json
import unittest
from dataclasses import replace
from types import SimpleNamespace

import numpy as np
from scipy.ndimage import maximum_filter

from heimdall.engine.config import EngineConfig
from heimdall.engine.contrast import (
    LEVELS,
    NoContrast,
    contrast,
    patch_response,
    scan,
    trial,
)
from heimdall.engine.psf import GaussianPsfModel

CFG = EngineConfig().detection


def sample(size=43, noise=0.2, sigma=0.85, seed=4289):
    rng = np.random.default_rng(seed)
    xx, yy = np.meshgrid(np.arange(size), np.arange(size))
    w = rng.uniform(0.65, 3, xx.shape)
    sky = 17 + xx * 0.15 + yy * 0.09
    r = rng.normal(0, noise, xx.shape)
    obj = SimpleNamespace(
        image=r + sky,
        psf=GaussianPsfModel(sigma, "test"),
        origin=(6, 20),
        pixel_solid_angle_sr=lambda x, y: (1.4e-12, "known"),
        world_to_pixel=lambda a, b: (a + 6, b + 20),
    )
    return SimpleNamespace(image=obj, weight=w, residual=r)


def site(i, j, index):
    return {"index": index, "ra_deg": i, "dec_deg": j, "wavelength_um": 1.5}


class ContrastTests(unittest.TestCase):
    def test_plane_orthogonality_and_masked_response_against_weighted_lstsq(self):
        a = sample(noise=2)
        a.weight[14:17, 19] = 0
        a.weight[:5, :5] = 0
        a.image.image[a.weight == 0] = np.nan
        s = scan(a, CFG)
        self.assertGreater(s.valid.sum(), 150)
        self.assertFalse(s.valid[16, 19])
        self.assertTrue(np.isfinite(s.values).all())
        rng = np.random.default_rng(213)
        for k in rng.choice(np.flatnonzero(s.valid), size=60, replace=False):
            i, j = np.unravel_index(k, a.weight.shape)
            h = len(s.kernel) // 2
            ys, xs = np.indices(a.weight.shape)
            ok = (np.abs(ys - i) <= h) & (np.abs(xs - j) <= h) & (a.weight > 0)
            y, x = ys[ok] - i, xs[ok] - j
            w = np.sqrt(a.weight[ok])
            p = s.kernel[y + h, x + h]
            design = np.column_stack((p, x, y, np.ones_like(x))) * w[:, None]
            beta = np.linalg.lstsq(design, a.image.image[ok] * w, rcond=None)[0]
            err = np.linalg.norm(np.linalg.pinv(design)[0])
            self.assertAlmostEqual(s.values[1, i, j], beta[0] / err, places=9)
            self.assertAlmostEqual(
                s.values[0, i, j], np.sum(a.residual[ok] * w * w * p) / np.linalg.norm(p * w), places=9
            )
        shift = ys * 4 - xs * 11 + 100.0
        a.image.image += shift
        a.residual += shift
        tilted = scan(a, CFG)
        np.testing.assert_allclose(s.values[1], tilted.values[1], atol=5.0e-10)
        self.assertGreater(np.max(np.abs(s.values[0] - tilted.values[0])), 10)

    def test_analytic_addition_matches_real_pixel_recalculation_including_near_edge(self):
        a = sample(noise=0.8)
        a.weight[6:8, 15] = 0
        s = scan(a, CFG)
        for x, y in [(9.13, 23.1), (30.5, 40.5), (31.95, 44.81), (44.49, 56.3)]:
            sec, gate, change, sigma, _ = patch_response(a, s, x, y)
            source = a.image.psf.render(x, y, *a.image.origin, *a.weight.shape[::-1])
            additions = [sigma * q for q in (0, 3, 7, 15)]
            res = trial(a, s, x, y, additions)
            yy, xx = np.indices(a.weight.shape)
            true_gate = (xx + 6 - x) ** 2 + (yy + 20 - y) ** 2 <= 1.5**2
            self.assertTrue(np.array_equal(true_gate[sec], gate))
            self.assertEqual(int(gate.sum()), int(true_gate.sum()))
            for i, flux in enumerate(additions):
                b = sample(noise=0.8)
                b.weight = a.weight
                b.image.image += source * flux / 1.4
                b.residual += source * flux / 1.4
                check = scan(b, CFG)
                valid = s.valid[sec]
                for z, n in enumerate(["field", "plane"]):
                    measured = check.values[z][sec]
                    expected = s.values[z][sec] + change[z] * flux
                    np.testing.assert_allclose(measured[valid], expected[valid], rtol=1.0e-9, atol=3.0e-10)
                    field = np.where(s.valid, check.values[z], -np.inf)
                    found = ((field >= s.threshold) & (field == maximum_filter(field, 3)) & true_gate).any()
                    self.assertEqual(bool(found), res["modes"][n]["new_peak"][i])
                    cell = res["modes"][n]["peak_cells"][i + 1]
                    self.assertEqual(cell is not None, found)
                    if found:
                        self.assertTrue(gate.ravel()[cell])
                        self.assertGreaterEqual(measured.ravel()[cell], s.threshold)
                        self.assertEqual(measured.ravel()[cell], maximum_filter(field, 3)[sec].ravel()[cell])
                pair = res["paired"]["peak_cells"][i + 1]
                self.assertEqual(pair is not None, res["paired"]["new_peak"][i])
                if pair is not None:
                    self.assertTrue(
                        np.all(check.values[:, sec[0], sec[1]].reshape(2, -1)[:, pair] >= s.threshold)
                    )

    def test_existing_peak_is_never_recovered_and_nearby_trials_share_support(self):
        a = sample(noise=0)
        fake = a.image.psf.render(20, 38, *a.image.origin, *a.weight.shape[::-1]) * 150
        a.image.image += fake
        a.residual += fake
        a.weight[28, 29] = 0
        row = site(14, 18, 0) | {
            "controls": [
                site(14, 18, 1),
                site(29, 28, 2),
                site(30.45, 21, 3),
                site(31, 15, 4) | {"excluded": "PASSBAND"},
                site(31, 3, 5),
            ]
        }
        data = contrast(a, CFG, row)
        json.dumps(data, allow_nan=False)
        self.assertEqual(data["status"], "COMPLETED")
        self.assertEqual(data["n_supported"], 3)
        self.assertEqual(data["common"], 2)
        self.assertTrue(data["target"]["paired"]["occupied"])
        self.assertIsNone(data["target"]["paired"]["new_peak"])
        self.assertIsNotNone(data["target"]["paired"]["peak_cells"][0])
        self.assertEqual(data["target"]["paired"]["peak_cells"][1:], [None] * len(LEVELS))
        self.assertEqual(len(data["target"]["patch"]["field"]["before"]), 49)
        for key, item in data["target"]["modes"].items():
            self.assertTrue(item["occupied"], key)
            self.assertIsNone(item["new_peak"])
        self.assertNotIn("modes", data["sites"][1])
        self.assertNotIn("modes", data["sites"][3])
        for name, s in data["summary"].items():
            self.assertEqual(s["tested"], 2)
            self.assertEqual(len(s["common_recovered"]), len(LEVELS))
            self.assertEqual(s["common_recovered"][-1], 2, name)
        self.assertEqual(data["summary"]["paired"]["tested"], data["summary"]["field"]["tested"])
        self.assertLessEqual(data["field"]["paired"]["negative"], data["field"]["field"]["negative"])

    def test_quality_bounds_no_extrapolation_or_unsupported_claims(self):
        a = sample(size=14)
        s = scan(a, CFG)
        self.assertIsNone(s.spread)
        self.assertNotIn("spread", s.report())
        row = site(6, 7, 0) | {"controls": []}
        out = contrast(a, CFG, row)
        self.assertEqual(out["common"], 0)
        self.assertEqual(out["summary"]["field"]["tested"], 0)
        out = contrast(a, CFG, row | {"excluded": "SATURATED"})
        self.assertEqual(out, {"status": "EXCLUDED", "reason": "SATURATED"})
        a.weight[7, 6] = 0
        self.assertEqual(contrast(a, CFG, row)["reason"], "UNSUPPORTED_CENTRE")
        a.weight[:] = 0
        with self.assertRaises(NoContrast):
            scan(a, CFG)
        with self.assertRaises(NoContrast):
            scan(sample(size=193), CFG)
        with self.assertRaises(NoContrast):
            scan(sample(), replace(CFG, psf_stamp_px=4))

    def test_preserve_sign_and_count_only_seed_agreement_at_identical_pixels(self):
        a = sample(noise=6)
        s = scan(a, CFG)
        first = s.report()
        f, p = s.values
        seeds = (
            (np.where(s.valid, f, -np.inf) == maximum_filter(np.where(s.valid, f, -np.inf), 3))
            & (f >= 5)
            & s.valid
        )
        self.assertEqual(first["paired"]["positive"], int((seeds & (p >= 5)).sum()))
        a.image.image *= -1
        a.residual *= -1
        second = scan(a, CFG).report()
        for name in ("field", "plane", "spread", "paired"):
            self.assertEqual(first[name]["positive"], second[name]["negative"])
            self.assertEqual(first[name]["negative"], second[name]["positive"])
