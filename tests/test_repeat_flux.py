"""Signed repeats may inform follow-up but cannot create detections or variability claims."""

from __future__ import annotations

import json
import math
import unittest
from copy import deepcopy
from dataclasses import replace

from heimdall.engine.config import EngineConfig
from heimdall.engine.sky_controls import (
    N_SKY,
    SKY_METHOD,
    SKY_RADIUS_ARCSEC,
    sky_control_positions,
)
from heimdall.engine.skygeom import offsets_arcsec
from heimdall.targets.evidence_paths import evidence_paths
from heimdall.targets.variability import analyse_variability


def row(i, flux=1.0, wave=1.21, epoch=None, sigma=1.0, bias=0.0, width=0.04):
    ra, dec = (359.999 + i / 1000) % 360, 78.6
    samples = []
    for p in sky_control_positions(ra, dec):
        samples.append(
            dict(
                p,
                flux_ujy=bias + 0.1 * (p["index"] % 3 - 1),
                sigma_ujy=sigma,
                wavelength_um=wave,
                bandwidth_um=width,
            )
        )
    return {
        "obs_id": f"read-{i}",
        "status": "MEASURED",
        "mjd": 60000.0 + (epoch if epoch is not None else i) * 60.0,
        "detector": 2,
        "pipeline_version": "p",
        "release": "dr1",
        "product_checksum": f"{i:064x}",
        "expected": {"ra_deg": ra, "dec_deg": dec},
        "forced": {
            "status": "MEASURED",
            "wavelength_um": wave,
            "bandwidth_um": width,
            "wavelength_source": "WCS-WAVE",
            "flux_ujy": flux,
            "flux_sigma_ujy": sigma,
            "peak_flags": ["SOURCE"],
        },
        "local_scene": {
            "status": "MEASURED",
            "flags": [],
            "off_position": {"n": 22, "scatter_snr": 0.98},
            "sky_controls": {"method": SKY_METHOD, "radius_arcsec": SKY_RADIUS_ARCSEC, "positions": samples},
            "flux_ujy": flux,
            "formal_sigma_ujy": sigma,
        },
    }


def bands(rows, cfg=None):
    out = analyse_variability(rows, cfg or EngineConfig())["signed_repeats"]
    json.dumps(out, allow_nan=False)
    return out["bands"]


def stamp(m, f=None, s=None):
    """Three usable pixels, test one change at index 1."""
    scene = m["local_scene"]
    value, error = scene["flux_ujy"], scene["formal_sigma_ujy"]
    scene["stamp"] = {"size": 2, "data_mjy_sr": [7.0, 9.0, None, 1.0]}
    scene["pixel_omissions"] = {
        "method": "joint_pixel_omissions/1",
        "n": 3,
        "flux_ujy": [value, value if f is None else f, None, value],
        "sigma_ujy": [error, error if s is None else s, None, error],
    }
    return m


