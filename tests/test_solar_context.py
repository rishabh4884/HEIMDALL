"""Ephemeris coverage and identification independent of network availability."""

import copy
import json
import unittest
from types import SimpleNamespace
from unittest.mock import Mock

import astropy.units as u
import numpy as np
from astropy.coordinates import SkyCoord

from heimdall.context import ServiceAnswer
from heimdall.context.small_bodies import (
    FieldQuery,
    Prediction,
    SmallBodyIdentifier,
    _sexagesimal,
    confirm_across_subjects,
    match_detections,
    parse_dec,
    parse_ra,
    parse_response,
    query_box,
    search_radius,
    subject_status,
)
from tests.helpers import make_det
from tests.test_context_and_intelligence import SB_DOC_EXAMPLE


class SolarFootprint(unittest.TestCase):
    def test_boundary_with_astropy_including_polar_fields_and_ra_wrap(self):
        for ra, dec, radius in [
            (0.0, 0.0, 0.07),
            (359.99999, 66.75, 0.088),
            (15.3, -71.86, 0.15),
            (13.5, 89.85, 0.12),
            (331.05, -56.80, 0.081),
        ]:
            box = query_box(ra, dec, radius)
            centre = SkyCoord(ra=ra * u.deg, dec=dec * u.deg)
            edge = centre.directional_offset_by(np.linspace(0, 360, 4097) * u.deg, radius * u.deg)
            x = parse_ra(box["fov-ra-center"].replace("-", ":"))
            y = parse_dec(box["fov-dec-center"].replace("-", " ", 1).replace("-", "'").replace("M", "-"))
            self.assertLessEqual(
                np.max(abs((edge.ra.deg - x + 180) % 360 - 180)), float(box["fov-ra-hwidth"])
            )
            self.assertLessEqual(np.max(abs(edge.dec.deg - y)), float(box["fov-dec-hwidth"]))
            if abs(dec) > 45:
                self.assertGreater(float(box["fov-ra-hwidth"]), 1.4 * radius)

    def test_no_pole_truncation_or_invalid_observer_lookups(self):
        service = Mock()
        sbi = SmallBodyIdentifier(service)
        for time, dec, state in [
            (61000.0, 89.99, (1, 2, 3)),
            (None, 0.0, (1, 2, 3)),
            (61000.0, 1.0, (1, 2)),
            (61000.0, -90.0, (1, 2, 3)),
        ]:
            q = sbi.field("a", time, 10.0, dec, 0.07, state)
            self.assertEqual(q.status, "FAILED")
            self.assertFalse(q.params)
        service.fetch.assert_not_called()

    def test_wire_coordinate_rounding(self):
        self.assertEqual(_sexagesimal(359.999999, True), "00-00-00.00")
        self.assertEqual(_sexagesimal(29.999999, True), "02-00-00.00")
        self.assertEqual(_sexagesimal(-9.99999999, False), "M10-00-00.00")
        self.assertEqual(_sexagesimal(-0.0, False), "00-00-00.00")
        for text in ["25:00:01", "00:60:00", "23:59:60", "-00:30:00", "NaN:0:0"]:
            with self.assertRaises(ValueError):
                parse_ra(text)
        for text in ["-90 00'01", "-41 61'03", "70 00'61", "45 22'13 corrupted"]:
            with self.assertRaises(ValueError):
                parse_dec(text)

    def test_cover_farthest_detection_and_full_match_gate(self):
        det = make_det("test", "a", 0.0, 0.12, sigma_arcsec=4.0)
        self.assertGreater(search_radius(0.0, 0.0, 0.04, [det], 0.4, 1.0, 0.9973), 0.12 + 12 / 3600)


