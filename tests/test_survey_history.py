"""Deterministic archive responses and sky positions. No network in this suite."""
import dataclasses
import tempfile
import threading
import time
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import numpy as np

from heimdall.api import Engine
from heimdall.config import load_settings
from heimdall.context.survey_archive import COLUMNS, parse_table
from heimdall.context.survey_match import anchor, match, position, predict, search_cone
from heimdall.context.survey_time import summarise
from heimdall.data_access.http import HttpResponse, TransportTimeout
from heimdall.engine.skygeom import angular_separation_deg
from heimdall.server import Api, ApiError
from heimdall.survey_history import SurveyHistory
from heimdall.targets.astrometry import ReferenceAstrometry


def source(i=0, **kw):
    return dict(id=f"ID{i}", source_id=f"ID{i}", ra=120., dec=3., mjd=57000.+i/12, scan_id=f"{i:05}a", frame_num="12", w1mpro="11",
                w1sigmpro=".023", w1snr="44.1", w1sat="0", w1rchi2="1.1", w2mpro="10", w2sigmpro=".02", w2snr="50", w2sat="0",
                w2rchi2=".9", ph_qual="AA", cc_flags="0000", qual_frame="10", qi_fact=".9", saa_sep="5", moon_masked="00", nb="1", na="0") | kw


def psc():
    return dict(designation="12345678+1111111", ra=120., dec=3., jdate=2451545., j_m=12.5, h_m=12., k_m=11.5, j_msigcom=.03, h_msigcom=.03,
                k_msigcom=.04, ph_qual="AAA", cc_flg="000", rd_flg="221", bl_flg="111", gal_contam=0, mp_flg=0)


def ipac(catalogue, rows):
    columns = COLUMNS[catalogue].split(",")
    header = "|" + "|".join(k.rjust(24) for k in columns) + "|"
    body = [" " + " ".join(str(row.get(k, "null")).rjust(24) for k in columns) + " " for row in rows]
    return "\n".join([f"\\RowsRetrieved = {len(rows)}", header, *body]).encode()


