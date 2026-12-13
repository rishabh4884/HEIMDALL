"""No object names or challenge-specific priors enter the motion diagnostics."""
import copy
import json
import unittest
from dataclasses import replace

import numpy as np

from heimdall.targets.claims import build_claims
from heimdall.targets.hypotheses import build_moving
from heimdall.targets.motion import analyse_motion
from heimdall.targets.motion_checks import catalogue_check, linear_fit
from tests.test_targets import FLOOR, ref_with, sim_motion


def series(speed=4., predicted=4., shift=(0.,0.), **kwargs):
    rows = sim_motion(v_true=(speed,0.), v_cat=(predicted,0.), sigma=.1, **kwargs)
    for m in rows:
        dt = (m["mjd"] - 61100.)/365.25
        m["expected"].update(ra_deg=(359.9999+predicted*dt/3600.)%360., dec_deg=0.)
        m["corrected_offset_arcsec"] = (np.array(m["corrected_offset_arcsec"])+shift).tolist()
        m.update(release="test",pipeline_version="1")
    return rows


def reference(predicted=4.):
    return ref_with(pmra=predicted*1e3, pmdec=0., ra=359.9999, dec=0., epoch=2000.+(61100.-51544.5)/365.25)


def fit(rows, predicted=4., **kwargs):
    return analyse_motion(rows,reference(predicted),FLOOR,mjd_ref=61100.,**kwargs)


