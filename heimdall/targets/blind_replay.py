"""Position-blind search over exactly the FITS images in one pinned investigation.

The archive adapter is never invoked. No expected trajectory, target flux,
source label or target-specific fit is supplied to the blind detector.
"""

from __future__ import annotations

import json
import re
import tempfile
from dataclasses import replace
from pathlib import Path

from ..context import CachedService
from ..contracts import ErrorCode, HeimdallError
from ..data_access.frozen_images import SOURCE_ID, FrozenImages, locate, verified_files
from ..dataservice.schemas import JobState
from ..fieldruns import field_status, summary
from ..pipeline.results import canonical_hash, scientific_core
from ..pipeline.runner import (
    PIPELINE_VERSION,
    InvestigationPipeline,
    InvestigationRequest,
)
from ..skymap.layers import build_skymap
from ..skymap.svg import render_svg
from .blind_compare import compare_search
from .control_series import finite
from .investigate import TARGET_SCHEMA, target_result_hash
from .recheck import PIN, _invalid, _load

LEGACY_METHOD = "pinned_blind_search/1"
METHOD = "pinned_blind_search/2"
KIND = "PINNED_FIELD_SEARCH"
SHA = re.compile(r"[0-9a-f]{64}")


def _source(engine, version):
    pin = PIN.fullmatch(version or "")
    if not pin:
        _invalid("Choose a saved investigation version.")
    path = Path(engine.settings.state_dir) / "targets" / pin.group(1) / (pin.group(2) + ".json")
    doc = _load(path, version)
    if (
        doc.get("schema") != TARGET_SCHEMA
        or doc.get("target", {}).get("target_id") != pin.group(1)
        or doc.get("data_origin") not in ("REAL", "SYNTHETIC")
        or doc.get("results_hash") != target_result_hash(doc)
    ):
        _invalid(
            "The saved results, origin or target no longer match the version. Open the original image investigation."
        )
    return doc


def _selection(doc, band_id):
    products = doc.get("products") or []
    ids = [p["obs_id"] for p in products]
    if not ids or len(set(ids)) != len(ids):
        _invalid("This version needs uniquely identified FITS products. Inspect the acquisition record.")
    if band_id is not None:
        repeat = doc.get("analyses", {}).get("variability", {}).get("signed_repeats", {})
        groups = [g for g in repeat.get("bands", []) if g["band_id"] == band_id]
        if len(groups) != 1:
            _invalid("The selected wavelength group does not belong to this version.")
        group = [r["obs_id"] for r in groups[0]["rows"]]
        if len(group) < 2 or len(set(group)) != len(group) or not set(group).issubset(ids):
            _invalid("The repeated band does not contain a unique set of archived exposures.")
        products = [p for p in products if p["obs_id"] in group]
    return sorted(products, key=lambda p: p["obs_id"])


def _inputs(doc, band_id):
    products = _selection(doc, band_id)
    by_id = {m["obs_id"]: m for m in doc["measurements"]}
    if len(by_id) != len(doc["measurements"]):
        _invalid("Duplicated exposure identifiers in the saved measurements.")
    detectors = set()
    measurements = []
    hashes = set()
    for p in products:
        obs, sha = p["obs_id"], p.get("sha256")
        m = by_id.get(obs)
        if (
            not isinstance(sha, str)
            or not SHA.fullmatch(sha)
            or sha in hashes
            or not m
            or not re.search(r"D[1-6]$", obs)
            or not p.get("release")
            or (m.get("detector") is not None and str(m["detector"]) != obs[-1])
            or (m.get("product_checksum") and m["product_checksum"] != sha)
        ):
            _invalid(f"Missing or inconsistent identity, release or checksum for {obs}.")
        hashes.add(sha)
        detectors.add(int(obs[-1]))
        measurements.append(m)
    calibrations = {}
    for c in doc.get("calibration_products") or []:
        match = re.match(r"epsf_D([1-6])(?:_|$)", c.get("product_id", ""), re.IGNORECASE)
        if not match:
            _invalid("A saved calibration has no unambiguous PSF detector identity.")
        det = int(match.group(1))
        if det not in detectors:
            continue
        if (
            det in calibrations
            or not SHA.fullmatch(c.get("checksum") or "")
            or (c.get("checksum_algorithm") or "").lower() != "sha256"
        ):
            _invalid(f"D{det} needs a unique verified PSF calibration.")
        calibrations[det] = c
    cut = doc.get("cutout") or {}
    centre = [cut.get(k) for k in ("center_ra_deg", "center_dec_deg", "size_deg")]
    if not all(finite(x) for x in centre) or not (
        0 <= centre[0] < 360 and -90 <= centre[1] <= 90 and 0 < centre[2] <= 360
    ):
        _invalid("The image centre or angular size is missing from the saved record.")
    return products, calibrations, measurements, centre


