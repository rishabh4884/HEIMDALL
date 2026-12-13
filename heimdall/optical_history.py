"""A position search and a separately requested light curve from Gaia DR3."""

from __future__ import annotations

import logging

from .context import gaia_epochs as archive
from .context.collection_store import CollectionStore
from .context.optical_time import analyse
from .dataservice.inventory import now_iso
from .dataservice.schemas import digest

METHOD = "gaia-epochs-1.1"


class OpticalHistory(CollectionStore):
    folder = "optical-history"
    initial = "gaia"

    def get(self, reference, *, radius=3, source_id=None, collect=False, background=False):
        region = archive.cone(reference, radius)
        base = {"schema": "heimdall.optical_history/1.0", "method_version": METHOD, "reference": reference,
                "cone": region, "status": "NOT_REQUESTED", "stage": "field"}
        if source_id is not None:
            archive.epochs_url(source_id)
            field = self.get(reference, radius=radius)
            if field["status"] != "COMPLETED":
                raise ValueError("Search for Gaia time series at this position before selecting a source.")
            source = next((s for s in field["sources"] if s["source_id"] == source_id), None)
            if source is None:
                raise ValueError("Choose a Gaia source from this field's search results.")
            base.update(stage="series", source=source, field_key=field["key"], field_archive=field["archive"])
        base["key"] = digest(base, 32)
        return self._run(base, collect=collect, background=background)

    def _collect(self, base, prior):
        key = base["key"]
        try:
            if base["stage"] == "field":
                region = base["cone"]
                info, data = archive.fetch(self.settings, archive.query_url(region),
                                           lambda raw: archive.parse_sources(raw, region, base["reference"]), transport=self.transport)
            else:
                source = base["source"]
                info, rows = archive.fetch(self.settings, archive.epochs_url(source["source_id"]),
                                           lambda raw: archive.parse_epochs(raw, source), transport=self.transport)
                data = {"transits": rows, "analysis": analyse(rows)} if rows else None
            result = base | {"archive": info, "status": info["status"], "created_at": now_iso()}
            if info["status"] == "COMPLETED":
                result = self._save(result | data)
            else:
                result["reason"] = info["reason"]
        except Exception:
            logging.getLogger(__name__).exception("Optical history could not be completed")
            result = base | {"status": "FAILED", "reason": "Could not finish this Gaia record. Check the server log and retry."}
        with self._lock:
            self._current[key] = result
        return result
