"""Optical period search, source isolation, quality flags and offline replay."""

import dataclasses
import tempfile
import time
import unittest
from pathlib import Path

import numpy as np
from astropy.timeseries import LombScargle

from heimdall.api import Engine
from heimdall.config import load_settings
from heimdall.context import gaia_epochs as gaia
from heimdall.context import optical_time as ot
from heimdall.context.survey_match import position
from heimdall.data_access.http import HttpResponse
from heimdall.optical_history import OpticalHistory
from heimdall.server import Api, ApiError

ID = "1234567890123456789"
SOURCE = {"source_id": ID, "ra_deg": 120., "dec_deg": -3.}
POINT = position(120., -3.)
HEADER = (gaia.SOURCE_COLUMNS + ",dist\n").encode()
FIELD = HEADER + f"{ID},120,-3,11.3,VARIABLE,,,0\n".encode()


def epoch(i=0, **change):
    row = {"Source": ID, "RA_ICRS": "120", "DE_ICRS": "-3", "TransitID": str(40123456789012345+i), "NG": "8"}
    for b in gaia.BANDS:
        row.update({"Time"+b: str(1700+i*.1), b+"mag": "11.10", "F"+b: "1000", "e_F"+b: "20"})
    row.update(dict.fromkeys(gaia.FLAGS, "0"))
    row.update(change)
    return row


def table(*records):
    fields = sorted(gaia.REQUIRED)
    units = {k: "e-/s" if k.startswith(("F", "e_F")) else "d" if k.startswith("Time") else "mag" if k.endswith("mag") else " " for k in fields}
    data = ["#Name: I/355/epphot", "\t".join(fields), "\t".join(units[k] for k in fields), "\t".join("-" for _ in fields)]
    data.extend("\t".join(row[k] for k in fields) for row in records)
    return ("\n".join(data) + "\n").encode()


def series(t, y):
    return [{"time": float(x), "median_mag": float(z), "start": x-.1, "end": x+.1, "median_sigma_mag": .02} for x, z in zip(t, y)]