def _request(engine, version, band_id, validate):
    if not isinstance(validate, bool) or not (band_id is None or isinstance(band_id, str)):
        _invalid("Supply a band identifier if needed and choose whether to run validation.")
    doc = _source(engine, version)
    products, cal, ms, region = _inputs(doc, band_id)
    fingerprint = canonical_hash(
        [version, doc["results_hash"], doc["data_origin"], products, cal, ms, region]
    )
    payload = {
        "version": version,
        "band_id": band_id,
        "run_validation": validate,
        "source_hash": fingerprint,
        "pipeline": PIPELINE_VERSION,
        "method": METHOD,
        "config_hash": engine.config.hash,
    }
    return payload, doc, products, cal, ms, region


def _files(engine, products, cal, destination=None):
    hashes = {p["sha256"] for p in products} | {c["checksum"] for c in cal.values()}
    index = locate(engine.data_service(), engine.settings.cache_dir, hashes)
    return verified_files(index, products, cal, destination)


def _stored_runs(engine, payload):
    """CLI runs and portable saved searches have no local queue entry."""
    svc = engine.data_service()
    job = svc.jobs.get(svc.jobs.job_id(KIND, payload))
    queued = (job.get("result") or {}).get("run_id") if job and job["state"] == JobState.COMPLETE else None
    for path in sorted(engine.store.root.glob("R*/manifest.json"), reverse=True):
        try:
            manifest = json.loads(path.read_text(encoding="utf-8"))
            if (
                isinstance(manifest, dict)
                and manifest.get("replay") == payload
                and manifest.get("run_id") == path.parent.name
            ):
                yield path.parent.name, job["job_id"] if path.parent.name == queued else None
        except (OSError, ValueError):
            continue
    if queued:
        yield queued, job["job_id"]


def _context_hash(result):
    context = result.get("context") or {}
    sb = (context.get("small_bodies") or {}).get("queries") or []
    gaia = context.get("gaia") or {}
    return canonical_hash(
        [
            gaia.get("status"),
            gaia.get("stars"),
            [[q["obs_id"], q.get("params"), q["status"], q.get("response_sha256")] for q in sb],
        ]
    )


def _support_hash(result):
    """Bind the supplementary measurements displayed by the exposure review.

    The general pipeline core omits rejections and time-varying validation
    references. Here the recorded measurements matter, not the registry time.
    """
    experiments = (result.get("validation") or {}).get("runs") or []
    solar = (result.get("context") or {}).get("small_bodies") or {}
    return canonical_hash(
        [
            result.get("data_origin"),
            result.get("rejected_detections"),
            [[o["obs_id"], o.get("detection"), o.get("exclusion_reasons")] for o in result["observations"]],
            solar.get("matches"),
            [
                [r.get(k) for k in ("procedure", "procedure_version", "outcome", "metrics", "reasons")]
                for r in experiments
                if r.get("procedure") in ("injection_recovery", "null_detection_inverted")
            ],
        ]
    )


def _matches(result, run_id, payload):
    replay = result.get("replay") or {}
    return (
        result.get("run_id") == run_id
        and replay.get("request") == payload
        and replay.get("context_hash") == _context_hash(result)
        and (
            payload.get("method") == LEGACY_METHOD
            or payload.get("method") == METHOD
            and replay.get("support_hash") == _support_hash(result)
        )
        and result.get("results_hash") == canonical_hash(scientific_core(result))
    )


def _existing(engine, payload):
    seen = set()
    for run_id, job_id in _stored_runs(engine, payload):
        if not run_id or not re.fullmatch(r"R\d{8}T\d{6}-[0-9a-f]{8}", run_id) or run_id in seen:
            continue
        seen.add(run_id)
        try:
            result = engine.load(engine.store.root / run_id)
            if not _matches(result, run_id, payload):
                continue
            return summary(result) | {"readiness": "READY", "reused": True, "job_id": job_id}
        except (OSError, ValueError, KeyError, TypeError, AttributeError, HeimdallError):
            continue
    return None


