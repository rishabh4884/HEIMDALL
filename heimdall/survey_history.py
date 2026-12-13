"""Explicit 2MASS and NEOWISE investigations alongside a saved version or a sky coordinate.

The two archives have independent outcomes. A source-table query is not an image coverage query.
A cached response or an in-progress collection is shared by all clients inspecting the same input.
"""

from __future__ import annotations

import json
import logging
import os
import threading
from collections import OrderedDict
from pathlib import Path

from .context import survey_archive
from .context.survey_match import match, search_cone
from .context.survey_time import summarise
from .dataservice.inventory import now_iso
from .dataservice.schemas import digest

METHOD = "irsa-history-1.1"
SCHEMA = "heimdall.survey_history/1.0"
CATALOGUES = ("2mass", "neowise")
_LOCKS = {c: threading.Lock() for c in CATALOGUES}


def _base(a):
    return {"schema": SCHEMA, "method_version": METHOD, "key": digest([METHOD, a], 32), "reference": a,
            "catalogues": {}, "status": "NOT_REQUESTED"}


def _one(settings, a, name, transport=None):
    try:
        cone = search_cone(a, name)
        with _LOCKS[name]:
            provenance, rows = survey_archive.fetch(settings, name, cone, transport=transport)
        if provenance["status"] != "COMPLETED":
            return provenance
        matches = match(a, name, rows)
        return provenance | matches | summarise(name, matches)
    except ValueError as exc:
        return {"status": "INPUT_LIMIT", "reason": str(exc), "table": survey_archive.TABLES[name]}
    except Exception:
        logging.getLogger(__name__).exception("Could not process %s history", name)
        return {"status": "FAILED", "reason": "This catalogue could not be processed. Check the server log.",
                "table": survey_archive.TABLES[name]}


def interpret(a, catalogues):
    """Use measured support to choose a concrete next check. No retrospective upgrade of a SPHEREx result."""
    m, w = catalogues.get("2mass", {}), catalogues.get("neowise", {})
    observations = []
    for c in (m, w):
        observations.extend(row["mjd"] for row in c.get("matches", []) if any(b["accepted"] for b in row["bands"].values()))
    if a.get("reference_status") == "AMBIGUOUS":
        note = "The saved catalogue choice is ambiguous. These matches follow one possible trajectory. Check source identity first."
    elif a["mode"] == "FIXED_POSITION":
        note = "This is a fixed-position search. A moving source can leave the aperture and unrelated sources can enter it."
    else:
        note = "The search follows the catalogue trajectory at each date. Position agreement alone cannot confirm identity or separate unresolved sources."
    screen = w.get("screen", {})
    if w.get("status") != "COMPLETED":
        message = "The NEOWISE response is missing. Retry the archive request before interpreting the time coverage."
    elif w["association"] == "NO_POSITIONAL_MATCH":
        message = "No NEOWISE source entry met the positional cut. Inspect the reference position and epoch. This does not rule out image coverage."
    elif w["association"] == "QUALITY_LIMITED":
        message = "Nearby entries failed the quality checks. Inspect the rejection counts before changing the source association."
    elif screen["status"] == "REVIEW":
        message = ("Both bands flag a change in the same direction between two visits. Inspect both epochs for shared image or calibration effects."
                   if screen.get("same_direction") else "At least one band flags a visit pair. Inspect the individual exposures and check the other band.")
    elif screen["status"] == "NO_SCREEN_FLAG":
        message = "No visit pair passed the review thresholds. Shorter changes, fainter states and gaps between visits remain unconstrained."
    elif screen["status"] == "PAIR_BUDGET_EXCEEDED":
        message = "The pair count exceeded the screening budget. Inspect the visit medians directly."
    else:
        message = "The retained visits are too sparse for the change screen. Inspect individual measurements and the causes of lost coverage."
    return {"association_note": note, "next_check": message, "first_mjd": min(observations, default=None),
            "last_mjd": max(observations, default=None), "span_days": max(observations) - min(observations) if observations else None,
            "scope": "Infrared source catalogues only. These are independent survey products. No magnitudes are compared across instruments. "
                     "Absence from a source table is neither a flux limit nor an image non-detection."}


class SurveyHistory:
    """Two in-process collections at most. Immutable successes persist, interrupted queries can reuse completed raw responses."""

    def __init__(self, settings, *, transport=None):
        self.settings = settings
        self.transport = transport
        self.root = Path(settings.state_dir) / "survey-history"
        self._lock = threading.RLock()
        self._current = OrderedDict()

    def _read(self, key):
        path = self.root / (key + ".json")
        if not path.is_file():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            value = data.pop("record_sha256", None)
            if data["key"] == key and digest(data, 64) == value:
                return data | {"record_sha256": value, "stored": True}
        except (OSError, ValueError, KeyError, TypeError):
            pass
        return None

    def _save(self, output):
        self.root.mkdir(parents=True, exist_ok=True)
        path = self.root / (output["key"] + ".json")
        temp = path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
        data = output | {"record_sha256": digest(output, 64)}
        temp.write_text(json.dumps(data, allow_nan=False, separators=(",", ":")), encoding="utf-8")
        os.replace(temp, path)
        return data

    def _collect(self, base, prior):
        key, a = base["key"], base["reference"]
        values = {}
        try:
            for name in CATALOGUES:
                with self._lock:
                    self._current[key] = base | {"status": "COLLECTING", "active": name, "catalogues": dict(values)}
                old = (prior or {}).get("catalogues", {}).get(name)
                values[name] = old if old and old["status"] == "COMPLETED" else _one(self.settings, a, name, self.transport)
            completed = sum(row["status"] == "COMPLETED" for row in values.values())
            status = "COMPLETED" if completed == len(CATALOGUES) else "PARTIAL" if completed else "UNAVAILABLE"
            output = base | {"catalogues": values, "status": status, "created_at": now_iso(), "interpretation": interpret(a, values)}
            if completed:
                output = self._save(output)
        except Exception:
            logging.getLogger(__name__).exception("Survey history could not be completed")
            output = base | {"status": "FAILED", "catalogues": values, "reason": "Could not finish the history record. Check storage and retry."}
        with self._lock:
            self._current[key] = output
        return output

    def get(self, a: dict, *, collect=False, background=False) -> dict:
        base = _base(a)
        key = base["key"]
        with self._lock:
            prior = self._current.get(key) or self._read(key)
            if not collect or (prior and prior["status"] in ("COLLECTING", "COMPLETED")):
                return prior or base
            if sum(v["status"] == "COLLECTING" for v in self._current.values()) >= 2:
                return base | {"status": "BUSY", "reason": "Two sky positions are already being processed. Retry when one completes."}
            while len(self._current) >= 8:
                old = next(k for k, v in self._current.items() if v["status"] != "COLLECTING")
                del self._current[old]
            pending = base | {"status": "COLLECTING", "active": CATALOGUES[0]}
            self._current[key] = pending
            if background:
                threading.Thread(target=self._collect, args=(base, prior), name="infrared-collection", daemon=True).start()
                return pending
        return self._collect(base, prior)
