"""On-demand, read-only contrast experiments on a pinned blind search."""

from __future__ import annotations

import tempfile
from datetime import UTC, datetime

from ..contracts import DataOrigin, Provenance
from ..data_access.frozen_images import SOURCE_ID, locate, verified_files
from ..engine.config import EngineConfig
from ..engine.contrast import METHOD, contrast
from ..engine.detection import prepare
from ..ingest.spherex import read_spherex_mef
from ..pipeline.results import canonical_hash
from . import blind_replay
from .recheck import _invalid

SCHEMA = "heimdall.contrast_response/1"
SCOPE = "An added point source tests whether a new filter maximum appears at the injected location. Real neighbours remain. The experiment holds the PSF model, sky estimate, variance map, masks and field spread fixed. It does not rerun centroid fitting, association or rejection. No detection or completeness claim follows."


class ContrastReview:
    """Verify common inputs once when screening multiple images of a field."""

    def __init__(self, engine, run):
        req = (run.get("replay") or {}).get("request")
        if not req or not blind_replay._matches(run, run["run_id"], req):
            _invalid("Choose an intact saved-image search.")
        checked, doc, products, cal, measurements, region = blind_replay._request(
            engine, req["version"], req["band_id"], req["run_validation"]
        )
        self.cfg = EngineConfig.from_dict(run["config"])
        if (
            req.get("source_hash") != checked["source_hash"]
            or doc["data_origin"] != run["data_origin"]
            or self.cfg.hash != run["config_hash"]
            or req["config_hash"] != self.cfg.hash
        ):
            _invalid("The source images or configuration have changed. Start a new search.")
        self.rows = {r["obs_id"]: r for r in run["replay"]["comparison"]["rows"]}
        self.observed = {o["obs_id"]: o for o in run["observations"]}
        self.products = {p["obs_id"]: p for p in products}
        self.measurements = {m["obs_id"]: m for m in measurements}
        if (
            self.products.keys() != self.observed.keys()
            or self.rows.keys() != self.products.keys()
            or any(v["sha256"] != self.observed[k]["product_checksum"] for k, v in self.products.items())
        ):
            _invalid("The requested exposures disagree with the saved product list.")
        self.cal = cal
        self.crop = (region[0], region[1], region[2] / 2)
        self.base = {
            "schema": SCHEMA,
            "method": METHOD,
            "run_id": run["run_id"],
            "results_hash": run["results_hash"],
            "source_hash": req["source_hash"],
            "version": req["version"],
            "data_origin": doc["data_origin"],
            "scope": SCOPE,
        }
        self.engine = engine
        self.index = None

    def image(self, obs):
        if obs not in self.rows:
            _invalid("Select an exposure from this search.")
        prod = self.products[obs]
        det = int(obs[-1])
        cal = {det: self.cal[det]} if det in self.cal else {}
        if self.index is None:
            hashes = {p["sha256"] for p in self.products.values()} | {
                c["checksum"] for c in self.cal.values()
            }
            self.index = locate(self.engine.data_service(), self.engine.settings.cache_dir, hashes)
        with tempfile.TemporaryDirectory(prefix="heimdall-contrast-") as stage:
            files, missing = verified_files(self.index, [prod], cal, stage)
            if missing:
                _invalid(
                    "Restore the original image and calibration files before testing the local background."
                )
            synthetic = self.base["data_origin"] == "SYNTHETIC"
            prov = Provenance(
                origin=DataOrigin.SYNTHETIC_TEST_FIXTURE if synthetic else DataOrigin.CACHED,
                retrieved_at=datetime.now(UTC),
                software_version=METHOD,
            )
            measurement = read_spherex_mef(
                files[prod["sha256"]],
                source_id=SOURCE_ID,
                provenance=prov,
                config=self.cfg,
                release=prod["release"],
                obs_id=obs,
                crop=self.crop,
                epsf_calibration=files[cal[det]["checksum"]] if cal else None,
            )
            im = measurement.image
            expected = self.observed[obs]["meta"]
            if (
                not im
                or not measurement.qc.suitability["detection"]
                or im.meta.synthetic != synthetic
                or im.meta.detector != det
                or list(im.window) != list(expected["window"])
                or not im.psf
                or im.psf.kind != expected["psf"]["kind"]
            ):
                _invalid("The image window, quality flags or PSF differ from the archived search.")
            return im

    def evaluate(self, obs, *, include_map=True):
        if obs not in self.rows:
            _invalid("Select an exposure from this search.")
        row = self.rows[obs]
        data = self.base | {"obs_id": obs, "sha256": self.products[obs]["sha256"]}
        if row.get("excluded"):
            data.update(status="EXCLUDED", reason=row["excluded"])
        else:
            image = self.image(obs)
            data.update(psf=image.psf.describe(), window=list(image.window))
            data.update(contrast(prepare(image, self.cfg), self.cfg.detection, row, include_map=include_map))
        return data | {"response_hash": canonical_hash(data)}
