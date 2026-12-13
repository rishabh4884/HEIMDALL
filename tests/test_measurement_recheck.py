"""Analysis branches preserve the original acquisition and never advance latest pointers."""
import dataclasses
import json
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from heimdall.api import Engine
from heimdall.config import load_settings
from heimdall.contracts import HeimdallError
from heimdall.pipeline.results import canonical_hash
from heimdall.report import build_report, render_markdown
from heimdall.server import Api, ApiError
from heimdall.targets.investigate import TARGET_SCHEMA
from heimdall.targets.recheck import recheck_measurements
from heimdall.targets.registry import TargetSpec
from tests.test_targets import ref_with, series_measurements


class MeasurementRecheckTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.engine = Engine(settings=load_settings(environ={"HEIMDALL_OFFLINE":"1", "HEIMDALL_STATE_DIR":tmp.name,
                                                            "HEIMDALL_CACHE_DIR":str(self.root/"cache")}))
        self.api = Api(self.engine)
        self.addCleanup(self.api.svc.close)
        spec = TargetSpec.from_coordinates(12.3456789,-23.4,category="VARIABLE_STAR")
        self.folder = self.root/"targets"/spec.target_id
        self.folder.mkdir(parents=True,exist_ok=True)
        self.pin=f"tinv:{spec.target_id}:2112abcd"
        self.path="/api/v1/investigations/"+self.pin+"/recheck"
        ref=dataclasses.replace(ref_with(ra=spec.seed_ra_deg,dec=spec.seed_dec_deg),status="COORDINATE_ONLY",target_id=spec.target_id,
                                source_id=None,pmra_mas_yr=None,pmdec_mas_yr=None)
        self.doc={"schema":TARGET_SCHEMA,"target":spec.to_dict(),"investigation_id":self.pin,
                  "reference":dataclasses.asdict(ref),"config_hash":"previous",
                  "status":{"execution":"PARTIAL"},"data_origin":"SYNTHETIC","created_at":"2026-12-01",
                  "measurements":series_measurements([2000,3500,2000,3600,2100],n_controls=12),
                  "products":[],"coverage":{"n_measured":10},"controls_selected":[{"gaia_source_id":"G0"}],
                  "analyses":{"variability":{"method_version":"old","verdict":"VARIABILITY_DETECTED"}},
                  "blind_pipeline":{"status":"FAILED"},"supersedes":{"investigation_id":"earlier"}}
        self.original=self.folder/"2112abcd.json"
        self.original.write_text(json.dumps(self.doc))
        self.doc = json.loads(self.original.read_text())
        for name in ("latest.json","latest_attempt.json"):
            (self.folder/name).write_text(json.dumps({"investigation_id":"different"}))

    def test_recompute_both_tests_no_coverage_or_identity_invention_and_exact_reuse(self):
        before={p:p.read_bytes() for p in self.folder.glob("*.json")}
        status, first=self.api.handle("POST",self.path,{}, {})
        self.assertEqual(status,201)
        saved=self.api.investigation_snapshot(first["investigation_id"])
        self.assertNotEqual(saved["investigation_id"],self.pin)
        self.assertEqual(saved["data_origin"],"SYNTHETIC")
        self.assertEqual(saved["status"]["execution"],"PARTIAL")
        self.assertEqual(saved["recheck"]["parent"],self.pin)
        self.assertNotIn("supersedes",saved)
        for key in ("measurements","reference","controls_selected","blind_pipeline","products","target","coverage"):
            self.assertEqual(saved[key],self.doc[key])
        self.assertEqual(saved["recheck"]["input_measurements_hash"],canonical_hash(self.doc["measurements"]))
        self.assertEqual(saved["recheck"]["measurement_config_hash"],"previous")
        self.assertEqual(saved["analyses"]["motion"]["verdict"],"NOT_ASSESSABLE")
        self.assertEqual(saved["analyses"]["variability"]["verdict"],"SIGNIFICANT_BUT_NOT_DISTINGUISHABLE_FROM_FIELD_SYSTEMATICS")
        self.assertTrue(saved["hypotheses"])
        self.assertTrue(saved["evidence"])
        report=build_report(saved)
        self.assertIn(self.pin,render_markdown(report))
        self.assertEqual(report["field_comparisons"][0]["matched_stars"],12)
        self.assertEqual(self.api.handle("POST",self.path,{}, {})[0],200)
        self.assertEqual({p:p.read_bytes() for p in before},before)
        self.assertEqual(len(list(self.folder.glob("*.json"))),4)
        self.assertEqual(next(x for x in self.api.versions(self.doc["target"]["target_id"])["versions"]
                              if x["investigation_id"] == first["investigation_id"])["recheck_of"], self.pin)
        with self.assertRaises(HeimdallError):
            recheck_measurements(self.root,self.engine.config,first["investigation_id"])

    def test_dry_run_does_not_write_and_simultaneous_requests_cannot_overwrite(self):
        before=set(self.folder.iterdir())
        preview,created=recheck_measurements(self.root,self.engine.config,self.pin,dry_run=True)
        self.assertFalse(created)
        self.assertEqual(before,set(self.folder.iterdir()))
        with ThreadPoolExecutor(max_workers=4) as workers:
            answers=list(workers.map(lambda _: self.api.handle("POST",self.path,{},{}),range(6)))
        self.assertEqual(sum(code==201 for code,_ in answers),1)
        self.assertEqual({doc["investigation_id"] for _,doc in answers},{preview["investigation_id"]})
        self.assertEqual(len(set(self.folder.iterdir()) - before),1)
        bad=preview | {"reference":{"status":"altered"}}
        output=self.folder/(preview["investigation_id"][-8:]+".json")
        output.write_text(json.dumps(bad))
        with self.assertRaises(HeimdallError):
            self.api.handle("POST",self.path,{},{})
        self.assertEqual(json.loads(output.read_text()),bad)

    def test_no_reanalysis_from_empty_wrong_or_unknown_inputs(self):
        for change in ({"data_origin":None},{"measurements":[]},{"status":{"execution":"BLOCKED"}},
                       {"investigation_id":"other"},{"reference":{}},{"target":{}}):
            self.original.write_text(json.dumps(self.doc | change))
            with self.assertRaises(HeimdallError):
                self.api.handle("POST",self.path,{},{})
        with self.assertRaises(ApiError):
            self.api.handle("POST",self.path,{},{"id":"other"})
        with self.assertRaises(HeimdallError):
            recheck_measurements(self.root,self.engine.config,"latest")
