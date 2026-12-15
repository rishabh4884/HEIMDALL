"""Dependency-free HTTP JSON transport over ``heimdall.api.Engine`` for the frontend (``python3 -m heimdall serve``).

Contract ``heimdall.http/1.0``. Every path is readiness-first: a request is validated and acknowledged quickly with either an existing
result, a local-inventory answer, or a durable job reference. No request handler contacts the archive or runs an analysis inline
(``analyse_inline=False``); workers do that (``--with-worker`` starts one in this process, or run ``python3 -m heimdall data worker``).

Endpoints (prefix ``/api/v1``):

  GET  /health                         software/schema versions, offline flag, worker heartbeat
  GET  /status                         data-service metrics and index freshness
  GET  /capabilities                   versioned capability contract (analyses, prerequisites, limits, validation state)
  GET  /survey-history                read a stored infrared history for ?version=... or ?ra=...&dec=... without contacting the archive
  POST /survey-history                explicitly collect NEOWISE and 2MASS source entries for {"version":...} or {"ra":...,"dec":...}
  GET  /optical-history               read a Gaia DR3 field or a selected time series from local state
  POST /optical-history               request the field, then a source_id from that field. Radius in arcmin (3 or 12)
  GET  /ground-history                stored ZTF DR24 light curves at a position or selected Gaia source
  POST /ground-history                request the ZTF light curves and optionally test a saved Gaia period
  GET  /targets/{target_id}/report?format=json|md   portable report: data, methods, validation, claims, patterns, limitations, versions
  GET  /targets/{target_id}/patterns   motion/temporal/spectral/spatial pattern record with links, dependency groups and missing dimensions
  GET  /targets/{target_id}/followup   discriminating follow-up actions (bounded, persisted, never repeated); POST /followup/{action_id}/run
  GET  /inventory/partitions[?tile_deg=&domain=&offset=&limit=]  all-sky partition states and coverage accounting (read-only)
  GET  /compare?a=&b=                  two target versions (tinv:) or two runs (R...): differences, conclusion changes, comparability
  GET  /evidence/lookup?obs_id=|sha256=  reverse lookup: every version, claim, manifest and run that depends on an input
  GET  /targets                        registered NASA targets with their saved result summary
  GET  /targets/{target_id}            latest usable saved result (404 if none)
  GET  /targets/{target_id}/attempt    latest attempt (may differ from the latest usable result; 404 if none)
  GET  /targets/{target_id}/versions   every saved version (newest first) with supersession links
  GET  /targets/{target_id}/claims     auditable claims of the latest usable result (heimdall.claims/1.0); also /investigations/{id}/claims
  GET  /investigations/{investigation_id}   an immutable saved investigation version
  POST /investigations/{investigation_id}/recheck  {}    reanalyse the frozen measurements into a separate version
  POST /investigations/{investigation_id}/blind-search  {preview?,band_id?,run_validation?,source_hash?}  verify or search local images
  GET  /coverage?ra&dec&radius[&detectors][&offset][&limit]   observations from the local index, or an INDEX job
  POST /investigations                 {"target_id": "NASA-01"} or {"ra":..,"dec":..,"category":..}, optional "options"
                                       -> 200 completed result, or 202 data_status with a job id (reconnect with GET /jobs/{id})
  POST /runs                           explicit blind field run {"ra","dec","radius"<=0.5,"detectors","max_observations"<=32,"cutout_size_deg"}
                                       -> 200 stored identical run, or 202 durable FIELD_INVESTIGATION job
  GET  /runs/{run_id}                  a saved blind-pipeline run (heimdall investigation.json)
  GET  /runs/{run_id}/peak-map         projected peak positions and coverage for one saved-image search
                                       use ?forecast=1 for a read-only preview of simulated-source recovery
  GET  /runs/{run_id}/contrast?obs_id=  local PSF response and added-source checks for one exposure
  POST /runs/{run_id}/ephemerides      {}    fill missing JPL checks on a new search of the same local images
  GET  /jobs[?state=&kind=&limit=]     job list
  GET  /jobs/{job_id}                  job status (target jobs: the investigation status or completed result)
  POST /jobs/{job_id}/cancel
  GET  /manifests/{manifest_id}        frozen input manifest

Errors: ``{"schema": "heimdall.http/1.0", "error": {"code", "message"}}`` with 400/401/404/405/413/500. Optional bearer token
(``HEIMDALL_API_TOKEN``) is the authentication integration point; the server binds to 127.0.0.1 by default.
"""

from __future__ import annotations

import hmac
import json
import math
import os
import re
import threading
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from . import __version__
from .contracts import HeimdallError

HTTP_SCHEMA = "heimdall.http/1.0"
MAX_BODY = 64 * 1024
RE_TARGET = re.compile(r"^(NASA-0[1-9]|COORD-[0-9.]+[+-][0-9.]+)$")
RE_INV = re.compile(r"^tinv:(NASA-0[1-9]|COORD-[0-9.]+[+-][0-9.]+):([0-9a-f]{8})$")
RE_JOB = re.compile(r"^job:[a-z_]{1,40}:[0-9a-f]{12}$")
RE_MAN = re.compile(r"^man:[0-9a-f]{8,64}$")
RE_RUN = re.compile(r"^R\d{8}T\d{6}-[0-9a-f]{8}$")
CATEGORIES = {"MOVING_OBJECT", "VARIABLE_STAR"}
OPTION_TYPES = {"max_observations": int, "detectors": list, "mjd_start": float, "mjd_end": float, "cutout_size_deg": float,
                "blind_pipeline": bool, "context": bool}


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def _num(q: dict, name: str, lo: float, hi: float, default: float | None = None) -> float:
    raw = q.get(name, [None])[0]
    if raw is None:
        if default is None:
            raise ApiError(400, "INPUT_INVALID", f"missing parameter {name}")
        return default
    try:
        v = float(raw)
    except ValueError:
        raise ApiError(400, "INPUT_INVALID", f"{name} must be a number") from None
    if not (lo <= v <= hi):
        raise ApiError(400, "INPUT_INVALID", f"{name} must be within [{lo}, {hi}]")
    return v


