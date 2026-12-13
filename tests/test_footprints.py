"""Geometry must survive wrap, polar fields, finite edges and uncertain archive rows."""

from __future__ import annotations

import math
import unittest
from types import SimpleNamespace

import numpy as np

from heimdall.engine.footprints import (
    footprint_intersects_cone,
    footprint_margin_deg,
    parse_polygon,
)
from heimdall.engine.skygeom import angular_separation_deg, inverse_gnomonic
from heimdall.targets.astrometry import ReferenceAstrometry
from heimdall.targets.coverage import eligible_count
from heimdall.targets.investigate import MID_SURVEY_MJD, select_observations
from tests.test_observation_selection import row


def square(ra, dec, size=1.0):
    return [
        tuple(map(float, inverse_gnomonic(x * size, y * size, ra, dec)))
        for x, y in ((1, 1), (1, -1), (-1, -1), (-1, 1))
    ]


class SphericalTests(unittest.TestCase):
    def test_seam_and_near_both_poles(self):
        for ra, dec in [(359.99, 0.0), (0.1, -89.98), (123.0, 89.999), (0.0, 70.0)]:
            p = square(ra, dec)
            expected = math.degrees(math.atan(math.radians(1.0)))
            for poly in (p, p[::-1], p + [p[0]]):
                self.assertAlmostEqual(footprint_margin_deg(poly, ra, dec), expected, places=9)
                self.assertFalse(footprint_intersects_cone(poly, (ra + 180) % 360, -dec, 1.2))
                self.assertTrue(footprint_intersects_cone(poly, ra, dec, 0))
                outside = tuple(map(float, inverse_gnomonic(1.05, 0.0, ra, dec)))
                self.assertTrue(footprint_intersects_cone(poly, *outside, 0.051))
                self.assertFalse(footprint_intersects_cone(poly, *outside, 0.049))

    def test_corners_use_finite_edges_instead_of_great_circle_extensions(self):
        p = square(0.0, -0.2)
        q = tuple(map(float, inverse_gnomonic(1.035, 1.035, 0.0, -0.2)))
        self.assertAlmostEqual(
            -footprint_margin_deg(p, *q), float(angular_separation_deg(*q, *p[0])), places=8
        )
        self.assertFalse(footprint_intersects_cone(p, *q, 0.04))
        self.assertTrue(footprint_intersects_cone(p, *q, 0.05))
        self.assertAlmostEqual(footprint_margin_deg(p, *p[0]), 0.0, places=10)

    def test_invalid_or_nonconvex_geometry_cannot_drop_images(self):
        for f in (
            "POLYGON",
            "POLYGON GALACTIC 0 1 2 3 4 5",
            "POLYGON ICRS 0 0 1 90.2 1 2",
            "NaN 0 0 1 1 2",
            "CIRCLE ICRS 0 0 1",
            None,
        ):
            self.assertEqual(parse_polygon(f), [])
        for p in ([], [(0, 0)] * 4, [(1, 1), (2, 2), (1, 2), (2, 1)], [(0, 0), (180, 0), (90, 32)]):
            self.assertIsNone(footprint_margin_deg(p, 1, 1))
            self.assertTrue(footprint_intersects_cone(p, 0, 0, 0.1))

    def test_random_tangent_squares_match_the_analytic_definition(self):
        rng = np.random.default_rng(811414)
        for _ in range(300):
            a = float(rng.uniform(0, 360))
            d = float(rng.uniform(-90, 90))
            side = float(rng.uniform(0.03, 3.0))
            p = square(a, d, side)
            u, v = rng.uniform(-1.25, 1.25, 2)
            q = tuple(map(float, inverse_gnomonic(u * side, v * side, a, d)))
            self.assertEqual(footprint_margin_deg(p, *q) > 0, max(abs(u), abs(v)) < 1.0)

    def test_real_overlap_region_does_not_mean_target_coverage(self):
        poly = parse_polygon(
            "POLYGON ICRS 323.48242836224176 -54.867868006863446 328.90402506091834 -53.471872107705686 331.7003637287514 -56.569467360284825 325.87516689028877 -58.0957559488648 323.48242836224176 -54.867868006863446"
        )
        pos = 331.09612776, -56.80056536
        self.assertTrue(footprint_intersects_cone(poly, *pos, 0.05))
        self.assertAlmostEqual(3600 * footprint_margin_deg(poly, *pos), -171.81, delta=0.1)


