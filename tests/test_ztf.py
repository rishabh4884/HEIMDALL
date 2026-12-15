"""ZTF object/position checks, nightly summaries and out-of-year validation."""

from __future__ import annotations

import csv
import json
import tempfile
import time
import unittest
from dataclasses import replace
from io import StringIO
from pathlib import Path
from unittest.mock import patch

import numpy as np
from astropy.timeseries import LombScargle

from heimdall.api import Engine
from heimdall.config import load_settings
from heimdall.context import ztf
from heimdall.context import ztf_time as timing
from heimdall.context.survey_match import position, predict
from heimdall.data_access.http import HttpResponse
from heimdall.ground_history import GroundHistory
from heimdall.optical_history import OpticalHistory
from heimdall.server import Api, ApiError
from tests.test_optical_history import FIELD, ID, POINT, epoch, table


def row(i=0, **changes):
    mjd = 58500.0 + i
    return {
        "oid": "12345678901234567",
        "expid": str(88000001 + i),
        "filtercode": "zr",
        "field": "658",
        "ccdid": "0x3",
        "qid": "0x1",
        "catflags": "0",
        "ra": 120.0,
        "dec": -3.0,
        "mjd": mjd,
        "hjd": mjd + 2400000.504,
        "filefracday": "20190101002001",
        "mag": 15.8,
        "magerr": 0.02,
        "limitmag": 20,
        "magzp": 26.5,
        "magzprms": 0.019,
        "airmass": 1.2,
        "chi": 0.9,
        "sharp": 0.2,
        "programid": "1",
        "clrcoeff": 0.12,
        "clrcounc": 0.001,
        "exptime": 30,
    } | changes


def raw(*rows):
    out = StringIO()
    w = csv.DictWriter(out, fieldnames=sorted(ztf.COLUMNS))
    w.writeheader()
    w.writerows(rows)
    return out.getvalue().encode()


def inventory(*records):
    return (ztf.FIELDS + "\n" + "".join(f"{r}\n" for r in records)).encode()


ENTRY = "12345678901234567,120,-3,zr,658,3,1,2"


def series(period=133.75, years=7, n=29):
    rng = np.random.default_rng(773)
    t = np.sort(np.concatenate([rng.uniform(0, 205, n) + 365.25 * i for i in range(years)]))
    y = (
        15
        + 0.35 * np.sin(2 * np.pi * t / period)
        + 0.05 * np.cos(2 * np.pi * t / period)
        + rng.normal(0, 0.035, len(t))
    )
    return [{"hjd": float(time + 2458100.0), "mag": float(mag), "sigma": 0.035} for time, mag in zip(t, y)]