def preview(engine, version, band_id=None, validate=False):
    """Local, explicit byte verification. Does not submit a job or perform science."""
    payload, doc, products, cal, _, region = _request(engine, version, band_id, validate)
    _, missing = _files(engine, products, cal)
    detectors = sorted({int(p["obs_id"][-1]) for p in products})
    return {
        "request": payload,
        "region": region,
        "data_origin": doc["data_origin"],
        "obs_ids": [p["obs_id"] for p in products],
        "n_images": len(products),
        "n_calibrations": len(cal),
        "detectors": detectors,
        "no_recorded_psf": sorted(set(detectors) - set(cal)),
        "missing": missing,
        "available": not missing,
        "prior": _existing(engine, payload),
    }


def submit(engine, version, band_id=None, validate=False, *, source_hash=None):
    payload, _, products, cal, _, _ = _request(engine, version, band_id, validate)
    if source_hash is not None and source_hash != payload["source_hash"]:
        _invalid("The selected images or measurements changed. Preview the search again.")
    existing = _existing(engine, payload)
    if existing:
        return existing
    _, missing = _files(engine, products, cal)
    if missing:
        _invalid(
            f"{len(missing)} local inputs missing or changed, beginning with {missing[0]['id']}. Restore the original files or run a new acquisition."
        )
    svc = engine.data_service()
    job, _ = svc.jobs.submit(KIND, payload, revive_complete=True)
    return status(engine, job["job_id"])


def submit_solar(engine, run_id):
    """Request a new sibling search. Only SB Ident can go online.

    Rebuild the query geometry from the verified images. Never fetch an
    address taken from an archived result or supplied by the browser.
    """
    if not isinstance(run_id, str) or not re.fullmatch(r"R\d{8}T\d{6}-[0-9a-f]{8}", run_id):
        _invalid("Choose a completed local image search.")
    if engine.settings.offline:
        _invalid("Solar System lookups require an online worker.")
    run = engine.load(engine.store.root / run_id)
    payload = (run.get("replay") or {}).get("request")
    if not payload or run.get("data_origin") != "REAL" or not _matches(run, run_id, payload):
        _invalid("Select an intact search of real saved images.")
    queries = ((run.get("context") or {}).get("small_bodies") or {}).get("queries") or []
    if not any(q.get("params") and q.get("status") != "COMPLETED" for q in queries):
        _invalid("There are no missing Solar System queries with usable observer geometry.")
    verified, doc, products, cal, _, _ = _request(
        engine, payload["version"], payload["band_id"], payload["run_validation"]
    )
    if verified != payload or doc["data_origin"] != "REAL":
        _invalid("Start a new image search with the current method before requesting ephemerides.")
    _, missing = _files(engine, products, cal)
    if missing:
        _invalid(f"Restore the original files first. Missing or changed input {missing[0]['id']}.")
    service = engine.data_service()
    job, _ = service.jobs.submit(KIND, payload | {"solar_parent": run_id})
    return status(engine, job["job_id"])


def status(engine, job_id):
    out = field_status(engine, job_id)
    if out.get("readiness") == "PREPARING":
        job = engine.data_service().jobs.get(job_id)
        out["message"] = (
            "Checking missing positions with JPL one exposure at a time. Images stay local."
            if job["payload"].get("solar_parent")
            else "Searching the saved image set locally. No archive downloads are required."
        )
    out["note"] = (
        "The position comparison is stored separately from the original investigation."
        if out.get("run")
        else "No position comparison is available until the local search completes."
    )
    return out