class RepeatedPixelTests(unittest.TestCase):
    def test_pixel_followup_pins_the_exact_band_and_version(self):
        rows = [stamp(row(0, 4), f=0.1), stamp(row(1, 4))]
        v = analyse_variability(rows, EngineConfig())
        doc = {"investigation_id": "example", "measurements": rows, "analyses": {"variability": v}}
        path = next(p for p in evidence_paths(doc) if p["problem"] == "pixel_dependence")
        self.assertEqual(path["from_investigation"], "example")
        self.assertEqual(path["ref"], v["signed_repeats"]["bands"][0]["band_id"])
        self.assertEqual(path["destination"], "repeat_pixel")
        v["signed_repeats"]["bands"][0]["estimate"]["pixel_stress"]["coverage"] = "PARTIAL"
        self.assertFalse(any(p["problem"] == "pixel_dependence" for p in evidence_paths(doc)))

    def test_losing_precision_without_moving_flux_is_a_distinct_two_visit_check(self):
        a, b = stamp(row(0, 4), s=2.0), stamp(row(1, 4))
        orig = deepcopy([a, b])
        band = bands([a, b])[0]
        self.assertEqual([a, b], orig)
        self.assertEqual(band["status"], "REPEAT_SIGNAL")
        self.assertIn("without one pixel", band["reasons"][1])
        self.assertNotIn("conditional_limit_ujy", band["estimate"])
        q = band["estimate"]["pixel_stress"]
        self.assertEqual(q["coverage"], "COMPLETE")
        self.assertEqual(q["n_tests"], 6)
        self.assertEqual(q["check"], "PRECISION")
        p = q["inspect"]
        self.assertEqual((p["obs_id"], p["index"]), ("read-0", 1))
        self.assertEqual(p["shift_sigma"], 0.0)
        self.assertAlmostEqual(p["information_loss"], 0.75)
        self.assertAlmostEqual(p["epoch_snr"], 2.0)
        self.assertAlmostEqual(p["flux_ujy"], 4.0)
        self.assertGreater(p["snr"], 3.0)
        self.assertGreater(q["reference"]["snr"], p["snr"])
        self.assertEqual(bands([stamp(row(0, 4)), b])[0]["status"], "REPEAT_SIGNAL")

    def test_one_omission_at_a_time_recomputes_weights_at_both_levels(self):
        rows = [stamp(row(0, 5.0, epoch=0), f=2.0, s=2.0), stamp(row(1, 5.0, epoch=0)), stamp(row(2, 5.0))]
        fit = bands(rows)[0]["estimate"]
        q = fit["pixel_stress"]
        self.assertEqual(q["n_tests"], 9)
        p = q["exposures"][0]["largest_shift"]
        self.assertAlmostEqual(p["epoch_snr"], 4.4 / 1.2)
        self.assertAlmostEqual(p["flux_ujy"], (4.4 / 1.44 + 5) / (1 / 1.44 + 1))
        self.assertAlmostEqual(
            p["sigma_ujy"],
            math.hypot(1 / math.sqrt(1 + 1 / 1.44), p["flux_ujy"] * fit["common_systematic_fraction"]),
        )
        self.assertAlmostEqual(fit["flux_ujy"], 5.0)
        self.assertAlmostEqual(fit["alternate"]["flux_ujy"], 5.0)
        self.assertEqual(q["check"], "BRIGHTNESS")
        self.assertEqual(q, bands(rows[::-1])[0]["estimate"]["pixel_stress"])

    def test_single_pixel_can_remove_combined_support_or_manufacture_it(self):
        b = bands([stamp(row(0, 4), f=0.1), stamp(row(1, 4))])[0]
        p = b["estimate"]["pixel_stress"]
        self.assertEqual(p["check"], "COMBINED_LOSS")
        self.assertEqual(p["n_below"], 1)
        self.assertEqual(p["n_at_or_above"], 5)
        self.assertLess(p["inspect"]["snr"], 3)
        b = bands([stamp(row(0, 2), f=2.5), stamp(row(1, 2))])[0]
        self.assertEqual(b["status"], "CHECK_PIXELS")
        self.assertEqual(b["estimate"]["pixel_stress"]["check"], "COMBINED_GAIN")
        self.assertNotIn("conditional_limit_ujy", b["estimate"])
        self.assertLess(b["estimate"]["snr"], 3)

    def test_malformed_mask_and_older_summaries_never_imply_full_coverage(self):
        a, b = stamp(row(0, 4)), stamp(row(1, 4))
        del a["local_scene"]["pixel_omissions"]
        a["local_scene"]["most_influential_pixel"] = {
            "index": 0,
            "flux_without_ujy": 8.0,
            "sigma_without_ujy": 1.2,
        }
        b["local_scene"]["pixel_omissions"]["flux_ujy"][2] = 9.0
        p = bands([a, b])[0]["estimate"]["pixel_stress"]
        self.assertEqual(p["n_tests"], 1)
        self.assertEqual(p["coverage"], "PARTIAL")
        # Flux increases, but the disagreement between visits inflates its error faster.
        self.assertEqual(p["check"], "COMBINED_LOSS")
        self.assertIn("visits disagree", p["reason"])
        self.assertGreater(p["inspect"]["flux_ujy"], p["reference"]["flux_ujy"])
        self.assertGreater(p["inspect"]["inflation"], p["reference"]["inflation"])
        self.assertEqual(p["exposures"][0]["snr_by_pixel"], [p["inspect"]["snr"], None, None, None])
        self.assertEqual([r["coverage"] for r in p["exposures"]], ["LARGEST_SHIFT_ONLY", "MISSING"])
        a["local_scene"]["most_influential_pixel"]["index"] = 2
        self.assertEqual(bands([a, b])[0]["estimate"]["pixel_stress"]["coverage"], "UNAVAILABLE")

    def test_off_position_noise_changes_the_visit_and_not_the_information_fraction(self):
        a = stamp(row(0, 7.0), s=2.0)
        a["local_scene"]["off_position"]["scatter_snr"] = 1.5
        p = bands([a, stamp(row(1, 7.0))])[0]["estimate"]["pixel_stress"]["inspect"]
        self.assertAlmostEqual(p["epoch_snr"], 7 / 3)
        self.assertAlmostEqual(p["information_loss"], 0.75)

    def test_bad_fit_checks_keep_priority_over_omission_screen(self):
        a = stamp(row(0, 4), s=2.0)
        a["local_scene"]["flags"] = ["PSF_RESIDUAL"]
        b = bands([a, stamp(row(1, 4))])[0]
        self.assertEqual(b["status"], "REVIEW")
        self.assertIn("model warning", b["reasons"][0])
        self.assertIn("without one pixel", b["reasons"][1])