class Archive(unittest.TestCase):
    def test_inventory_constrains_identity_and_completeness(self):
        area = ztf.cone(POINT)
        objects = ztf.parse_objects(inventory(ENTRY), area)
        self.assertIn("ztf_objects_dr24", ztf.objects_url(area))
        self.assertIn("ID=12345678901234567&COLLECTION=ztf_dr24", ztf.ids_url(objects))
        self.assertEqual(len(ztf.verified_rows(raw(row(), row(1)), area, objects)), 2)
        for sample in (
            raw(),
            raw(row()),
            raw(row(), row(1), row(2)),
            raw(row(field="657"), row(1, field="657")),
            raw(row(), row(1, oid="1000")),
        ):
            with self.assertRaises(ValueError):
                ztf.verified_rows(sample, area, objects)
        for sample in (
            b"FAIL\n",
            inventory(ENTRY, ENTRY),
            inventory(ENTRY.replace("120", "122")),
            inventory(ENTRY.replace("zr", "XX")),
            inventory(ENTRY)[:-1],
            inventory(ENTRY + "1e3"),
        ):
            with self.assertRaises(ValueError):
                ztf.parse_objects(sample, area)

    def test_parallax_only_follows_the_same_adopted_source(self):
        source = {
            "ra_deg": 120.0,
            "dec_deg": -3.0,
            "source_id": ID,
            "pmra_mas_yr": -910.0,
            "pmdec_mas_yr": 257.0,
            "identity": "SAVED_REFERENCE",
        }
        ref = POINT | {"catalogue": "Gaia DR3", "source_id": "Gaia DR3 " + ID, "parallax_mas": 150.0}
        self.assertEqual(ztf.gaia_anchor(source, ref)["parallax_mas"], 150.0)
        self.assertIsNone(ztf.gaia_anchor(source | {"identity": "SEPARATE_SOURCE"}, ref)["parallax_mas"])
        self.assertIsNone(ztf.gaia_anchor(source, ref | {"source_id": "123"})["parallax_mas"])

    def test_pinned_release_identifiers_and_failures(self):
        area = ztf.cone(POINT)
        self.assertIn("COLLECTION=ztf_dr24", ztf.query_url(area))
        self.assertEqual(ztf.parse(raw(), area), [])
        first = ztf.parse(raw(row()), area)[0]
        self.assertEqual(first["oid"], "12345678901234567")
        self.assertEqual(first["ccdid"], 3)
        for broken in [
            b"",
            b"invalid\n",
            b"<html>no data</html>\n",
            raw(row())[:-2],
            raw(row(), row()),
            raw(row(ra=121.0)),
            raw(row(filtercode="ri")),
            raw(row(mjd=59000)),
            raw(row(ccdid="0x15")),
            raw(row(), row(1, filtercode="zg")),
            raw(row(oid="12.345")),
            raw(row(catflags=-1)),
            raw(row(dec="NaN")),
            raw(row()) + b"empty\n",
        ]:
            with self.assertRaises(ValueError):
                ztf.parse(broken, area)
        with patch.object(ztf, "MAX_ROWS", 1), self.assertRaises(ValueError):
            ztf.parse(raw(row(), row(1)), area)
        with patch.object(ztf, "MAX_BYTES", 5), self.assertRaises(ValueError):
            ztf.parse(raw(row()), area)

    def test_unrelated_sources_and_same_frame_conflict_never_merge(self):
        records = [
            row(oid="11"),
            row(oid="22", ra=120.00015),
            row(1, oid="11"),
            row(2, oid="33", ra=120.00072),
        ]
        groups = ztf.associate(ztf.parse(raw(*records), ztf.cone(POINT)), POINT)
        self.assertEqual([r["n_accepted"] for r in groups], [1, 0, 0])
        self.assertEqual([r["status"] for r in groups], ["CONFLICT", "CONFLICT", "OFFSET"])
        self.assertIn("COMPETING_DETECTIONS", groups[0]["rows"][0]["reasons"])
        self.assertEqual(groups[0]["rows"][0]["competitors"], ["22"])
        self.assertIn("POSITION", groups[2]["reasons"])
        self.assertEqual(len(timing.analyse(groups, None)["series"]), 3)

    def test_all_flags_retained_and_a_bad_night_is_not_used(self):
        a = row(4, catflags=32769, magerr="NaN", mag=11, limitmag=11.3, chi=7, magzprms=0.3, airmass=3)
        records = [a, row(), row(1, mjd=58500.04, hjd=2458500.54, mag=16), row(2)]
        group = ztf.associate(ztf.parse(raw(*records), ztf.cone(POINT)), POINT)[0]
        self.assertEqual(group["n_accepted"], 3)
        self.assertEqual(len(group["reasons"]), 8)
        self.assertEqual(group["rows"][-1]["catflags"], 32769)
        ns = timing.nights(group["rows"])
        self.assertEqual(len(ns), 2)
        self.assertAlmostEqual(ns[0]["mag"], 15.9)
        self.assertGreater(ns[0]["sigma"], 0.14)
        self.assertEqual(ns[-1]["sigma"], 0.03)

    def test_proper_motion_wraps_across_ra_zero_then_each_epoch_is_checked(self):
        s = {
            "ra_deg": 359.9995,
            "dec_deg": 70.0,
            "pmra_mas_yr": 1200,
            "pmdec_mas_yr": 70,
            "source_id": ID,
            "identity": "SEPARATE_SOURCE",
        }
        ref = ztf.gaia_anchor(s)
        region = ztf.cone(ref)
        self.assertLess(region["ra_deg"], 0.1)
        self.assertGreater(region["radius_arcsec"], 3)
        a, d = predict(ref, [58500, 60500])
        records = [row(0, ra=a[0], dec=d[0]), row(2000, ra=a[1], dec=d[1])]
        result = ztf.associate(ztf.parse(raw(*records), region), ref)[0]
        self.assertEqual(result["n_close"], 2)
        self.assertLess(result["median_arcsec"], 1.0e-5)
        with self.assertRaises(ValueError):
            ztf.cone(ref | {"pmra_mas_yr": 25000.0})
        self.assertEqual(ztf.cone(POINT | {"epoch_mjd": None})["radius_arcsec"], 3)


