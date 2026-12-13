"""Synthetic negative and positive controls use arbitrary sky positions and identifiers."""
import copy
import json
import math
import unittest
from dataclasses import replace

import numpy as np

from heimdall.context.gaia import Star
from heimdall.engine.config import EngineConfig
from heimdall.followup import propose
from heimdall.targets.claims import build_claims
from heimdall.targets.control_series import gaia_id, rank_supported, verdict_series
from heimdall.targets.hypotheses import build_variable
from heimdall.targets.measure import select_controls
from heimdall.targets.variability import analyse_variability
from tests.test_targets import ref_with, series_measurements

CFG = EngineConfig()
SIGNAL = [2000, 3500, 2000, 3600, 2100]
HOLD = "SIGNIFICANT_BUT_NOT_DISTINGUISHABLE_FROM_FIELD_SYSTEMATICS"


def sample(n=24, **kwargs):
    return series_measurements(SIGNAL, n_controls=n, **kwargs)


def second_band(rows, wave=1.3):
    rows = copy.deepcopy(rows)
    for m in rows:
        m["obs_id"] += "b"
        m["forced"]["wavelength_um"] = m["wavelength_um"] = wave
        for c in m["control_fluxes"]:
            c["wavelength_um"] = wave
    return rows


def evidence(var, rows):
    return {"investigation_id": "tinv:COORD-x:12345678", "data_origin": "REAL",
            "target": {"target_id": "COORD-x", "category": "VARIABLE_STAR", "ra_deg": 10., "dec_deg": 12.},
            "status": {"execution": "COMPLETED"}, "measurements": rows, "analyses": {"variability": var},
            "hypotheses": [{"slug": "calibration_artifact", "status": "DISFAVOURED"},
                           {"slug": "blend_contamination", "status": "DISFAVOURED"}],
            "evidence": [{"evidence_id": "ev:1", "source": "targets.variability", "dependency_group": "forced_photometry"}],
            "products": [{"obs_id": m["obs_id"], "sha256": "ab"*32, "release": "synthetic", "access_reference": "local",
                          "retrieved_at": "2026-01-01T00:00:00+00:00"} for m in rows]}


def claim(doc):
    return next(c for c in build_claims(doc)["claims"] if c["analysis"] == "variability")