class SignedRepeats(unittest.TestCase):
    def test_preserves_negative_flux_and_does_not_change_main_claim(self):
        v = analyse_variability([row(0, -1.0), row(1, 1.0), row(2, 0.0)], EngineConfig())
        self.assertEqual(v["n_points_usable"], 0)
        self.assertEqual(v["n_upper_limits"], 3)
        self.assertEqual(v["verdict"], "NOT_ASSESSABLE")
        b = v["signed_repeats"]["bands"][0]
        self.assertEqual(b["n_individual_limits"], 3)
        self.assertEqual(b["status"], "CONDITIONAL_LIMIT")
        fit = b["estimate"]
        self.assertAlmostEqual(fit["flux_ujy"], 0.0)
        self.assertAlmostEqual(fit["sigma_ujy"], 1 / math.sqrt(3))
        self.assertAlmostEqual(fit["conditional_limit_ujy"], math.sqrt(3))
        self.assertEqual(fit["matched_sky"]["n"], N_SKY)
        self.assertEqual(len(fit["omitted"]), 3)

    def test_same_epoch_repetitions_do_not_gain_independent_weight(self):
        b = bands([row(0, 0.0, epoch=0), row(1, 0.0, epoch=0), row(2, 1.0)])[0]
        self.assertEqual(b["n_epochs"], 2)
        f = b["estimate"]
        self.assertEqual(f["observation_weights"], [0.25, 0.25, 0.5])
        self.assertAlmostEqual(f["sigma_ujy"], math.sqrt(0.5))
        self.assertAlmostEqual(f["flux_ujy"], 0.5)
        self.assertEqual([r["flux_ujy"] for r in f["omitted"]], [1.0, 0.0])
        self.assertEqual(bands([row(0), row(1, epoch=0)]), [])

    def test_weighting_uses_grid_and_common_calibration_error_once(self):
        first, second = row(0, 5.0), row(1, 5.0, sigma=1.5)
        first["local_scene"]["off_position"]["scatter_snr"] = 1.5
        cfg = EngineConfig()
        cfg = replace(cfg, temporal=replace(cfg.temporal, flux_systematic_fraction=0.1))
        f = bands([first, second], cfg)[0]["estimate"]
        self.assertEqual(f["observation_weights"], [0.5, 0.5])
        self.assertAlmostEqual(f["sigma_ujy"], math.sqrt(1.5**2 / 2 + 0.5**2))

    def test_no_cherry_picking_weak_or_failed_visits(self):
        for change in ("saturation", "duplicate", "negative", "missing", "local"):
            rows = [row(0, 5.0), row(1, 5.0), row(2, 5.0)]
            m = rows[-1]
            if change == "saturation":
                m["saturation_risk"] = True
            if change == "duplicate":
                m["product_checksum"] = rows[0]["product_checksum"]
            if change == "negative":
                m["forced"]["flux_ujy"] = -7.0
            if change == "missing":
                m["forced"]["flux_sigma_ujy"] = 0.0
            if change == "local":
                m["local_scene"]["status"] = "CROWDED"
            b = bands(rows)[0]
            self.assertEqual(b["status"], "WITHHELD", change)
            self.assertNotIn("estimate", b)
            self.assertEqual(len(b["rows"]), 3)

    def test_one_weak_epoch_or_alternate_model_can_change_reading(self):
        self.assertEqual(bands([row(0, 2.5), row(1, 2.5)])[0]["status"], "CHECK_VISITS")
        rows = [row(i, 5.0) for i in range(3)]
        self.assertEqual(bands(rows)[0]["status"], "REPEAT_SIGNAL")
        two = [row(0, 3.4), row(1, 3.4)]
        two[1]["local_scene"]["flux_ujy"] = 2.6
        self.assertEqual(bands(two)[0]["status"], "CHECK_VISITS")
        for m in rows:
            m["local_scene"]["flux_ujy"] = 0.1
        b = bands(rows)[0]
        self.assertEqual(b["status"], "REVIEW")
        self.assertNotIn("conditional_limit_ujy", b["estimate"])

    def test_single_spike_does_not_become_constant_source_limit(self):
        b = bands([row(0, 0.0), row(1, 20.0), row(2, -0.1)])[0]
        self.assertEqual(b["status"], "REVIEW")
        self.assertGreater(b["estimate"]["inflation"], 5)
        self.assertNotIn("conditional_limit_ujy", b["estimate"])
        self.assertEqual(b["pair"]["b"], "read-2")

    def test_grouping_uses_no_flux_ranking_or_adjacent_time_requirement(self):
        # The greedy group A+B would be in one epoch. B+C is the valid repeat.
        rows = [row(0, 5.0, 1.2, epoch=0), row(1, 5.0, 1.218, epoch=0), row(2, 4.0, 1.5), row(3, 1.0, 1.231)]
        out = bands(rows)
        self.assertEqual(len(out), 1)
        self.assertEqual([r["obs_id"] for r in out[0]["rows"]], ["read-1", "read-3"])
        self.assertEqual(bands(rows[::-1]), out)
        rows[1]["forced"]["flux_ujy"] = -12.0
        self.assertEqual(bands(rows)[0]["pair"], out[0]["pair"])
        self.assertEqual(bands(rows)[0]["status"], "WITHHELD")

    def test_close_passbands_require_common_processing_and_metadata(self):
        for key, val in [("detector", 3), ("pipeline_version", "v2"), ("release", "qr3")]:
            a, b = row(1), row(2)
            b[key] = val
            self.assertEqual(bands([a, b]), [])
        self.assertEqual(bands([row(0), row(1, wave=1.219, width=0.015)]), [])
        a, b = row(1), row(2)
        b["forced"]["wavelength_source"] = "CWAVE_CBAND"
        self.assertEqual(bands([a, b]), [])
        a, b = row(1), row(2)
        del a["pipeline_version"], b["pipeline_version"]
        self.assertEqual(bands([a, b])[0]["status"], "WITHHELD")
        self.assertEqual(bands([row(0), row(0), row(1)]), [])

    def test_matched_sky_requires_same_offset_in_every_exposure(self):
        a, b = row(0), row(1)
        samples = b["local_scene"]["sky_controls"]["positions"]
        samples[0]["ra_deg"] += 0.01
        samples[1]["excluded"] = "EDGE"
        samples.append(deepcopy(samples[2]))
        samples[3]["wavelength_um"] += 0.04
        ring = bands([a, b])[0]["estimate"]["matched_sky"]
        self.assertEqual(ring["n"], N_SKY - 4)
        self.assertEqual(ring["positions"][0]["index"], 4)
        del b["local_scene"]["sky_controls"]
        x = bands([a, b])[0]
        self.assertEqual(x["status"], "REVIEW")
        self.assertNotIn("conditional_limit_ujy", x["estimate"])

    def test_repeated_offset_or_bright_nearby_sky_triggers_review(self):
        b = bands([row(i, 4.0, bias=3.0) for i in range(3)])[0]
        self.assertEqual(b["status"], "REVIEW")
        self.assertAlmostEqual(b["estimate"]["matched_sky"]["median_ujy"], 3.0)
        self.assertEqual(b["estimate"]["matched_sky"]["n_at_least_as_bright"], 0)
        rows = [row(i, 4.0) for i in range(3)]
        for m in rows:
            for e in m["local_scene"]["sky_controls"]["positions"]:
                e["flux_ujy"] = 5.0 * (-1) ** e["index"]
        b = bands(rows)[0]
        self.assertEqual(b["status"], "REVIEW")
        self.assertEqual(b["estimate"]["matched_sky"]["n_at_least_as_bright"], 12)

    def test_tangent_offset_survives_seam_and_pole(self):
        for ra, dec in [(359.999, 30.0), (0.01, -89.995), (166.0, 89.99)]:
            for p in sky_control_positions(ra, dec):
                x, y = offsets_arcsec(p["ra_deg"], p["dec_deg"], ra, dec)
                self.assertAlmostEqual(x, p["east_arcsec"], places=4)
                self.assertAlmostEqual(y, p["north_arcsec"], places=4)
                self.assertGreaterEqual(p["ra_deg"], 0)
                self.assertLess(p["ra_deg"], 360)