class IndependentTest(unittest.TestCase):
    def test_phase_gap_wraps_and_only_failed_rows_explain_the_gap(self):
        test = {"phase_origin_hjd": 0, "period_days": 100, "blocks": [{"indices": [1, 2]}]}
        samples = [{"hjd": 0}, {"hjd": 20}, {"hjd": 40}]
        rows = [
            {
                "hjd": h,
                "mjd": h,
                "expid": str(h),
                "reasons": (["BRIGHT_LIMIT", "BAD_EPOCH"] if h > 40 else []),
            }
            for h in (0, 20, 40, 75, 80)
        ]
        out = timing.phase_coverage(rows, samples, test)
        self.assertTrue(out["wraps"])
        self.assertAlmostEqual(out["width"], 0.8)
        self.assertAlmostEqual(out["to_phase"], 0.2)
        self.assertEqual(out["exposures"], ["0", "75", "80"])
        self.assertEqual(out["n_short_year_nights"], 1)
        self.assertEqual(out["n_excluded"], 2)
        self.assertEqual(sum(b["used"] for b in out["bins"]), 2)
        self.assertEqual(sum(b["exposures"] for b in out["bins"]), 5)
        self.assertIn("sparsely", out["next_check"])
        test["blocks"][0]["indices"] = [0, 1, 2]
        out = timing.phase_coverage(rows, samples, test)
        self.assertEqual(out["exposures"], ["75", "80"])
        self.assertEqual(out["reasons"], {"BRIGHT_LIMIT": 2, "BAD_EPOCH": 2})
        self.assertIn("13 mag", out["next_check"])
        self.assertIn("no catalogue", timing.phase_coverage(rows[:3], samples, test)["next_check"])
        self.assertIsNone(timing.phase_coverage(rows, samples, None))

    def setUp(self):
        self.proposal = {"period_days": 133.75, "status": "REVIEW", "source_id": ID, "band": "RP"}

    def fit(self, ns, **kwargs):
        return timing.transfer(
            ns, self.proposal, kwargs.get("family", 2), kwargs.get("association", "POSITION_ONLY"), draws=999
        )

    def test_exploratory_search_matches_astropy(self):
        ns = series()
        t, y = (np.array([r[k] for r in ns]) for k in ("hjd", "mag"))
        out = timing.periodogram(t, y)
        ref = LombScargle(t, y, fit_mean=True, normalization="standard").power(
            out["frequency_per_day"], method="cython"
        )
        np.testing.assert_allclose(out["power"], ref, atol=2e-8)
        self.assertAlmostEqual(out["peaks"][0]["period_days"], 133.75, delta=1)
        self.assertIsNone(timing.periodogram(t, y * 0))
        self.assertIsNone(timing.periodogram(t[:7], y[:7]))

    def test_predictions_match_independent_weighted_fit_excluding_each_whole_block(self):
        ns = series()
        result = self.fit(ns)
        self.assertEqual(result["status"], "CHECK_AGREEMENT")
        self.assertEqual(result, self.fit(ns))
        t, y = (np.array([r[k] for r in ns]) for k in ("hjd", "mag"))
        mat = []
        for b in result["blocks"]:
            i = b["indices"]
            angle = (t[i] - t[0]) * 2 * np.pi / self.proposal["period_days"]
            y0 = np.column_stack([np.cos(angle), np.sin(angle), y[i]])
            x0 = np.column_stack([np.ones(len(i)), t[i] - t[i].mean()])
            mat.append(y0 - x0 @ np.linalg.lstsq(x0, y0, rcond=None)[0])
        error, baseline = [], []
        for j, b in enumerate(result["blocks"]):
            training = np.vstack([x / np.sqrt(len(x)) for i, x in enumerate(mat) if i != j])
            beta = np.linalg.lstsq(training[:, :2], training[:, 2], rcond=None)[0]
            prediction = mat[j][:, :2] @ beta
            np.testing.assert_allclose(b["predicted_mag"], prediction, atol=1.0e-9)
            error.append(np.mean((prediction - mat[j][:, 2]) ** 2))
            baseline.append(np.mean(mat[j][:, 2] ** 2))
        self.assertAlmostEqual(result["relative_gain"], 1 - np.sum(error) / np.sum(baseline), places=10)
        self.assertGreater(result["relative_gain"], 0.9)
        self.assertEqual(result["adjusted_tail"], 0.002)

    def test_cautions_for_original_conflict_cadence_or_no_sampling(self):
        ns = series()
        self.assertIsNone(timing.transfer(ns, None, 1, "POSITION_ONLY"))
        self.assertEqual(self.fit(ns[:20])["status"], "LIMITED")
        self.assertEqual(self.fit(series(years=3))["status"], "LIMITED")
        self.assertEqual(self.fit([s | {"mag": 14.0} for s in ns])["status"], "LIMITED")
        self.assertEqual(self.fit(ns, association="CONFLICT")["status"], "INCONCLUSIVE")
        self.assertEqual(self.fit(series(period=77))["status"], "INCONCLUSIVE")
        self.proposal["period_days"] = 365.25
        self.assertIn("harmonic", " ".join(self.fit(series(period=365.25))["cautions"]))
        self.proposal.update(period_days=127.0)
        alias = self.fit(series(period=127.0))
        self.assertGreater(alias["relative_gain"], 0.9)
        self.assertEqual(alias["status"], "INCONCLUSIVE")
        self.assertIn("harmonic", " ".join(alias["cautions"]))
        self.proposal.update(period_days=133.75, status="MODEL_SENSITIVE")
        self.assertEqual(self.fit(ns)["status"], "INCONCLUSIVE")
        self.proposal.update(period_days=0)
        with self.assertRaises(ValueError):
            self.fit(ns)