def execute(engine, payload, progress=None, *, save=True, collect_solar=False, solar_parent=None):
    validated, doc, products, cal, ms, region = _request(
        engine, payload["version"], payload["band_id"], payload["run_validation"]
    )
    # Reproduce the original fingerprint for saved v1 runs. New searches
    # always receive the current method through _request.
    if payload.get("method") == LEGACY_METHOD:
        validated["method"] = LEGACY_METHOD
    if validated != payload:
        _invalid("The pinned inputs, method or configuration changed. Preview the search again.")
    if collect_solar and (engine.settings.offline or doc["data_origin"] != "REAL"):
        _invalid("Solar System lookups require an online worker and real images.")
    solar = None
    if collect_solar:
        solar = CachedService(
            "jpl_sbident",
            replace(
                engine.settings,
                request_timeout_s=max(120.0, engine.settings.request_timeout_s),
                max_retries=0,
            ),
            min_interval_s=max(2.0, engine.config.context.sb_min_interval_s),
        )
    with tempfile.TemporaryDirectory(prefix="heimdall-field-") as stage:
        files, missing = _files(engine, products, cal, stage)
        if missing:
            raise HeimdallError.of(
                ErrorCode.DATA_MALFORMED,
                f"Missing or changed local input {missing[0]['id']}. The search did not run on a partial set.",
            )
        source = FrozenImages(products, cal, files, doc["data_origin"] == "SYNTHETIC")
        ra, dec, size = region
        req = InvestigationRequest(
            ra_deg=ra,
            dec_deg=dec,
            radius_deg=size / 2,
            cutout_size_deg=size,
            source_id=SOURCE_ID,
            obs_ids=[p["obs_id"] for p in products],
            run_validation=payload["run_validation"],
            label="Blind search of verified local exposures",
            context="auto",
            calibration="auto" if cal else "none",
        )
        pipe = InvestigationPipeline(
            source,
            engine.config,
            replace(engine.settings, offline=True),
            engine.validation,
            progress,
            capture_search=True,
            solar_service=solar,
        )
        result = pipe.run(req)
        recorded = {o["obs_id"]: o.get("product_checksum") for o in result.get("observations", [])}
        expected = {p["obs_id"]: p["sha256"] for p in products}
        if recorded != expected or result.get("data_origin") != doc["data_origin"]:
            raise HeimdallError.of(
                ErrorCode.DATA_MALFORMED,
                "The field search could not account for every pinned product. Inspect image quality and header metadata.",
            )
        compared = compare_search(
            result, ms, pipe.search_images, engine.config.temporal.wavelength_tolerance_fraction
        )
    context = result.get("context") or {}
    sb = (context.get("small_bodies") or {}).get("queries") or []
    # Identify the data actually used for interpretation, whether loaded
    # from local cache or fetched after an explicit ephemeris request.
    result["replay"] = {
        "request": payload,
        "comparison": compared,
        "context_hash": _context_hash(result),
        "acquisition": "Locally verified images and calibrations. See context for catalogue and ephemeris sources.",
    }
    if payload["method"] == METHOD:
        result["replay"]["support_hash"] = _support_hash(result)
    if collect_solar:
        result["solar_lookup"] = {
            "parent": solar_parent,
            "requested": len(sb),
            "from_cache": sum(bool(q["from_cache"]) for q in sb),
            "completed": sum(q["status"] == "COMPLETED" for q in sb),
        }
    result["results_hash"] = canonical_hash(scientific_core(result))
    run_dir = None
    if save:
        sky = build_skymap(result)
        run_dir = engine.store.save(result, sky)
        (run_dir / "skymap.svg").write_text(render_svg(sky), encoding="utf-8")
    return result, run_dir


def repeat(engine, original, validate=False):
    payload = dict(original["replay"]["request"])
    if validate:
        payload["run_validation"] = True
    return execute(engine, payload)


def make_handler(engine):
    def handler(service, job):
        jid = job["job_id"]

        def progress(stage, message):
            service.jobs.transition(
                jid,
                JobState.DISCOVERING,
                lease=True,
                reason=f"{stage} · {message}",
                progress={"stage": stage, "detail": message},
            )

        progress("inputs", "Verifying archived images and calibrations")
        try:
            payload = dict(job["payload"])
            parent = payload.pop("solar_parent", None)
            result, _ = execute(engine, payload, progress, collect_solar=bool(parent), solar_parent=parent)
        except HeimdallError as exc:
            return service.jobs.transition(
                jid,
                JobState.FAILED,
                reason=exc.info.message,
                error={"code": str(exc.code), "message": exc.info.message},
            )
        except Exception as exc:  # noqa: BLE001 - bounded durable job retry on unexpected runtime failures
            return service.jobs.fail_or_retry(service.jobs.get(jid), exc)
        return service.jobs.transition(
            jid,
            JobState.COMPLETE,
            reason="Local field search complete",
            result={
                "run_id": result["run_id"],
                "status": result["status"],
                "version": job["payload"]["version"],
            },
        )

    return handler