class ControlSeriesTests(unittest.TestCase):
    def test_finite_sample_resolution_and_followup_at_boundary(self):
        for n in (0, 2, 5, 12, 18, 19, 24):
            rows = sample(n)
            v = analyse_variability(rows, CFG)
            test = verdict_series(v)["test"]
            r = test["control_comparison"]
            self.assertEqual((r["matched_stars"], r["minimum_stars"], r["exceedances"]), (n, 19, 0))
            self.assertEqual(r["adjusted_rank"], 1/(n+1) if n else None)
            self.assertEqual(test.get("empirical_false_alarm_fraction"), 0 if n >= 5 else None)
            self.assertEqual(v["verdict"] == HOLD, n < 19)
            self.assertEqual(rank_supported(v, verdict_series(v)), n >= 19)
            if n == 12:
                self.assertTrue(any(a["kind"] == "more_control_stars" for a in propose(evidence(v, rows))))

    def test_per_band_resolution_and_best_supported_series_controls_the_claim(self):
        rows = sample(30) + second_band(series_measurements([2000, 2700, 2000, 2600, 2100], n_controls=39))
        v = analyse_variability(rows, CFG)
        first, second = v["series"]
        self.assertGreater(first["test"]["sigma_equivalent"], second["test"]["sigma_equivalent"])
        self.assertEqual(first["test"]["control_comparison"]["status"], "TOO_FEW_STARS")
        r = second["test"]["control_comparison"]
        self.assertEqual((r["minimum_stars"], r["adjusted_rank"]), (39, .05))
        self.assertEqual(v["verdict_series_id"], second["series_id"])
        self.assertTrue(rank_supported(v, second))
        result = claim(evidence(v, rows))
        self.assertEqual(result["values"][0]["series_id"], second["series_id"])
        self.assertEqual(result["series_observations"], [m["obs_id"] for m in rows[10:]])
        self.assertEqual(len(result["observations_used"]), 20)
        _, items, _ = build_variable("Coord", ref_with(), v, {})
        self.assertIn(second["series_id"], items[0]["statement"])
        self.assertNotIn(first["series_id"], items[0]["statement"])

    def test_repeated_stars_in_many_bands_cannot_inflate_support(self):
        v = analyse_variability(sample(18) + second_band(sample(18)), CFG)
        self.assertEqual(v["verdict"], HOLD)
        for d in v["series"]:
            ref = d["test"]["control_comparison"]
            self.assertEqual(ref["matched_stars"], 18)
            self.assertEqual(ref["adjusted_rank"], 2/19)

    def test_exclude_target_duplicate_invalid_measurement_missing_visit_and_wrong_filter(self):
        rows = sample(24)
        r = rows[0]["control_fluxes"]
        r.append({**r[1], "gaia_source_id": "Gaia DR3 G1"})
        r[2]["flux_sigma_ujy"] = -2.
        r[3]["wavelength_um"] = 1.42
        r[4]["flux_ujy"] = 1.
        r[5]["bandwidth_um"] = math.nan
        r[6]["wavelength_um"] = 1.19
        rows[1]["control_fluxes"][6]["wavelength_um"] = 1.21
        rows[1]["control_fluxes"].pop(7)
        v = analyse_variability(rows, CFG, target_gaia_id="Gaia DR3 G0")
        ref = verdict_series(v)["test"]["control_comparison"]
        self.assertEqual(ref["matched_stars"], 16)
        self.assertEqual({c["gaia_source_id"] for c in ref["controls"]}, {f"G{i}" for i in range(8,24)})
        self.assertEqual(ref["excluded"]["split_band_stars"], 1)
        self.assertEqual(v["verdict"], HOLD)
        json.dumps(v, allow_nan=False)

    def test_equal_scatter_counts_and_cannot_pass_single_band(self):
        rows = sample(19)
        for m in rows:
            m["control_fluxes"][0].update(m["forced"])
        v = analyse_variability(rows, CFG)
        r = verdict_series(v)["test"]["control_comparison"]
        self.assertEqual((r["exceedances"], r["adjusted_rank"], r["status"]), (1, .1, "FIELD_SCATTER"))
        self.assertEqual(v["verdict"], HOLD)

    def test_censored_and_invalid_points_do_not_create_negative_limits_or_duplicate_votes(self):
        rows = sample()
        rows[0]["forced"]["flux_sigma_ujy"] = -1
        rows[1]["forced"]["flux_ujy"] = math.inf
        rows[2]["forced"]["flux_sigma_ujy"] = float("nan")
        rows[3]["mjd"] = None
        rows[4]["forced"]["bandwidth_um"] = 0
        rows[5]["release"] = None
        rows.append(copy.deepcopy(rows[-1]))
        v = analyse_variability(rows, CFG)
        self.assertEqual(v["n_upper_limits"], 0)
        self.assertEqual(v["n_points_usable"], 3)
        self.assertEqual(v["light_curve"][-1]["reasons"], ["DUPLICATE_EXPOSURE"])
        json.dumps(v, allow_nan=False)

    def test_trend_gets_the_same_scale_exactly_once_and_includes_systematics(self):
        cfg = replace(CFG, temporal=replace(CFG.temporal, flux_systematic_fraction=.01))
        rows = sample(30, control_scatter=.14)
        v = analyse_variability(rows, cfg)
        d = v["series"][0]
        scale = d["test"]["error_scale_applied"]
        self.assertGreater(scale, 2)
        t = np.array([m["mjd"] for m in rows])
        x = (t - t.mean())/365.25
        f = np.array([m["forced"]["flux_ujy"] for m in rows])
        w = 1./(np.hypot(20., .01*f)*scale)**2
        sigma = 1./math.sqrt(np.sum(w*(x-np.average(x, weights=w))**2))
        self.assertAlmostEqual(d["trend"]["slope_sigma_ujy_per_yr"], sigma, places=8)
        ctl = [m["control_fluxes"][0] for m in rows]
        y = np.array([c["flux_ujy"] for c in ctl])
        w = 1./(np.hypot(15., .01*y)*scale)**2
        expected = np.sum(w*(y - np.average(y, weights=w))**2)/(len(y)-1)
        self.assertAlmostEqual(d["test"]["control_comparison"]["controls"][0]["reduced_chi2"], expected)

    def test_claim_rejects_legacy_or_inconsistent_references_without_rewriting_history(self):
        rows = sample()
        v = analyse_variability(rows, CFG)
        self.assertEqual(claim(evidence(v, rows))["claim_type"], "CONSISTENT_WITH")
        for key, value in (("matched_stars", 1000), ("adjusted_rank", 0.), ("tests", 0), ("obs_ids", [])):
            copyv = copy.deepcopy(v)
            verdict_series(copyv)["test"]["control_comparison"][key] = value
            self.assertEqual(claim(evidence(copyv, rows))["claim_type"], "INCONCLUSIVE")
        s = verdict_series(v)
        self.assertFalse(rank_supported(v, s, "Gaia DR3 G1"))
        s["test"].pop("control_comparison")
        v.pop("verdict_series_id")
        old = copy.deepcopy(v)
        self.assertEqual(claim(evidence(v, rows))["claim_type"], "INCONCLUSIVE")
        self.assertEqual(v, old)

    def test_identity_and_spherical_isolation_near_longitude_wrap(self):
        def star(sid,x,mag=13.):
            return Star(sid, x, 0., .01, .01, 0., 0., .1, .1, .1, .1, mag, 2016.)
        stars = [star("high",359.999), star("low",.001), star("own",.2), star("2",.3),
                 star("3",.4), star("Gaia DR3 2",.7), star("4",.5)]
        target = replace(ref_with(ra=0., dec=1.), catalogue="Gaia DR3", source_id="Gaia DR3 own")
        self.assertEqual([c.source_id for c in select_controls(stars, target)], ["3","4"])
        self.assertEqual(gaia_id("Gaia DR3 0002345678901234567"), "0002345678901234567")
        self.assertEqual(gaia_id(2.5e18), "")
        grid = [star(str(i), 40.0 + i*.02) for i in range(100)]
        self.assertEqual(len(select_controls(grid, target)), 64)
        self.assertEqual(select_controls(grid, target, cutout=(41.9,0.,.025))[0].source_id, "95")
