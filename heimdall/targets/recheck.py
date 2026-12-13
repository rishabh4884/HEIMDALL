"""Create a separate version from the exact measurements of a pinned investigation.

This step runs no ingestion, astrometric resolution, detection or catalogue queries.
Acquisition, image fitting, field-star selection and the blind result are inherited.
"""
from __future__ import annotations

import copy
import json
import os
import re
import tempfile
from dataclasses import fields
from datetime import UTC, datetime
from pathlib import Path

from .. import __version__
from ..contracts import ErrorCode, HeimdallError
from ..pipeline.results import canonical_hash, plain
from . import hypotheses
from .astrometry import ReferenceAstrometry
from .investigate import TARGET_METHODS_VERSION, TARGET_SCHEMA, _test_status, analyse_record, target_result_hash
from .neighbours import assess_neighbours
from .registry import MOVING, VARIABLE, TargetSpec

SCHEMA = "heimdall.measurement_recheck/1"
PIN = re.compile(r"tinv:(NASA-0[1-9]|COORD-[0-9.]+[+-][0-9.]+):([0-9a-f]{8})")


def _invalid(message):
    raise HeimdallError.of(ErrorCode.INPUT_INVALID, message)


def _restore(cls, obj):
    try:
        return cls(**{k.name: obj[k.name] for k in fields(cls) if k.name in obj})
    except (TypeError, ValueError, KeyError):
        _invalid("The saved record lacks the reference fields required for analysis. Run a fresh investigation.")


def _decisions(doc):
    return {key: {"version": a.get("method_version"), "verdict": a.get("verdict")}
            for key, a in (doc.get("analyses") or {}).items() if isinstance(a, dict)}


def _make_branch(source, config, parent):
    if (source.get("schema") != TARGET_SCHEMA or (source.get("status") or {}).get("execution") not in ("COMPLETED", "PARTIAL")
            or not any(m.get("status") == "MEASURED" for m in source.get("measurements") or [])):
        _invalid("No saved image measurements can be rechecked. Inspect acquisition or run a new field search.")
    if source.get("data_origin") not in ("REAL", "SYNTHETIC"):
        _invalid("The origin of the saved measurements is missing. A fresh investigation is required.")
    spec = _restore(TargetSpec, source.get("target") or {})
    ref = _restore(ReferenceAstrometry, source.get("reference") or {})
    if (ref.target_id != spec.target_id or spec.category not in (MOVING, VARIABLE) or not ref.resolved
            or spec.target_id != PIN.fullmatch(parent).group(1)):
        _invalid("Target, reference and version must describe the same saved position.")
    doc = copy.deepcopy(source)
    for key in ("saved_to", "supersedes", "superseded_by", "claims", "patterns", "recheck"):
        doc.pop(key, None)
    ctx = doc["context"] = doc.get("context") or {}
    neighbours = assess_neighbours(doc)
    ctx["contamination_summary"] = neighbours
    if not ctx.get("unresolved_companion"):
        ctx["blend_statement"] = neighbours["summary"]
    primary = analyse_record(doc, spec, ref, config)
    n = sum(m["status"] == "MEASURED" for m in doc["measurements"])
    status, reason = _test_status(spec, primary, n, len(doc["measurements"]))
    doc["status"].update(test_status=status, reason=reason)
    doc["conclusion"] = hypotheses.plain_language(spec.name, spec.category, ref, primary, doc["coverage"], status)
    doc["conclusion"]["test_status_reason"] = reason
    doc.update(software_version=__version__, methods_version=TARGET_METHODS_VERSION, config_hash=config.hash,
               created_at=datetime.now(UTC).isoformat(), reproduce=f"python3 -m heimdall target recheck {parent}")
    doc = plain(doc)
    doc["results_hash"] = target_result_hash(doc)
    provenance = {"schema": SCHEMA, "parent": parent, "source_hash": canonical_hash(source),
                  "input_measurements_hash": canonical_hash(source["measurements"]), "parent_created_at": source.get("created_at"),
                  "measurement_methods_version": source.get("methods_version"), "measurement_config_hash": source.get("config_hash"),
                  "analysis_methods_version": TARGET_METHODS_VERSION, "analysis_config_hash": config.hash,
                  "before": _decisions(source), "after": _decisions(doc),
                  "scope": "Only analysis and interpretation were repeated. Measurements, controls, catalogue reference and blind search are inherited. No new observations were added."}
    fingerprint = canonical_hash([provenance, doc["results_hash"]])
    doc["investigation_id"] = f"tinv:{spec.target_id}:{fingerprint[7:15]}"
    doc["recheck"] = {**provenance, "fingerprint": fingerprint}
    return doc


def _load(path, identifier):
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        _invalid("The pinned investigation is missing or unreadable.")
    if not isinstance(doc, dict) or doc.get("investigation_id") != identifier:
        _invalid("The pinned investigation ID does not match the file.")
    return doc


def recheck_measurements(state_dir, config, identifier, *, dry_run=False):
    """Return (linked record, created). Parallel submissions reuse one immutable file."""
    pin = PIN.fullmatch(identifier or "")
    if not pin:
        _invalid("Select a saved investigation version (tinv:…).")
    root = Path(state_dir) / "targets" / pin.group(1)
    original = _load(root / (pin.group(2) + ".json"), identifier)
    if original.get("recheck"):
        _invalid("To recheck these images, open their original investigation.")
    doc = _make_branch(original, config, identifier)
    if dry_run:
        return doc, False
    path = root / (doc["investigation_id"].split(":")[-1]+".json")
    with tempfile.NamedTemporaryFile(mode="w", dir=root, prefix=".recheck-", delete=False, encoding="utf-8") as temp:
        temp_path = Path(temp.name)
    try:
        temp_path.write_text(json.dumps(doc, sort_keys=True, allow_nan=False), encoding="utf-8")
        try:
            os.link(temp_path, path)
        except FileExistsError:
            other = _load(path, doc["investigation_id"])
            if canonical_hash(other) != canonical_hash({**doc, "created_at":other.get("created_at")}):
                _invalid("A different record already occupies this version ID. Existing versions were kept unchanged.")
            return other, False
        return doc, True
    finally:
        temp_path.unlink(missing_ok=True)