def _ra(v: float) -> float:
    r = v % 360.0
    return 0.0 if r >= 360.0 else r  # (-1e-20) % 360.0 == 360.0 in floating point


COVERAGE_GRID_DEG = 0.01


def _snap_cone(ra: float, dec: float, radius: float) -> tuple[float, float, float]:
    """Snap a browsing cone to a 0.01-degree grid (enlarging the radius so it still contains the requested cone), so map panning maps to a
    bounded set of index jobs instead of one job per floating-point coordinate."""
    g = COVERAGE_GRID_DEG
    sra, sdec = _ra(round(ra / g) * g), max(-90.0, min(90.0, round(dec / g) * g))
    shift = math.hypot(g / 2 * max(math.cos(math.radians(min(abs(dec), 89.0))), 0.0), g / 2)
    return round(sra, 6), round(sdec, 6), round(math.ceil((radius + shift) / g) * g, 6)


def _detectors(raw) -> tuple[int, ...] | None:
    if raw in (None, "", []):
        return None
    items = raw.split(",") if isinstance(raw, str) else raw
    try:
        dets = tuple(sorted({int(d) for d in items}))
    except (TypeError, ValueError):
        raise ApiError(400, "INPUT_INVALID", "detectors must be integers 1-6") from None
    if not dets or not all(1 <= d <= 6 for d in dets):
        raise ApiError(400, "INPUT_INVALID", "detectors must be integers 1-6")
    return dets


def _options(raw: dict | None) -> dict:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise ApiError(400, "INPUT_INVALID", "options must be an object")
    out = {}
    for k, v in raw.items():
        if k not in OPTION_TYPES:
            raise ApiError(400, "INPUT_INVALID", f"unknown option {k!r}; allowed: {sorted(OPTION_TYPES)}")
        if k == "detectors":
            out["detectors"] = _detectors(v)
        elif OPTION_TYPES[k] is bool:
            if not isinstance(v, bool):
                raise ApiError(400, "INPUT_INVALID", f"{k} must be true/false")
            out[k] = v
        else:
            try:
                out[k] = OPTION_TYPES[k](v)
            except (TypeError, ValueError):
                raise ApiError(400, "INPUT_INVALID", f"{k} must be a number") from None
    if "max_observations" in out and not 1 <= out["max_observations"] <= 64:
        raise ApiError(400, "INPUT_INVALID", "max_observations must be 1-64")
    if "cutout_size_deg" in out and not 0.01 <= out["cutout_size_deg"] <= 0.5:
        raise ApiError(400, "INPUT_INVALID", "cutout_size_deg must be 0.01-0.5")
    return out