class MotionChecks(unittest.TestCase):
    def test_common_position_shift_does_not_become_a_new_velocity(self):
        rows = series(shift=(1.8,-1.))
        result = fit(rows)
        diagnostic = result["catalogue_check"]
        self.assertEqual(result["verdict"], "MOTION_WITH_CATALOGUE_OFFSET")
        self.assertEqual(diagnostic["status"], "POSITION_OFFSET")
        np.testing.assert_allclose(diagnostic["offset_arcsec"], [1.8,-1.], atol=.15)
        self.assertLess(diagnostic["drift_test"]["sigma_equivalent"],3.)
        self.assertAlmostEqual(sum(diagnostic[k]["statistic"] for k in ("offset_test","drift_test","remaining_scatter")),
                               diagnostic["absolute_track"]["statistic"], places=8)
        hyps,items,_ = build_moving("test",reference(),result,{})
        self.assertEqual(next(h for h in hyps if h["slug"]=="catalogue_motion")["status"],"CANNOT_EXCLUDE")
        self.assertEqual(next(h for h in hyps if h["slug"]=="registration_artifact")["status"],"CANNOT_EXCLUDE")
        self.assertEqual(next(e for e in items if e["name"]=="track_offset")["dependency_group"],"centroids")
        self.assertEqual(result["visit_check"]["n_retained"],4)
        before = copy.deepcopy(result)
        claim = build_claims({"investigation_id":"tinv:COORD-test:1234abcd","data_origin":"REAL",
                              "target":{"target_id":"COORD-test","category":"MOVING_OBJECT"},
                              "status":{"execution":"COMPLETED"}, "analyses":{"motion":result},
                              "hypotheses":hyps,"evidence":items})
        self.assertIn("track_mismatch",[p["problem"] for p in claim["evidence_paths"]])
        self.assertEqual(result,before)

    def test_real_drift_and_common_offset_can_coexist(self):
        r = fit(series(speed=7.,shift=(-.8,.3)))
        self.assertEqual(r["catalogue_check"]["status"],"RATE_DIFFERENCE")
        self.assertGreater(r["catalogue_check"]["drift_test"]["sigma_equivalent"],5.)
        self.assertAlmostEqual(r["catalogue_check"]["drift_arcsec_yr"][0],3.,delta=.4)
        self.assertEqual(r["verdict"],"MOTION_DETECTED_INCONSISTENT_WITH_CATALOGUE")

    def test_changing_detector_at_a_single_time_can_fabricate_apparent_motion(self):
        rows = series(speed=0,predicted=0,n_epochs=2,per_epoch=5)
        for m in rows[5:]:
            m.update(detector=5)
            m["corrected_offset_arcsec"][0] += 3
        v = fit(rows,0.)
        self.assertGreater(v["motion_detection_sigma"],5)
        self.assertEqual(v["instrument_check"]["status"],"CONFOUNDED")
        self.assertEqual(v["verdict"],"MOTION_NEEDS_REVIEW")
        self.assertEqual(v["visit_check"]["n_tested"],0)
        self.assertNotIn("speed_range_arcsec_yr",v["visit_check"])
        self.assertTrue(all(e["status"]=="TOO_SHORT" for e in v["visit_check"]["visits"]))

    def test_two_groups_with_real_baselines_distinguish_motion_from_an_instrument_step(self):
        for speed in [0.,6.]:
            rows = series(speed=speed,predicted=0.,n_epochs=6,per_epoch=3)
            for m in rows[9:]:
                m["pipeline_version"] = "2"
                m["corrected_offset_arcsec"][0] += 2.5
            r = fit(rows,0.)
            self.assertGreater(r["motion_detection_sigma"],5.)
            check = r["instrument_check"]
            self.assertEqual(check["status"],"RETAINED" if speed else "BELOW_THRESHOLD")
            self.assertAlmostEqual(check["velocity_arcsec_yr"][0],speed,delta=.6)
            if not speed:
                self.assertEqual(r["verdict"],"MOTION_NEEDS_REVIEW")

    def test_visit_is_withheld_as_a_unit_and_never_counted_as_independent_confirmation(self):
        rows = series(speed=0,predicted=0,n_epochs=5)
        for m in rows[-3:]:
            m["corrected_offset_arcsec"][0] += 4.
        r = fit(rows,0.)
        z = r["visit_check"]
        self.assertEqual((z["n_epochs"],z["n_tested"]),(5,5))
        self.assertEqual(z["largest_prediction_error_epoch"],4)
        self.assertIn(4,z["flagged_epochs"])
        self.assertLess(z["visits"][-1]["motion_sigma"],5)
        self.assertEqual(z["visits"][-1]["obs_ids"],[m["obs_id"] for m in rows[-3:]])
        self.assertEqual(z["visits"][-1]["withheld_dof"],6)
        self.assertEqual(r["verdict"],"MOTION_NEEDS_REVIEW")
        self.assertAlmostEqual(fit(rows[:-3],0.)["motion_detection_sigma"],z["visits"][-1]["motion_sigma"],places=8)
        self.assertEqual(fit(rows,0.,epoch_gap_days=200)["status"],"NOT_ASSESSABLE")

    def test_unlabelled_position_has_identical_sampling_and_instrument_checks_without_a_fake_catalogue(self):
        rows = series(speed=5.,predicted=0.)
        a = fit(rows,0.)
        ref = replace(reference(0.),status="COORDINATE_ONLY",source_id=None,pmra_mas_yr=None,pmdec_mas_yr=None)
        b = analyse_motion(rows,ref,FLOOR,mjd_ref=61100.)
        self.assertNotIn("catalogue_check",b)
        self.assertEqual(a["instrument_check"],b["instrument_check"])
        for row in a["visit_check"]["visits"]:
            row.pop("catalogue_sigma")
        self.assertEqual(a["visit_check"],b["visit_check"])
        self.assertTrue(all("linear_residual_arcsec" in p and "residual_arcsec" not in p for p in b["track"]))

    def test_bad_covariance_id_time_and_snr_are_excluded_without_poisoning_the_fit(self):
        rows=series()
        rows[0]["corrected_offset_cov_arcsec2"] = [[1,3],[3,1]]
        rows[1]["corrected_offset_cov_arcsec2"] = [[1,1],[1,1]]
        rows[2]["mjd"] = float("nan")
        rows[3]["centroid"]["snr"] = float("inf")
        rows[4]["corrected_offset_arcsec"] = [None,None]
        rows.append(copy.deepcopy(rows[-1]))
        r=fit(rows)
        self.assertEqual(len(r["excluded"]),7)
        self.assertEqual(r["n_usable"],6)
        json.dumps(r,allow_nan=False)

    def test_non_diagonal_covariances_and_uneven_time_sampling_match_explicit_gls(self):
        rng = np.random.default_rng(43287)
        t=np.array([-.49,-.2,.01,.04,.46,.93])
        covs=np.array([np.array([[.4,.07],[.07,.2]])*s for s in (1,3,.1,4,.08,.5)])
        prediction = np.column_stack([4*t+.4*np.sin(6*t),-.2*t+.4*np.cos(6*t)])
        y=prediction+rng.normal(0,.1,(6,2))
        fit,cov,cost=linear_fit(t,y,covs,True)
        design=np.kron(np.column_stack((np.ones(len(t)),t)),np.eye(2))
        weight=np.zeros((12,12))
        for i,c in enumerate(covs):
            weight[2*i:2*i+2,2*i:2*i+2]=np.linalg.inv(c)
        expect=np.linalg.inv(design.T @ weight @ design)
        np.testing.assert_allclose(cov,expect,atol=1e-12)
        np.testing.assert_allclose(fit,expect @ design.T @ weight @ y.ravel(),atol=1e-12)
        d=y.ravel()-design @ fit
        self.assertAlmostEqual(cost,d @ weight @ d)
        e=(y-prediction).ravel()
        diag=catalogue_check(t,y,prediction,covs,float(e @ weight @ e))
        np.testing.assert_allclose(diag["drift_arcsec_yr"],fit[2:]-linear_fit(t,prediction,covs,True)[0][2:],atol=1e-12)