class GroundAPI(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cfg = load_settings(
            environ={
                "HEIMDALL_CACHE_DIR": str(Path(tmp.name) / "cache"),
                "HEIMDALL_STATE_DIR": str(Path(tmp.name) / "state"),
            }
        )
        self.calls = []

    def transport(self, method, url, *args):
        self.calls.append(url)
        if "ztf_objects_dr24" in url:
            return HttpResponse(200, inventory(ENTRY))
        return HttpResponse(200, raw(row(), row(2)))

    def test_empty_field_is_distinct_from_timeout_or_missing_exposures(self):
        def make_response(method, url, *args):
            if "ztf_objects_dr24" in url:
                return self.transport(method, url, *args)
            return HttpResponse(200, raw(row()))

        result = GroundHistory(self.cfg, transport=make_response).get(POINT, collect=True)
        self.assertEqual(result["status"], "FAILED")
        self.assertEqual(result["archive"]["n_expected"], 2)
        self.assertIn("counts disagree", result["reason"])
        self.assertNotIn("series", result)
        empty = GroundHistory(self.cfg, transport=lambda *a: HttpResponse(200, inventory()))
        result = empty.get(position(122.0, -4.0), collect=True)
        self.assertEqual(result["status"], "COMPLETED")
        self.assertEqual(result["n_rows"], 0)
        self.assertEqual(result["archive"]["n_objects"], 0)
        self.assertIn("Gaia", result["next_check"])

    def test_read_never_collects_and_saved_replay_verifies_integrity(self):
        service = GroundHistory(self.cfg, transport=self.transport)
        self.assertEqual(service.get(POINT)["status"], "NOT_REQUESTED")
        self.assertEqual(len(self.calls), 0)
        result = service.get(POINT, collect=True)
        self.assertEqual(result["n_rows"], 2)
        self.assertEqual(len(self.calls), 2)
        again = GroundHistory(replace(self.cfg, offline=True))
        self.assertEqual(again.get(POINT)["record_sha256"], result["record_sha256"])
        path = service.root / (result["key"] + ".json")
        path.write_text(path.read_text().replace('"n_accepted":2', '"n_accepted":8'))
        self.assertEqual(again.get(POINT)["status"], "NOT_REQUESTED")
        self.assertTrue(again.get(POINT, collect=True)["archive"]["from_cache"])
        self.assertEqual(again.get(position(120, 65), collect=True)["status"], "OFFLINE_NOT_CACHED")
        self.assertFalse("n_rows" in again.get(position(120, 65)))

    def test_source_must_belong_to_verified_local_gaia_field(self):
        optical = OpticalHistory(
            self.cfg,
            transport=lambda method, url, *a: HttpResponse(
                200, FIELD if "tap-server" in url else table(epoch())
            ),
        )
        service = GroundHistory(self.cfg, optical=optical, transport=self.transport)
        with self.assertRaises(ValueError):
            service.get(POINT, source_id=ID, collect=True)
        optical.get(POINT, collect=True)
        with self.assertRaises(ValueError):
            service.get(POINT, source_id=ID, collect=True)
        optical.get(POINT, source_id=ID, collect=True)
        result = service.get(POINT, source_id=ID, collect=True)
        self.assertEqual(result["gaia"]["source"]["source_id"], ID)
        self.assertIsNone(result["proposal"])
        self.assertEqual(result["subject"]["reference_status"], "SEPARATE_SOURCE")
        self.assertEqual(len(self.calls), 2)
        with self.assertRaises(ValueError):
            service.get(POINT, source_id="998877")
        fixed = service.get(POINT, collect=True)
        self.assertNotEqual(fixed["key"], result["key"])

    def test_wait_budget_applies_to_measurements_only_and_does_not_change_identity(self):
        budgets = []

        def transport(method, url, data, headers, timeout):
            budgets.append(timeout)
            return self.transport(method, url)

        service = GroundHistory(replace(self.cfg, request_timeout_s=12.0), transport=transport)
        key = service.get(POINT)["key"]
        with self.assertRaises(ValueError):
            service.get(POINT, long_wait=True)
        answer = service.get(POINT, collect=True, long_wait=True)
        self.assertEqual(answer["key"], key)
        self.assertNotIn("long_wait", answer)
        self.assertEqual(budgets, [12.0, ztf.LONG_WAIT])
        self.assertEqual(service.get(POINT)["status"], "COMPLETED")
        api = Api(Engine(settings=self.cfg))
        for v in ("true", 12, {}, None):
            with self.assertRaises(ApiError):
                api.handle("POST", "/api/v1/ground-history", {}, {"ra": 120, "dec": -3, "long_wait": v})

    def test_api_contract_and_non_scientific_failures(self):
        api = Api(Engine(settings=self.cfg))
        api.ground.transport = self.transport
        route = "/api/v1/ground-history"
        q = {"ra": ["120"], "dec": ["-3"]}
        self.assertEqual(api.handle("GET", route, q, None)[1]["status"], "NOT_REQUESTED")
        for bad in (
            q | {"ra": ["1", "2"]},
            q | {"radius": ["12"]},
            q | {"oid": ["3"]},
            q | {"source_id": [ID]},
        ):
            with self.assertRaises(ApiError):
                api.handle("GET", route, bad, None)
        self.assertEqual(self.calls, [])
        code, _ = api.handle("POST", route, {}, {"ra": 120, "dec": -3})
        self.assertEqual(code, 202)
        deadline = time.monotonic() + 3
        while (body := api.handle("GET", route, q, None)[1])[
            "status"
        ] == "COLLECTING" and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertEqual(body["n_accepted"], 2)
        json.dumps(body, allow_nan=False)
        failed = GroundHistory(self.cfg, transport=lambda *a: HttpResponse(200, b"no\n"))
        r = failed.get(position(105, 15), collect=True)
        self.assertEqual(r["status"], "FAILED")
        self.assertNotIn("series", r)