class Api:
    """Routing and validation, independent of the socket layer (tested directly)."""

    def __init__(self, engine, worker_running=lambda: False) -> None:
        from .ground_history import GroundHistory
        from .optical_history import OpticalHistory
        from .survey_history import SurveyHistory
        self.optical = OpticalHistory(engine.settings)
        self.ground = GroundHistory(engine.settings, optical=self.optical)
        self.histories = SurveyHistory(engine.settings)
        self.engine = engine
        self.svc = engine.data_service()  # created eagerly: one service object per process
        self.targets_dir = Path(engine.settings.state_dir) / "targets"
        self.worker_running = worker_running

    def handle(self, method: str, path: str, query: dict, body: dict | None) -> tuple[int, dict]:
        parts = [p for p in path.split("/") if p]
        if parts[:2] != ["api", "v1"]:
            raise ApiError(404, "NOT_FOUND", "unknown path; the API lives under /api/v1")
        p = parts[2:]
        route = (method, p[0] if p else "")
        if route == ("GET", "health"):
            return 200, self.health()
        if p in (["survey-history"], ["optical-history"], ["ground-history"]) and method in ("GET", "POST"):
            return self.history(method, query, body, optical=p == ["optical-history"], ground=p == ["ground-history"])
        if method == "GET" and p == ["benchmarks", "variability-ranking"]:
            from .targets.ml_eval import reference_benchmark
            return 200, reference_benchmark()
        if route == ("GET", "capabilities") and len(p) == 1:
            from .scientist import capabilities
            return 200, capabilities(self.engine)
        if route == ("GET", "compare") and len(p) == 1:
            from .scientist import compare
            a, b = (query.get("a", [""])[0], query.get("b", [""])[0])
            for x in (a, b):
                if not (RE_INV.match(x) or RE_RUN.match(x)):
                    raise ApiError(400, "INPUT_INVALID", "a and b must be tinv:<target>:<8 hex> or run ids")
            return 200, compare(self.engine, a, b)
        if route == ("GET", "evidence") and len(p) == 2 and p[1] == "lookup":
            from .scientist import lookup
            obs = query.get("obs_id", [None])[0]
            sha = query.get("sha256", [None])[0]
            if obs is not None and not re.match(r"^[0-9A-Za-z_]{3,64}$", obs):
                raise ApiError(400, "INPUT_INVALID", "obs_id must be an observation identifier")
            if sha is not None and not re.match(r"^[0-9a-f]{64}$", sha):
                raise ApiError(400, "INPUT_INVALID", "sha256 must be 64 hex characters")
            if not obs and not sha:
                raise ApiError(400, "INPUT_INVALID", "give obs_id or sha256")
            return 200, lookup(self.engine, obs_id=obs, sha256=sha)
        if route == ("GET", "evidence") and p == ["evidence", "sky-image"]:
            from .web_image import sky_image
            sha = query.get("sha256", [""])[0]
            if not re.fullmatch(r"[0-9a-f]{64}", sha) or ("x" in query) != ("y" in query):
                raise ApiError(400, "INPUT_INVALID", "Supply a science product checksum and optionally both pixel coordinates.")
            try:
                image = sky_image(self.svc, Path(self.engine.settings.cache_dir), sha,
                                  *[_num(query, k, -1., 65536.) for k in ("x","y") if k in query])
            except ValueError as exc:
                raise ApiError(400, "INPUT_INVALID", str(exc)) from None
            if image is None:
                raise ApiError(404, "NOT_FOUND", "No verified FITS image and sky coordinates are available locally.")
            return 200, image
        if route == ("GET", "evidence") and p == ["evidence", "preview"]:
            from .web_preview import cached_preview
            sha = query.get("sha256", [""])[0]
            if not re.fullmatch(r"[0-9a-f]{64}", sha):
                raise ApiError(400, "INPUT_INVALID", "sha256 must be 64 hex characters")
            preview = cached_preview(self.svc, Path(self.engine.settings.cache_dir), sha)
            if preview is None:
                raise ApiError(404, "NOT_FOUND", "No displayable, checksum-matched science image is available in this local cache.")
            return 200, preview
        if route == ("GET", "reference") and p == ["reference", "constellations"]:
            from .constellations import BoundaryError, boundaries
            try:
                return 200, boundaries(Path(self.engine.settings.cache_dir), bool(self.engine.settings.offline))
            except BoundaryError as e:
                raise ApiError(503 if e.kind in ("OFFLINE", "UNREACHABLE") else 502, "UPSTREAM_UNAVAILABLE", str(e)) from None
        if route == ("GET", "resolve") and len(p) == 1:
            from .resolve_notes import ResolveError, resolve_name
            try:
                return 200, resolve_name(query.get("name", [""])[0], bool(self.engine.settings.offline))
            except ResolveError as e:
                status = {"INPUT_INVALID": 400, "NOT_FOUND": 404, "OFFLINE": 503, "UNREACHABLE": 503, "MALFORMED": 502}[e.kind]
                raise ApiError(status, "INPUT_INVALID" if status == 400 else "NOT_FOUND" if status == 404 else "UPSTREAM_UNAVAILABLE", str(e)) from None
        if route in (("GET", "notes"), ("POST", "notes")) and len(p) == 1:
            from .resolve_notes import ReviewNotes
            notes = ReviewNotes(Path(self.engine.settings.state_dir))
            try:
                if method == "GET":
                    return 200, notes.list(query.get("record", [""])[0])
                if not isinstance(body, dict) or set(body) - {"record", "text", "author", "about", "supersedes"}:
                    raise ValueError("body must be {record, text[, author, about, supersedes]}")
                rec = str(body.get("record", ""))
                notes._path(rec)  # format first: a malformed id is a 400, an unknown well-formed one a 404
                m = RE_INV.match(rec)
                exists = ((m and (self.targets_dir / m.group(1) / f"{m.group(2)}.json").is_file()) or (RE_TARGET.match(rec) and (self.targets_dir / rec).is_dir())
                          or (RE_RUN.match(rec) and (Path(self.engine.settings.state_dir) / "runs" / rec / "investigation.json").is_file()))
                if not exists:
                    raise ApiError(404, "NOT_FOUND", f"no saved record {rec[:80]} on this server; notes attach only to existing records")
                return 201, notes.add(body.get("record", ""), body.get("text", ""), body.get("author", ""), body.get("about"), body.get("supersedes"))
            except ValueError as e:
                raise ApiError(400, "INPUT_INVALID", str(e)) from None
        if route == ("GET", "evidence") and p == ["evidence", "pair"]:
            from .engine.pair_frames import MODES
            from .web_pair import aligned_pair

            frame = query.get("frame", ["sky"])[0]
            if frame not in MODES:
                raise ApiError(400, "INPUT_INVALID", "Unknown comparison frame.")
            a, b = query.get("a", [""])[0], query.get("b", [""])[0]
            if not (re.fullmatch(r"[0-9a-f]{64}", a) and re.fullmatch(r"[0-9a-f]{64}", b)) or a == b:
                raise ApiError(400, "INPUT_INVALID", "a and b must be two different 64-hex sha256 values")
            doc = None
            inv = query.get("investigation", [""])[0]
            if inv:
                m = RE_INV.match(inv)
                if not m:
                    raise ApiError(400, "INPUT_INVALID", "investigation id must look like tinv:<target>:<8 hex>")
                doc = self._read_json(self.targets_dir / m.group(1) / f"{m.group(2)}.json", f"no saved investigation {inv}")
            pair = aligned_pair(self.svc, Path(self.engine.settings.cache_dir), a, b, _ra(_num(query, "ra", -360.0, 720.0)),
                                _num(query, "dec", -90.0, 90.0), _num(query, "size_arcsec", 20.0, 900.0, 240.0),
                                int(_num(query, "npix", 16, 128, 96)), doc, frame)
            if pair is None:
                raise ApiError(404, "NOT_FOUND", "Both exact, checksum-matched science products must be cached locally to align them.")
            return 200, pair
        if route == ("GET", "inventory") and len(p) == 2 and p[1] == "partitions":
            from .dataservice.allsky import AllSkyIndex
            tile = _num(query, "tile_deg", 0.25, 5.0, 2.0)
            dom_raw = query.get("domain", ["0,360,-90,90"])[0]
            try:
                domain = tuple(float(x) for x in dom_raw.split(","))
                assert len(domain) == 4
            except (ValueError, AssertionError):
                raise ApiError(400, "INPUT_INVALID", "domain must be ra_min,ra_max,dec_min,dec_max") from None
            idx = AllSkyIndex(self.svc)
            return 200, idx.accounting(idx.domain_id(tile, domain), offset=int(_num(query, "offset", 0, 1e7, 0)), limit=int(_num(query, "limit", 1, 2000, 200)))
        if route == ("GET", "inventory") and p == ["inventory", "domains"]:
            rows = self.svc.db.query("SELECT DISTINCT domain FROM allsky_partitions ORDER BY domain")
            return 200, {"domains": [row["domain"] for row in rows]}
        if route == ("GET", "status"):
            return 200, {"metrics": self.svc.metrics(), "freshness": self.svc.freshness()}
        if route == ("GET", "targets"):
            if len(p) == 1:
                from .constellations import names
                return 200, {"targets": self.engine.targets(), "constellations": names()}
            tid = self._target_id(p[1])
            if len(p) == 2:
                return 200, self._read_json(self.targets_dir / tid / "latest.json", f"no saved investigation for {tid}")
            if len(p) == 3 and p[2] == "attempt":
                return 200, self._read_json(self.targets_dir / tid / "latest_attempt.json", f"no recorded attempt for {tid}")
            if len(p) == 3 and p[2] == "versions":
                return 200, self.versions(tid)
            if len(p) == 3 and p[2] == "followup":
                from .followup import plan
                if not (self.targets_dir / tid / "latest.json").is_file():
                    raise ApiError(404, "NOT_FOUND", f"no saved investigation for {tid}")
                return 200, plan(self.engine, tid, budget_products=int(_num(query, "budget_products", 0, 256, 32)))
            if len(p) == 3 and p[2] == "report":
                from .report import build_report, render_markdown
                rep = build_report(self._read_json(self.targets_dir / tid / "latest.json", f"no saved investigation for {tid}"), self.versions(tid)["versions"])
                fmt = query.get("format", ["json"])[0]
                if fmt not in ("json", "md"):
                    raise ApiError(400, "INPUT_INVALID", "format must be json or md")
                return 200, rep if fmt == "json" else {"schema": rep["schema"], "format": "markdown", "markdown": render_markdown(rep)}
            if len(p) == 3 and p[2] == "patterns":
                from .patterns import build_patterns
                return 200, build_patterns(self._read_json(self.targets_dir / tid / "latest.json", f"no saved investigation for {tid}"))
            if len(p) == 3 and p[2] == "claims":
                from .targets.claims import build_claims
                return 200, build_claims(self._read_json(self.targets_dir / tid / "latest.json", f"no saved investigation for {tid}"))
        if route == ("GET", "investigations") and len(p) in (2, 3):
            doc = self.investigation_snapshot(p[1])
            if len(p) == 2:
                return 200, doc
            if p[2] == "followup":
                from .followup import plan
                return 200, plan(self.engine, doc["target"]["target_id"], snapshot=doc,
                                 budget_products=int(_num(query, "budget_products", 0, 256, 32)))
            if p[2] == "exposure-review":
                from .targets.exposure_review import METHOD, METHODS, review
                version = query.get("method", [METHOD])
                if len(version) != 1 or version[0] not in METHODS:
                    raise ApiError(400, "INPUT_INVALID", "Choose a supported exposure review method.")
                return 200, review(doc, method=version[0])
            if p[2] == "control-positions":
                from .targets.control_positions import control_positions
                obs = query.get("obs_id", [""])[0]
                if not obs:
                    raise ApiError(400, "INPUT_INVALID", "Select an exposure in the saved investigation.")
                exposure = next((m for m in doc.get("measurements") or [] if m.get("obs_id") == obs), None)
                if exposure is None:
                    raise ApiError(404, "NOT_FOUND", "This investigation has no exposure with the selected ID.")
                return 200, control_positions(doc, exposure, self.engine.settings)
            if p[2] == "sensitivity":
                from .targets.sensitivity import sensitivity
                return 200, sensitivity(doc, _num(query, "period_days", 0.01, 36525, 30),
                                        _num(query, "amplitude_pct", 0, 100, 5))
            if p[2] == "claims":
                from .targets.claims import build_claims
                return 200, build_claims(doc)
            if p[2] == "patterns":
                from .patterns import build_patterns
                return 200, build_patterns(doc)
            if p[2] == "report":
                from .report import build_report, render_markdown
                rep = build_report(doc, self.versions(p[1].split(":")[1])["versions"])
                fmt = query.get("format", ["json"])[0]
                if fmt not in ("json", "md"):
                    raise ApiError(400, "INPUT_INVALID", "format must be json or md")
                return 200, rep if fmt == "json" else {"markdown": render_markdown(rep)}
        if route == ("POST", "investigations") and len(p) == 3 and p[2] == "blind-search":
            from .targets import blind_replay
            if (not RE_INV.fullmatch(p[1]) or query or not isinstance(body, dict)
                    or set(body) - {"preview", "band_id", "run_validation", "source_hash"}
                    or not isinstance(body.get("preview", False), bool)
                    or ("source_hash" in body and (not isinstance(body["source_hash"], str) or body.get("preview")))):
                raise ApiError(400, "INPUT_INVALID", "Select a saved version, an optional repeated band and optional search controls.")
            args = self.engine, p[1], body.get("band_id"), body.get("run_validation", False)
            if body.get("preview"):
                return 200, blind_replay.preview(*args)
            out = blind_replay.submit(*args, source_hash=body.get("source_hash"))
            return (202 if out.get("readiness") == "PREPARING" else 200), out
        if route == ("POST", "investigations") and len(p) == 3 and p[2] == "recheck":
            from .targets.recheck import recheck_measurements
            if body != {} or query:
                raise ApiError(400, "INPUT_INVALID", "Recheck uses only the selected version and takes no options.")
            if not RE_INV.fullmatch(p[1]):
                raise ApiError(400, "INPUT_INVALID", "Select an investigation version.")
            result, created = recheck_measurements(self.engine.settings.state_dir, self.engine.config, p[1])
            return 201 if created else 200, {"investigation_id": result["investigation_id"], "recheck": result["recheck"], "created": created}
        if route == ("POST", "investigations") and len(p) == 3 and p[2] == "exposure-reviews":
            from .targets.exposure_review import SCOPES, save_review
            if not isinstance(body, dict) or set(body) != {"scope"} or body["scope"] not in SCOPES:
                raise ApiError(400, "INPUT_INVALID", "Choose full, image_fit or motion_sampling.")
            result, created = save_review(self.svc.db, self.investigation_snapshot(p[1]), body["scope"])
            return 201 if created else 200, result
        if route == ("GET", "exposure-reviews"):
            if len(p) == 1:
                before = query.get("before", [""])[0]
                if before and not re.fullmatch(r"[1-9][0-9]{0,17}", before):
                    raise ApiError(400, "INPUT_INVALID", "Invalid review list cursor")
                rows = self.svc.db.query("""SELECT rowid AS cursor,review_id,investigation_id,target_name,scope,created_at FROM exposure_reviews
                                            WHERE rowid < ? ORDER BY rowid DESC LIMIT 21""", (int(before) if before else 2**63 - 1,))
                return 200, {"reviews": [dict(r) for r in rows[:20]], "next": rows[19]["cursor"] if len(rows) > 20 else None}
            if len(p) == 2 and re.fullmatch(r"review:[0-9a-f]{24}", p[1]):
                row = self.svc.db.one("SELECT result FROM exposure_reviews WHERE review_id=?", (p[1],))
                if row:
                    return 200, json.loads(row["result"])
                raise ApiError(404, "NOT_FOUND", "No saved exposure review with this identifier")
        if route == ("POST", "investigations") and len(p) == 1:
            return self.submit(body or {})
        if route == ("POST", "runs") and len(p) == 1:
            return self.submit_run(body or {})
        if route == ("POST", "runs") and len(p)==3 and p[2]=="ephemerides":
            from .targets.blind_replay import submit_solar
            if body!={} or query or not RE_RUN.fullmatch(p[1]):
                raise ApiError(400,"INPUT_INVALID","Choose a saved search. The worker derives all JPL query parameters.")
            out=submit_solar(self.engine,p[1])
            return (202 if out.get("readiness")=="PREPARING" else 200),out
        if route == ("GET", "runs") and len(p) == 1:
            runs = sorted(self.engine.store.list(), key=lambda r: r.get("created_at") or "", reverse=True)
            return 200, {"runs": [{k: v for k, v in row.items() if k != "path"} for row in runs[:200]]}
        if route == ("GET", "runs") and (len(p) == 2 or len(p) == 3 and p[2] in ("skymap", "peak-map", "contrast")):
            if not RE_RUN.match(p[1]):
                raise ApiError(400, "INPUT_INVALID", "run id must look like R<yyyymmdd>T<hhmmss>-<8 hex>")
            try:
                result = self.engine.load(p[1])
            except Exception:  # noqa: BLE001 - unknown or unreadable run directory
                raise ApiError(404, "NOT_FOUND", f"no saved run {p[1]}") from None
            if len(p) == 3 and p[2] == "peak-map":
                from .targets.peak_map import peak_map

                if query and query != {"forecast": ["1"]}:
                    raise ApiError(400, "INPUT_INVALID", "Use forecast=1 for a recovery preview, or omit it.")
                return 200, peak_map(result, forecast_engine=self.engine if query else None)
            if len(p) == 3 and p[2] == "contrast":
                from .targets.contrast_review import ContrastReview

                if set(query) != {"obs_id"} or len(query["obs_id"]) != 1:
                    raise ApiError(400, "INPUT_INVALID", "Supply exactly one exposure ID.")
                return 200, ContrastReview(self.engine, result).evaluate(query["obs_id"][0])
            if len(p) == 3:
                from .skymap.layers import build_skymap
                return 200, build_skymap(result)
            return 200, result
        if route == ("GET", "coverage") and len(p) == 1:
            return 200, self.coverage(query)
        if route == ("GET", "jobs"):
            if len(p) == 1:
                return 200, self.jobs(query)
            jid = self._job_id(p[1])
            if len(p) == 2:
                return 200, self.job(jid)
        if route == ("POST", "followup") and len(p) == 3 and p[2] == "run":
            from .followup import run
            if not re.match(r"^fup:[0-9a-f]{14}$", p[1]):
                raise ApiError(400, "INPUT_INVALID", "action id must look like fup:<14 hex>")
            out = run(self.engine, p[1], budget_products=int(_num(query, "budget_products", 0, 256, 32)))
            return (202 if out.get("state") == "SUBMITTED" else 200), out
        if route == ("POST", "jobs") and len(p) == 3 and p[2] == "cancel":
            jid = self._job_id(p[1])
            if self.svc.jobs.get(jid) is None:
                raise ApiError(404, "NOT_FOUND", f"no job {jid}")
            self.svc.jobs.cancel(jid)
            return 200, self.job(jid)
        if route == ("GET", "manifests") and len(p) == 2:
            if not RE_MAN.match(p[1]):
                raise ApiError(400, "INPUT_INVALID", "manifest id must look like man:<hex>")
            man = self.svc.manifest(p[1])
            if man is None:
                raise ApiError(404, "NOT_FOUND", f"no manifest {p[1]}")
            return 200, man
        if method not in ("GET", "POST"):
            raise ApiError(405, "METHOD_NOT_ALLOWED", f"{method} is not supported")
        raise ApiError(404, "NOT_FOUND", f"no route for {method} {path}")

    # -- handlers --------------------------------------------------------------------------------------------
    def history(self, method, query, body, *, optical=False, ground=False):
        from .context.survey_match import anchor, position
        long_wait = False
        if ground and method == "POST" and isinstance(body, dict) and "long_wait" in body:
            body = dict(body)
            long_wait = body.pop("long_wait")
            if type(long_wait) is not bool:
                raise ApiError(400, "INPUT_INVALID", "Use a Boolean for long_wait.")
        if method == "POST":
            if not isinstance(body, dict) or query or any(isinstance(v, (bool, dict, list)) for v in body.values()):
                raise ApiError(400, "INPUT_INVALID", "Use a JSON object with an investigation version or a position.")
            if "source_id" in body and not isinstance(body["source_id"], str):
                raise ApiError(400, "INPUT_INVALID", "Give the Gaia DR3 source ID as a string to preserve all digits.")
            query = {k: [str(v)] for k, v in body.items()}
        if any(len(v) != 1 for v in query.values()):
            raise ApiError(400, "INPUT_INVALID", "Supply one position or version.")
        try:
            options = {}
            if optical or ground:
                query = dict(query)
                radius = query.pop("radius", ["3"])[0]
                if radius not in ("3", "12"):
                    raise ValueError("Use a Gaia search radius of 3 or 12 arcmin.")
                options = {"radius": int(radius), "source_id": query.pop("source_id", [None])[0]}
                if ground:
                    options["long_wait"] = long_wait
            if set(query) == {"version"}:
                a = anchor(self.investigation_snapshot(query["version"][0]))
            elif set(query) == {"ra", "dec"}:
                a = position(_ra(_num(query, "ra", -360., 720.)), _num(query, "dec", -90., 90.))
            else:
                raise ApiError(400, "INPUT_INVALID", "Supply a version or both ra and dec.")
            service = self.ground if ground else self.optical if optical else self.histories
            result = service.get(a, **options, collect=method == "POST", background=True)
        except ValueError as exc:
            raise ApiError(400, "INPUT_INVALID", str(exc)) from None
        return (202 if result["status"] == "COLLECTING" else 200), result

    def investigation_snapshot(self, identifier):
        m = RE_INV.fullmatch(identifier)
        if not m:
            raise ApiError(400, "INPUT_INVALID", "Invalid investigation version identifier")
        doc = self._read_json(self.targets_dir / m.group(1) / f"{m.group(2)}.json", f"no saved investigation {identifier}")
        if doc.get("investigation_id") != identifier:
            raise ApiError(404, "NOT_FOUND", f"no saved investigation {identifier}")
        return doc

    def health(self) -> dict:
        from .dataservice.schemas import STATUS_SCHEMA
        return {"schema": HTTP_SCHEMA, "software_version": __version__, "result_schema": "heimdall.target_investigation/1.0",
                "data_status_schema": STATUS_SCHEMA, "offline": bool(self.engine.settings.offline), "worker": self.svc.worker_health(),
                "in_process_worker": self.worker_running()}

    def submit(self, body: dict) -> tuple[int, dict]:
        if not isinstance(body, dict):
            raise ApiError(400, "INPUT_INVALID", "body must be a JSON object")
        unknown = set(body) - {"target_id", "ra", "dec", "category", "options"}
        if unknown:
            raise ApiError(400, "INPUT_INVALID", f"unknown fields {sorted(unknown)}")
        opts = _options(body.get("options"))
        if body.get("target_id") is not None:
            if not isinstance(body["target_id"], str) or not RE_TARGET.match(body["target_id"]) or body["target_id"].startswith("COORD-"):
                raise ApiError(400, "INPUT_INVALID", "target_id must be a registered id (NASA-01..NASA-05); use ra/dec for coordinates")
            kw = {"ref": body["target_id"]}
        else:
            q = {k: [str(body[k])] for k in ("ra", "dec") if body.get(k) is not None}
            cat = body.get("category", "MOVING_OBJECT")
            if cat not in CATEGORIES:
                raise ApiError(400, "INPUT_INVALID", f"category must be one of {sorted(CATEGORIES)}")
            kw = {"ra": _ra(_num(q, "ra", -360.0, 720.0)), "dec": _num(q, "dec", -90.0, 90.0), "category": cat}
        res = self.engine.investigate_target(**kw, analyse_inline=False, wait_s=0.0, **opts)
        if "investigation_id" in res:
            return 200, res
        return 202, res

    def versions(self, tid: str) -> dict:
        """Every saved immutable version of a target investigation, newest first, with supersession links (bounded to 200)."""
        d = self.targets_dir / tid
        if not d.is_dir():
            raise ApiError(404, "NOT_FOUND", f"no saved investigation for {tid}")
        latest = self._read_json(d / "latest.json", "none").get("investigation_id") if (d / "latest.json").is_file() else None
        attempt = self._read_json(d / "latest_attempt.json", "none").get("investigation_id") if (d / "latest_attempt.json").is_file() else None
        out = []
        for f in sorted(d.glob("*.json")):
            if f.name in ("latest.json", "latest_attempt.json") or not re.match(r"^[0-9a-f]{8}\.json$", f.name):
                continue
            doc = self._read_json(f, "missing")
            sup = doc.get("supersedes") or {}
            out.append({"investigation_id": doc.get("investigation_id"), "created_at": doc.get("created_at"), "status": doc.get("status"),
                        "supersedes": sup.get("investigation_id"), "supersession_reason": sup.get("reason"),
                        "recheck_of": (doc.get("recheck") or {}).get("parent"), "methods_version": doc.get("methods_version"),
                        "config_hash": doc.get("config_hash"),
                        "is_latest_usable": doc.get("investigation_id") == latest, "is_latest_attempt": doc.get("investigation_id") == attempt})
        out.sort(key=lambda v: v["created_at"] or "", reverse=True)
        superseded = {v["supersedes"]: v["investigation_id"] for v in out if v["supersedes"]}
        for v in out:
            v["superseded_by"] = superseded.get(v["investigation_id"])
        from .targets.investigate import TARGET_METHODS_VERSION
        return {"target_id": tid, "latest_usable": latest, "latest_attempt": attempt, "versions": out[:200],
                "current_methods_version": TARGET_METHODS_VERSION, "current_config_hash": self.engine.config.hash}

    def submit_run(self, body: dict) -> tuple[int, dict]:
        """Explicit blind field run (never started by browsing). 200 = stored identical run; 202 = durable job."""
        from .fieldruns import request_field_run
        from .pipeline.runner import InvestigationRequest
        if not isinstance(body, dict):
            raise ApiError(400, "INPUT_INVALID", "body must be a JSON object")
        allowed = {"ra", "dec", "radius", "detectors", "max_observations", "cutout_size_deg", "mjd_start", "mjd_end", "run_validation"}
        if not isinstance(body.get("run_validation", False), bool):
            raise ApiError(400, "INPUT_INVALID", "run_validation must be a boolean")
        unknown = set(body) - allowed
        if unknown:
            raise ApiError(400, "INPUT_INVALID", f"unknown fields {sorted(unknown)}")
        q = {k: [str(v)] for k, v in body.items() if v is not None and k in ("ra", "dec", "radius", "max_observations", "cutout_size_deg", "mjd_start", "mjd_end")}
        req = InvestigationRequest(ra_deg=_ra(_num(q, "ra", -360.0, 720.0)), dec_deg=_num(q, "dec", -90.0, 90.0), radius_deg=_num(q, "radius", 0.005, 0.5, 0.05),
                                   run_validation=body.get("run_validation", False),
                                   source_id="irsa-spherex", detectors=list(_detectors(body.get("detectors")) or []) or None,
                                   max_observations=int(_num(q, "max_observations", 1, 32, 8)), cutout_size_deg=_num(q, "cutout_size_deg", 0.01, 0.5, 0.1),
                                   mjd_start=_num(q, "mjd_start", 50000, 80000) if "mjd_start" in q else None,
                                   mjd_end=_num(q, "mjd_end", 50000, 80000) if "mjd_end" in q else None)
        out = request_field_run(self.engine, req)
        return (202 if out.get("readiness") == "PREPARING" else 200), out

    def coverage(self, query: dict) -> dict:
        from .dataservice.schemas import RegionSpec
        exact = (_ra(_num(query, "ra", -360.0, 720.0)), _num(query, "dec", -90.0, 90.0), _num(query, "radius", 1e-4, 1.0, 0.05))
        dets = _detectors(query.get("detectors", [None])[0])
        region = RegionSpec(*exact, dets)
        snapped = False
        if self.svc.inventory.covering_sync(region, self.svc.cfg.scope) is None:
            # not indexed: snap to the grid so map panning maps to a bounded set of index jobs (the snapped cone contains the requested one)
            region, snapped = RegionSpec(*_snap_cone(*exact), dets), True
        ra, dec, radius = region.ra_deg, region.dec_deg, region.radius_deg
        out = self.svc.coverage(region, offset=int(_num(query, "offset", 0, 1e7, 0)), limit=int(_num(query, "limit", 1, 2000, 500)))
        return out | {"queried_cone": {"ra_deg": ra, "dec_deg": dec, "radius_deg": radius, "snapped": snapped,
                                       "note": (f"snapped to a {COVERAGE_GRID_DEG} degree grid; contains the requested cone" if snapped
                                                else "answered for the requested cone from an existing index")}}

    def jobs(self, query: dict) -> dict:
        from .dataservice.schemas import JobState
        state = query.get("state", [None])[0]
        try:
            want = {JobState(state)} if state else None
        except ValueError:
            raise ApiError(400, "INPUT_INVALID", f"unknown state {state!r}") from None
        kind = query.get("kind", [None])[0]
        limit = int(_num(query, "limit", 1, 1000, 200))
        rows = self.svc.jobs.list(want, kind)
        return {"total": len(rows), "jobs": [self.svc.describe_job(j) for j in rows[-limit:]]}

    def job(self, jid: str) -> dict:
        job = self.svc.jobs.get(jid)
        if job is None:
            raise ApiError(404, "NOT_FOUND", f"no job {jid}")
        from .fieldruns import KIND_FIELD, field_status
        from .targets import blind_replay
        from .targets.prepare import KIND_TARGET, investigation_status
        if job["kind"] == KIND_TARGET:
            return investigation_status(self.svc, jid)
        if job["kind"] == blind_replay.KIND:
            return blind_replay.status(self.engine, jid)
        if job["kind"] == KIND_FIELD:
            return field_status(self.engine, jid)
        return self.svc.job_status(jid)

    # -- helpers ---------------------------------------------------------------------------------------------
    @staticmethod
    def _target_id(raw: str) -> str:
        if not RE_TARGET.match(raw):
            raise ApiError(400, "INPUT_INVALID", "target id must be NASA-0N or COORD-<ra><+/-dec>")
        return raw

    @staticmethod
    def _job_id(raw: str) -> str:
        if not RE_JOB.match(raw):
            raise ApiError(400, "INPUT_INVALID", "job id must look like job:<kind>:<12 hex>")
        return raw

    def _read_json(self, path: Path, missing: str) -> dict:
        root = self.targets_dir.resolve()
        rp = path.resolve()
        if root not in rp.parents:
            raise ApiError(400, "INPUT_INVALID", "invalid path")
        if not rp.is_file():
            raise ApiError(404, "NOT_FOUND", missing)
        try:
            return json.loads(rp.read_text(encoding="utf-8"))
        except (ValueError, OSError) as exc:  # a server-side record problem, not a client error
            import sys
            print(f"[http] unreadable record {rp}: {type(exc).__name__}: {exc}", file=sys.stderr)
            raise ApiError(500, "RECORD_UNREADABLE", "a saved record could not be read; see the server log") from None