def obs(i, margin, t=0, det=1):
    o = row(i, MID_SURVEY_MJD + t, det=det)
    # Western edge at RA -margin; target direction at RA zero.
    f = f"POLYGON ICRS {-margin / 3600} 1 1 1 1 -1 {-margin / 3600} -1" if margin is not None else None
    o.metadata["footprint"] = SimpleNamespace(value=f, is_available=bool(f))
    return o


class ScreeningTests(unittest.TestCase):
    def setUp(self):
        self.ref = ReferenceAstrometry(
            "test", "test", "RESOLVED", ra_deg=0.0, dec_deg=0.0, epoch_jyear=2026.0
        )

    def test_unknown_falls_back_edge_waits_and_definite_miss_is_skipped(self):
        data = [obs(1, -170), obs(2, -5), obs(3, 20, t=30), obs(4, None, t=50), obs(5, 140, t=100)]
        picks, rule = select_observations(data, 8, 5.0, reference=self.ref)
        self.assertEqual(eligible_count(rule), 4)
        self.assertEqual(len(picks), 4)
        f = rule["footprint_check"]
        self.assertEqual([f["n_outside"], f["n_unknown"], f["n_edge"], f["n_selected_edge"]], [1, 1, 2, 2])
        self.assertEqual(set(rule["priority_order"][:2]), {"o4", "o5"})
        for n in range(1, 6):
            _, r = select_observations(list(reversed(data)), n, 5.0, reference=self.ref)
            self.assertEqual(r["priority_order"], rule["priority_order"][:n])
        self.assertEqual(eligible_count({"n_timed_unique": 7}), 7)
        self.assertIsNone(eligible_count({}))

    def test_distortion_allowance_defers_both_sides_without_discarding_observations(self):
        # A southern field had 50.8 arcsec polygon clearance but only 14.4
        # arcsec of delivered image. Avoid spending the first slot on it.
        data = [obs(1, 50.8), obs(2, 200, t=60), obs(3, -50.8, t=90)]
        picks, rule = select_observations(data, 1, 5.0, reference=self.ref)
        self.assertEqual([p.obs_id for p in picks], ["o2"])
        self.assertEqual(eligible_count(rule), 3)
        check = rule["footprint_check"]
        self.assertEqual(check["n_edge"], 2)
        self.assertEqual(check["edge_arcsec"], check["stamp_arcsec"] + check["polygon_allowance_arcsec"])
        self.assertEqual(check["n_selected_edge"], 0)

    def test_reference_is_propagated_and_uncertainty_keeps_borderline_rows(self):
        self.ref.pmra_mas_yr = 30000.0
        observed = [obs(1, -80, t=-4 * 365.25), obs(2, -80, t=4 * 365.25)]
        picks, rule = select_observations(observed, 2, 5.0, reference=self.ref)
        self.assertEqual([p.obs_id for p in picks], ["o2"])
        self.assertEqual(rule["footprint_check"]["n_outside"], 1)
        self.ref.pmra_mas_yr = 0.0
        self.ref.ra_err_mas = 16000.0
        picks, rule = select_observations(observed, 2, 5.0, reference=self.ref)
        self.assertEqual(len(picks), 2)
        self.assertEqual(rule["footprint_check"]["n_edge"], 2)

    def test_conflicting_footprints_and_empty_eligibility(self):
        for data in ([obs(1, -130), obs(1, 95)], [obs(1, 95), obs(1, -130)]):
            picks, rule = select_observations(data, 4, 5.0, reference=self.ref)
            self.assertEqual(len(picks), 1)
            self.assertEqual(rule["footprint_check"]["n_unknown"], 1)
            self.assertEqual(rule["n_duplicate_ids"], 1)
        picks, rule = select_observations([obs(1, -100), obs(2, -121)], 4, 5.0, reference=self.ref)
        self.assertEqual(picks, [])
        self.assertEqual(eligible_count(rule), 0)