class ArchiveTests(unittest.TestCase):
    def test_fixed_width_flags_nulls_and_julian_date(self):
        row, = parse_table(ipac("neowise", [source(w1sat="null")]), "neowise")
        self.assertIsNone(row["w1sat"])
        self.assertEqual(row["cc_flags"], "0000")
        mass = parse_table(ipac("2mass", [psc()]), "2mass")
        self.assertEqual(mass[0]["mjd"], 51544.5)
        self.assertEqual(mass[0]["id"], "12345678+1111111")
        result = match(position(120, 3), "2mass", mass)
        colour = summarise("2mass", result)["colour"]
        self.assertAlmostEqual(colour["j_minus_ks_mag"], 1.)
        self.assertAlmostEqual(colour["sigma_independent_mag"], .05)
        self.assertEqual(parse_table(ipac("neowise", []), "neowise"), [])

    def test_bad_responses_cannot_turn_into_non_detections(self):
        valid = ipac("neowise", [source()])
        for bad in (b"<html>error</html>", valid[:-22], valid.replace(b"RowsRetrieved = 1", b"RowsRetrieved = 0"),
                    valid.replace(b"cc_flags", b"bad_name"), ipac("neowise", [source(), source()]), ipac("neowise", [source(ra="nan")])):
            with self.assertRaises(ValueError):
                parse_table(bad, "neowise")

    def test_query_tracks_the_sky_at_observation_time_even_at_a_seam(self):
        ref = ReferenceAstrometry("object", "Gaia DR3", "RESOLVED", ra_deg=359.9998, dec_deg=-47.1, epoch_jyear=2016., epoch_mjd=57388.5,
                                  pmra_mas_yr=3785, pmdec_mas_yr=-2100, parallax_mas=342)
        a = anchor({"reference": ref.to_dict(), "investigation_id": "target"})
        dates = [51000, 57000, 58800, 60000]
        ra, dec = predict(a, dates)
        for i, date in enumerate(dates):
            direct = ref.at_mjd(date)
            self.assertLess(angular_separation_deg(ra[i], dec[i], direct.ra_deg, direct.dec_deg) * 3600., .003)
        self.assertLess(ra[-1], 1)
        track = [source(i, mjd=dates[i], ra=ra[i], dec=dec[i]) for i in range(1, len(dates))]
        self.assertEqual(match(a, "neowise", track)["n_usable_frames"], 3)
        self.assertEqual(match(position(359.9998, -47.1), "neowise", track)["n_usable_frames"], 0)
        cone = search_cone(a, "neowise")
        self.assertGreater(cone["radius_arcsec"], 20)
        near_pole = a | {"dec_deg": 89.99995}
        x, y = predict(near_pole, dates)
        self.assertTrue(np.all(np.isfinite(x)) and np.all(np.abs(y) <= 90))
        with self.assertRaises(ValueError):
            search_cone(a | {"pmra_mas_yr": 50000}, "neowise")

    def test_band_specific_upper_limits_artifacts_saturation_and_confusion(self):
        a = position(120., 3.)
        for opts, reason in [({"ph_qual": "UA"}, "upper_limit"), ({"moon_masked": "10"}, "moon_mask"), ({"w1sat": None}, "saturation_or_unknown"),
                             ({"cc_flags": "H000"}, "artifact"), ({"w1rchi2": 7}, "profile_fit"), ({"w1sigmpro": -1}, "missing_photometry")]:
            bands = match(a, "neowise", [source(**opts)])["matches"][0]["bands"]
            self.assertIn(reason, bands["W1"]["reasons"])
            self.assertTrue(bands["W2"]["accepted"])
        rows = [source(0), source(1, scan_id="00000a", ra=120.0009)]
        result = match(a, "neowise", rows)
        self.assertEqual(result["association"], "QUALITY_LIMITED")
        self.assertEqual(result["matches"][0]["competing_ids"], ["ID1"])
        outside = match(a, "neowise", [source(ra=121.)])
        self.assertEqual(outside["association"], "NO_POSITIONAL_MATCH")

    def test_recover_paired_change_and_refuse_an_outlier_an_upper_limit_or_two_visits(self):
        def measure(rows):
            return summarise("neowise", match(position(120., 3.), "neowise", rows))
        stable = [source(i, mjd=57000 + 180 * (i // 7) + (i % 7) / 15.) for i in range(4*7)]
        stable[0]["w1mpro"] = 5.
        stable[1]["ph_qual"] = "UA"
        self.assertEqual(measure(stable[:14])["screen"]["status"], "INSUFFICIENT_VISITS")
        self.assertEqual(measure(stable)["screen"]["status"], "NO_SCREEN_FLAG")
        for row in stable[14:21]:
            row.update(w1mpro=10.5, w2mpro=9.6)
        out = measure(stable[::-1])
        self.assertEqual(len(out["visits"]), 4)
        self.assertEqual(out["screen"]["status"], "REVIEW")
        self.assertEqual(out["screen"]["pair_count"], 12)
        self.assertAlmostEqual(out["screen"]["same_direction"]["W1"]["delta_mag"], -.5)
        for row in stable[14:21]:
            row.update(w2mpro=10.4)
        self.assertIsNone(measure(stable)["screen"]["same_direction"])

    def test_synthetic_refusal_and_fixed_coordinate_fallback(self):
        with self.assertRaises(ValueError):
            anchor({"data_origin": "SYNTHETIC"})
        a = anchor({"target": {"seed_ra_deg": 210.123456, "seed_dec_deg": -41.2}, "reference": {"status": "UNRESOLVED"}})
        self.assertEqual(a["mode"], "FIXED_POSITION")
        self.assertEqual(a["ra_deg"], 210.123456)

    def test_unknown_position_retains_separate_repeated_neighbours_without_promoting_them(self):
        a = position(359.998, 0)
        self.assertEqual(search_cone(a, "neowise")["radius_arcsec"], 30)
        rows = [source(i, ra=.001 + .00001 * (i % 3), dec=0., mjd=57000. + (i // 4) * 180 + i/12) for i in range(12)]
        out = match(a, "neowise", rows)
        self.assertEqual(out["association"], "NO_POSITIONAL_MATCH")
        other, = out["other_positions"]
        self.assertEqual(other["n_frames"], 12)
        self.assertAlmostEqual(other["distance_from_cone_centre_arcsec"], 10.836, places=2)
        self.assertEqual(match(a, "neowise", rows[:8])["other_positions"], [])
        self.assertFalse(match(a, "neowise", [r | {"cc_flags": "HH00"} for r in rows])["other_positions"])


class HistoryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.settings = load_settings(environ={"HEIMDALL_CACHE_DIR": str(self.root / "cache"), "HEIMDALL_STATE_DIR": str(self.root / "state")})
        self.calls = []
        self.a = position(120., 3.)

    def fake(self, method, url, data, headers, timeout):
        self.assertEqual(method, "GET")
        params = parse_qs(urlsplit(url).query)
        self.assertEqual(params["radunits"], ["arcsec"])
        cat = "2mass" if params["catalog"] == ["fp_psc"] else "neowise"
        self.calls.append(cat)
        return HttpResponse(200, ipac(cat, [psc()] if cat == "2mass" else [source()]))

    def test_saved_integrity_and_offline_replay(self):
        service = SurveyHistory(self.settings, transport=self.fake)
        self.assertEqual(service.get(self.a)["status"], "NOT_REQUESTED")
        self.assertEqual(self.calls, [])
        report = service.get(self.a, collect=True)
        self.assertEqual(report["status"], "COMPLETED")
        self.assertEqual(self.calls, ["2mass", "neowise"])
        offline = SurveyHistory(dataclasses.replace(self.settings, offline=True))
        record = offline.get(self.a)
        self.assertEqual(record["record_sha256"], report["record_sha256"])
        self.assertGreater(record["interpretation"]["span_days"], 5000)
        file = next(offline.root.glob("*.json"))
        file.write_text(file.read_text().replace("MATCHED", "MISLEADING"))
        self.assertEqual(offline.get(self.a)["status"], "NOT_REQUESTED")
        replay = offline.get(self.a, collect=True)
        self.assertTrue(all(c["from_cache"] for c in replay["catalogues"].values()))
        other = offline.get(position(120., 3.000001), collect=True)
        self.assertEqual(other["status"], "UNAVAILABLE")
        self.assertEqual(other["catalogues"]["2mass"]["status"], "OFFLINE_NOT_CACHED")

    def test_error_is_not_cached_and_only_the_missing_catalogue_retries(self):
        def unavailable(method, url, *args):
            if "neowiser" in url:
                raise TransportTimeout()
            return self.fake(method, url, *args)
        history = SurveyHistory(self.settings, transport=unavailable)
        partial = history.get(self.a, collect=True)
        self.assertEqual(partial["status"], "PARTIAL")
        self.assertNotIn("association", partial["catalogues"]["neowise"])
        history.transport = self.fake
        done = history.get(self.a, collect=True)
        self.assertEqual(done["status"], "COMPLETED")
        self.assertEqual(self.calls, ["2mass", "neowise"])

    def test_api_explicit_request_deduplicates_background_work_and_guards_coordinates(self):
        hold = threading.Event()
        self.addCleanup(hold.set)
        def paused(*args):
            hold.wait(4)
            return self.fake(*args)
        engine = Engine(settings=self.settings)
        self.addCleanup(engine.data_service().close)
        api = Api(engine)
        api.histories.transport = paused
        path = "/api/v1/survey-history"
        q = {"ra": ["120"], "dec": ["3"]}
        self.assertEqual(api.handle("GET", path, q, None)[1]["status"], "NOT_REQUESTED")
        for bad in [{}, {"ra": 4}, {"ra": True, "dec": 1}, {"ra": 121, "dec": "nan"}, {"ra": 4, "dec": 5, "version": "x"}]:
            with self.assertRaises(ApiError):
                api.handle("POST", path, {}, bad)
        self.assertEqual(self.calls, [])
        for _ in range(2):
            code, status = api.handle("POST", path, {}, {"ra": 120., "dec": 3.})
            self.assertEqual(code, 202)
        hold.set()
        for _ in range(300):
            code, status = api.handle("GET", path, q, None)
            if code == 200:
                break
            time.sleep(.01)
        self.assertEqual(status["status"], "COMPLETED")
        self.assertEqual(self.calls, ["2mass", "neowise"])