def make_handler(api: Api, token: str | None, cors_origin: str | None):
    from importlib.resources import files
    from .hips import HiPSCache, PREFIX

    hips_cache = HiPSCache(Path(api.engine.settings.cache_dir), api.engine.settings.offline)
    web = files("heimdall").joinpath("web")
    assets = {
        "/": ("index.html", "text/html; charset=utf-8"),
        "/transit-heron.png": ("transit-heron.png", "image/png"),
    } | {
        f"/{item.name}": (item.name, "text/javascript; charset=utf-8" if item.name.endswith(".js") else "text/css; charset=utf-8")
        for item in web.iterdir() if re.fullmatch(r"[a-z][a-z0-9-]*\.(js|css)", item.name)}

    class Handler(BaseHTTPRequestHandler):
        server_version = f"HEIMDALL/{__version__}"

        def log_message(self, fmt, *args):  # concise access log on stderr, no bodies, no headers (tokens stay out of logs)
            import sys
            print(f"[http] {self.address_string()} {fmt % args}", file=sys.stderr)

        def _cors(self) -> None:
            origin = self.headers.get("Origin")
            allowed = cors_origin or ""
            if origin and (origin == allowed or (not allowed and re.match(r"^http://(localhost|127\.0\.0\.1)(:\d+)?$", origin))):
                self.send_header("Access-Control-Allow-Origin", origin)
                self.send_header("Vary", "Origin")
                self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

        def _send(self, status: int, body: dict) -> None:
            data = json.dumps(body, allow_nan=False, default=str).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self._cors()
            self.end_headers()
            self.wfile.write(data)

        def _dispatch(self, method: str) -> None:
            try:
                if token and not hmac.compare_digest((self.headers.get("Authorization") or "").encode(), f"Bearer {token}".encode()):
                    raise ApiError(401, "UNAUTHORIZED", "missing or invalid bearer token")
                url = urlsplit(self.path)
                body = None
                if method == "POST":
                    try:
                        n = int(self.headers.get("Content-Length") or 0)
                    except ValueError:
                        raise ApiError(400, "INPUT_INVALID", "invalid Content-Length") from None
                    if n < 0:
                        raise ApiError(400, "INPUT_INVALID", "invalid Content-Length")
                    if n > MAX_BODY:
                        raise ApiError(413, "PAYLOAD_TOO_LARGE", f"body larger than {MAX_BODY} bytes")
                    raw = self.rfile.read(n) if n else b"{}"
                    try:
                        body = json.loads(raw or b"{}")
                    except ValueError:
                        raise ApiError(400, "INPUT_INVALID", "body is not valid JSON") from None
                status, out = api.handle(method, url.path, parse_qs(url.query, max_num_fields=20), body)
                self._send(status, out)
            except ApiError as e:
                err = {"code": e.code, "message": e.message} | ({"category": "UPSTREAM_OUTAGE"} if e.status == 503 else {})
                self._send(e.status, {"schema": HTTP_SCHEMA, "error": err})
            except HeimdallError as e:
                code = getattr(getattr(e, "code", None), "value", "ERROR")
                status = {"INPUT_INVALID": 400, "AUTHENTICATION_FAILED": 502, "ACCESS_DENIED": 502, "ARCHIVE_UNREACHABLE": 503,
                          "ARCHIVE_TIMEOUT": 503, "RETRIEVAL_FAILED": 503}.get(code, 500)
                if dict(e.info.detail).get("reason") == "QUEUE_FULL":
                    status, code = 429, "QUEUE_FULL"
                detail = {k: str(v) for k, v in dict(e.info.detail).items() if k in ("classification", "http_status", "routes", "host", "offline", "open_jobs")}
                self._send(status, {"schema": HTTP_SCHEMA, "error": {"code": code, "message": e.info.message, "detail": detail,
                                                                      "category": "UPSTREAM_OUTAGE" if status == 503 else "ERROR"}})
            except ValueError as e:
                self._send(400, {"schema": HTTP_SCHEMA, "error": {"code": "INPUT_INVALID", "message": str(e)}})
            except Exception as e:  # noqa: BLE001 - a stable error body, never a stack trace to the client
                import sys
                import traceback
                traceback.print_exc(file=sys.stderr)
                self._send(500, {"schema": HTTP_SCHEMA, "error": {"code": "INTERNAL", "message": type(e).__name__}})

        def do_GET(self):  # noqa: N802
            path = urlsplit(self.path).path
            if path.startswith(PREFIX):
                status, data, content_type = hips_cache.get(path)
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Cache-Control", "public, max-age=3600" if status == 200 else "no-store")
                self.end_headers()
                self.wfile.write(data)
                return
            asset = assets.get(path)
            if asset:
                name, content_type = asset
                data = files("heimdall").joinpath("web", name).read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-cache")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Referrer-Policy", "no-referrer")
                self.send_header("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
                self.end_headers()
                self.wfile.write(data)
                return
            self._dispatch("GET")

        def do_POST(self):  # noqa: N802
            self._dispatch("POST")

        def do_OPTIONS(self):  # noqa: N802
            self.send_response(204)
            self._cors()
            self.end_headers()

    return Handler


def serve(engine_factory, host: str = "127.0.0.1", port: int = 8765, with_worker: bool = False) -> None:
    """Run the HTTP server until interrupted. ``with_worker`` also runs the data worker in a thread with its own engine/database connection."""
    import signal
    import sys
    engine = engine_factory()
    stop = threading.Event()
    worker = None
    api = Api(engine, worker_running=lambda: bool(worker and worker.is_alive()))  # initialises the service database first
    if with_worker and not engine.settings.offline:
        wservice = engine_factory().data_service()  # own connection, opened after the API's
        worker = threading.Thread(target=lambda: wservice.serve(stop), name="heimdall-worker", daemon=True)
        worker.start()
    httpd = ThreadingHTTPServer((host, port), make_handler(api, os.environ.get("HEIMDALL_API_TOKEN") or None,
                                                           os.environ.get("HEIMDALL_API_CORS_ORIGIN") or None))
    httpd.daemon_threads = True

    def shutdown(*_):
        stop.set()
        threading.Thread(target=httpd.shutdown, daemon=True).start()
    signal.signal(signal.SIGTERM, shutdown)
    print(f"[http] HEIMDALL API on http://{host}:{port}/api/v1 (worker in process: {bool(worker)})", file=sys.stderr)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop.set()
        httpd.server_close()
        if worker is not None:
            worker.join(timeout=600)