class ArchiveTests(unittest.TestCase):
    def test_identity_requires_exact_reference_even_at_zero_offset(self):
        r = gaia.cone(POINT, 3)
        self.assertFalse(gaia.parse_sources(HEADER, r, POINT)["sources"])
        self.assertEqual(gaia.parse_sources(FIELD, r, POINT)["sources"][0]["identity"], "SEPARATE_SOURCE")
        ref = POINT | {"catalogue": "Gaia DR3", "source_id": "Gaia DR3 " + ID, "reference_status": "RESOLVED"}
        candidate = gaia.parse_sources(FIELD, r, ref)["sources"][0]
        self.assertEqual(candidate["source_id"], ID)
        self.assertEqual(candidate["identity"], "SAVED_REFERENCE")
        ref["reference_status"] = "AMBIGUOUS"
        self.assertEqual(gaia.parse_sources(FIELD, r, ref)["sources"][0]["identity"], "POSSIBLE_REFERENCE")
        for bad in (FIELD.replace(b"120,", b"121,"), FIELD+FIELD[len(HEADER):], FIELD[:-1], b"<!doctype html>\n"):
            with self.assertRaises(ValueError):
                gaia.parse_sources(bad, r, POINT)

    def test_gaia_epoch_is_barycentric_and_crosses_meridian(self):
        ref = position(359.9999, 0) | {"mode": "PROPAGATED", "epoch_mjd": 57388.5 - 365.25,
                                       "pmra_mas_yr": 3600, "pmdec_mas_yr": 0, "parallax_mas": 500}
        self.assertAlmostEqual(gaia.cone(ref, 12)["ra_deg"], .0009, places=8)
        with self.assertRaises(ValueError):
            gaia.cone(POINT, 9)
        with self.assertRaises(ValueError):
            gaia.epochs_url("1&override=x")

    def test_flags_are_independent_and_observation_ids_stay_precise(self):
        rows = gaia.parse_epochs(table(epoch(2, FG="0", BPuFlag="1", RPrVFlag="1"), epoch(1, noisyFlag="1", BPrFlag="1"),
                                       epoch(0, NG="4", e_FBP="0", FRP="10")), SOURCE)
        self.assertEqual(rows[0]["transit_id"], "40123456789012345")
        self.assertIn("few_ccds", rows[0]["bands"]["G"]["reasons"])
        self.assertIn("low_snr", rows[0]["bands"]["RP"]["reasons"])
        self.assertIn("missing_flux_or_error", rows[0]["bands"]["BP"]["reasons"])
        self.assertIn("noisy_ccd_scatter", rows[1]["bands"]["G"]["reasons"])
        self.assertIn("photometry_pipeline", rows[1]["bands"]["BP"]["reasons"])
        self.assertTrue(rows[1]["bands"]["RP"]["accepted"])
        self.assertAlmostEqual(rows[1]["bands"]["RP"]["sigma_mag"], .02171472)
        self.assertIn("unavailable", rows[2]["bands"]["BP"]["reasons"])
        self.assertIn("variability_pipeline", rows[2]["bands"]["RP"]["reasons"])

    def test_never_accept_cross_source_duplicate_truncated_or_unrecognised_units(self):
        good = table(epoch())
        for bad in (table(), table(epoch(Source="123")), table(epoch(DE_ICRS="-2.9")), table(epoch(), epoch()),
                    table(epoch(RPrFlag="")), good.replace(b"e-/s", b"Jy"), good[:-3], good + b"#Warning: truncated\n",
                    good.replace(b"TimeBP", b"TimeDJ"), table(*(epoch(i) for i in range(1000)))):
            with self.assertRaises(ValueError):
                gaia.parse_epochs(bad, SOURCE)

    def test_transits_in_same_scanning_burst_cannot_inflate_visit_count(self):
        rows = gaia.parse_epochs(table(*(epoch(i) for i in range(35))), SOURCE)
        d = ot.analyse(rows)["bands"]["RP"]
        self.assertEqual(d["accepted"], 35)
        self.assertEqual(d["screen"]["n_visits"], 1)
        self.assertIsNone(d["screen"]["best"])


class OpticalScreenTests(unittest.TestCase):
    def setUp(self):
        rng = np.random.default_rng(105)
        self.t = np.sort(rng.choice(920, size=41, replace=False)).astype(float)
        self.y = 12 + .4*np.cos(2*np.pi*self.t/112.3) + rng.normal(0, .04, len(self.t))

    def test_grid_and_rank_one_deletions_agree_with_full_refits(self):
        t, y = self.t, self.y
        f = np.linspace(.003, .047, 70)
        u, v, _ = ot._basis(t, f)
        power = ot._powers(y, u, v)
        np.testing.assert_allclose(power, LombScargle(t, y).power(f, method="chi2"), atol=1e-11)
        k = np.argmax(power)
        count = 0
        for i in range(len(t)):
            keep = np.arange(len(t)) != i
            new = LombScargle(t[keep], y[keep]).power(f, method="chi2")
            count += int(abs(f[np.argmax(new)]-f[k]) <= .5/np.ptp(t))
        self.assertEqual(count, ot._stable_deletions(y, u, v, power, f, k, np.ptp(t)))

    def test_whitened_projection_agrees_with_covariance_least_squares(self):
        t, y = self.t, self.y
        c = .9*np.exp(-np.abs(t[:, None] - t)/84.) + .1*np.eye(len(t))
        root = np.linalg.cholesky(c)
        u, v, _ = ot._basis(t, np.array([1/112.]), root)
        z, w = np.linalg.solve(root, y), np.linalg.solve(root, np.ones_like(t))
        d = z - w * (w @ z)/(w @ w)
        model = np.column_stack((np.ones_like(t), np.sin(2*np.pi*t/112.), np.cos(2*np.pi*t/112.)))
        residual = np.linalg.lstsq(np.linalg.solve(root, model), z, rcond=None)[1][0]
        self.assertAlmostEqual(float(((u[0]@d)**2+(v[0]@d)**2)/(d@d)), 1 - residual/(d@d), places=11)

    def test_planted_period_survives_noise_models_and_calculation_is_repeatable(self):
        r = ot.screen(series(self.t, self.y))
        self.assertEqual(r["status"], "REVIEW")
        self.assertAlmostEqual(r["best"]["period_days"], 112.3, delta=1.5)
        self.assertGreaterEqual(r["adjusted_tail"], 3/(ot.DRAWS+1))
        self.assertEqual(r["stable_deletions"], len(self.t))
        self.assertEqual(len(r["correlated_trials"]), 3)
        self.assertEqual(r, ot.screen(series(self.t, self.y)))

    def test_sparse_flat_short_and_single_spike_cannot_be_promoted(self):
        self.assertIsNone(ot.screen(series(self.t[:12], self.y[:12]))["best"])
        self.assertIsNone(ot.screen(series(self.t, np.ones_like(self.y)))["best"])
        self.assertIsNone(ot.screen(series(self.t/10, self.y))["best"])
        spike = np.zeros_like(self.y)
        spike[4] = 1
        self.assertEqual(ot.screen(series(self.t, spike))["status"], "INCONCLUSIVE")


class OpticalApiTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.settings = load_settings(environ={"HEIMDALL_CACHE_DIR": str(root/"cache"), "HEIMDALL_STATE_DIR": str(root/"state")})
        self.calls = []

    def fake(self, method, url, *args):
        self.calls.append(url)
        return HttpResponse(200, FIELD if "tap-server" in url else table(epoch()))

    def test_local_replay_preserves_identity_and_rejects_a_different_field(self):
        opt = OpticalHistory(self.settings, transport=self.fake)
        self.assertEqual(opt.get(POINT)["status"], "NOT_REQUESTED")
        with self.assertRaises(ValueError):
            opt.get(POINT, source_id=ID, collect=True)
        self.assertFalse(self.calls)
        opt.get(POINT, collect=True)
        series = opt.get(POINT, source_id=ID, collect=True)
        self.assertEqual(series["status"], "COMPLETED")
        self.assertEqual(len(self.calls), 2)
        offline = OpticalHistory(dataclasses.replace(self.settings, offline=True))
        self.assertEqual(offline.get(POINT, source_id=ID)["record_sha256"], series["record_sha256"])
        self.assertEqual(offline.get(POINT, radius=12, collect=True)["status"], "OFFLINE_NOT_CACHED")
        with self.assertRaises(ValueError):
            offline.get(position(120, -2), source_id=ID)
        with self.assertRaises(ValueError):
            offline.get(POINT, source_id=str(int(ID)+1))
        path = opt.root / (series["key"] + ".json")
        path.write_text(path.read_text().replace("11.1", "9.7"))
        self.assertEqual(offline.get(POINT, source_id=ID)["status"], "NOT_REQUESTED")
        self.assertTrue(offline.get(POINT, source_id=ID, collect=True)["archive"]["from_cache"])

    def test_api_bounded_requests_require_an_explicit_source_and_exact_string(self):
        engine = Engine(settings=self.settings)
        self.addCleanup(engine.data_service().close)
        api = Api(engine)
        api.optical.transport = self.fake
        path = "/api/v1/optical-history"
        body = {"ra": 120, "dec": -3}
        for bad in ({"radius": 4}, {"source_id": int(ID)}, {"source_id": ID}, {"unknown": True}):
            with self.assertRaises(ApiError):
                api.handle("POST", path, {}, body | bad)
        self.assertFalse(self.calls)
        for request in (body, body | {"source_id": ID}):
            q = {k: [str(v)] for k, v in request.items()}
            self.assertEqual(api.handle("GET", path, q, None)[1]["status"], "NOT_REQUESTED")
            self.assertEqual(api.handle("POST", path, {}, request)[0], 202)
            for _ in range(150):
                code, data = api.handle("GET", path, q, None)
                if code == 200:
                    break
                time.sleep(.01)
            self.assertEqual(data["status"], "COMPLETED")
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(data["source"]["source_id"], ID)