class SolarReports(unittest.TestCase):
    def test_empty_second_pass_is_distinct_from_unverified_first_pass(self):
        doc = copy.deepcopy(SB_DOC_EXAMPLE)
        doc.pop("data_second_pass")
        doc.pop("fields_second")
        doc["n_second_pass"] = 0
        self.assertEqual(parse_response(json.dumps(doc).encode()), ([], "1.1"))
        for changes in (
            {"n_second_pass": None},
            {"n_second_pass": False},
            {"signature": {"version": "1.0"}},
            {"error": "timeout"},
            {"n_second_pass": 2},
            {"n_first_pass": 1},
            {"data_second_pass": [[]]},
            {"signature": {}},
            {"n_second_pass": -1},
        ):
            with self.assertRaises(ValueError):
                parse_response(json.dumps(doc | changes).encode())

    def test_cache_hit_does_not_bypass_validation_or_create_false_clearance(self):
        service = Mock()
        service.fetch.return_value = ServiceAnswer("COMPLETED", b"{}", True)
        q = SmallBodyIdentifier(service).field(
            "o", 61000.0, 120.0, -54.0, 0.03, (1.0, 2.0, 3.0, 4.0, None, 6.0)
        )
        self.assertEqual(q.status, "FAILED")
        self.assertEqual(len(q.params["xobs"].split(",")), 3)
        self.assertEqual(subject_status(["o"], [], {"o": q})["status"], "NOT_ASSESSABLE")
        self.assertEqual(subject_status([], [], {})["status"], "NOT_ASSESSABLE")

    def test_unknown_format_and_truncated_or_duplicated_rows(self):
        for mutation in ["count", "column", "duplicate", "coordinate", "name", "service"]:
            doc = copy.deepcopy(SB_DOC_EXAMPLE)
            row = doc["data_second_pass"][0]
            if mutation == "count":
                doc["n_second_pass"] = 2
            if mutation == "column":
                row.pop()
            if mutation == "duplicate":
                doc["n_second_pass"] = 2
                doc["data_second_pass"].append(row)
            if mutation == "coordinate":
                row[1] = "26:45:42.99"
            if mutation == "name":
                row[0] = " "
            if mutation == "service":
                doc["signature"]["source"] = "unrelated"
            with self.assertRaises(ValueError, msg=mutation):
                parse_response(json.dumps(doc).encode())

    def test_epoch_uniqueness_partial_matches_and_conflicting_assignments(self):
        query = {
            k: SimpleNamespace(status="COMPLETED", params={"vmag-lim": "20"})
            for k in ("aD1", "aD4", "b", "c")
        }

        def hit(obs, t):
            return {"name": "Example", "det_id": obs + "d", "obs_id": obs, "mjd": t}

        simultaneous = [hit("aD1", 61000.0), hit("aD4", 61000.0)]
        split = [hit("aD1", 61000.0), hit("aD4", 61000.1)]
        separate = [hit("aD1", 61000.0), hit("b", 61000.2)]
        for matches in (simultaneous, split, [hit("aD1", 61000.0), hit("b", 61000.0)]):
            result = subject_status([m["obs_id"] for m in matches], matches, query)
            self.assertEqual(result["status"], "PROBABLE_MATCH")
            self.assertEqual(confirm_across_subjects(result, matches)["status"], "PROBABLE_MATCH")
        self.assertEqual(subject_status(["aD1", "b"], separate, query)["status"], "CONFIRMED_MATCH")
        self.assertEqual(subject_status(["aD1", "b", "c"], separate, query)["status"], "PROBABLE_MATCH")
        competing = separate + [hit("b", 61000.2) | {"name": "Other"}]
        result = subject_status(["aD1", "b"], competing, query)
        self.assertTrue(result["ambiguous"])
        self.assertEqual(confirm_across_subjects(result, separate)["status"], "PROBABLE_MATCH")
        self.assertIn("V = 20", subject_status(["aD1", "b"], [], query)["reason"])

    def test_non_unique_peak_is_not_promoted_by_another_exposure(self):
        p = Prediction("Example", 22.0, 1.0, 18.0, None, "second")
        q = FieldQuery("o", "COMPLETED", "", False, {}, [p], "1.1")
        ds = [make_det("p", "o", 22.0, 1.0), make_det("q", "o", 22.0, 1.00001)]
        matches = match_detections(ds, q, 0.4, 1.0, 0.9973)
        self.assertTrue(all(m["ambiguous"] for m in matches))
        self.assertEqual(len(matches), 2)
        self.assertEqual(matches[0]["predicted_ra_deg"], 22.0)
        s = subject_status(["o"], matches[:1], {"o": q})
        self.assertEqual(
            confirm_across_subjects(s, matches + [matches[0] | {"obs_id": "s", "ambiguous": False}])[
                "status"
            ],
            "PROBABLE_MATCH",
        )
        q.status = "FAILED"
        self.assertFalse(match_detections(ds, q, 0.4, 1.0, 0.9973))
