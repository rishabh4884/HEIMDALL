"""An independently requested ground-based optical series at a position or Gaia source."""

from __future__ import annotations

import logging

from .context import ztf
from .context.collection_store import CollectionStore
from .context.ztf_time import analyse
from .dataservice.inventory import now_iso
from .dataservice.schemas import digest
from .optical_history import OpticalHistory

METHOD = "ztf-dr24-1.1"
SCHEMA = "heimdall.ground_history/1.0"


def _external(gaia):
    """The Gaia band's choice depends on sampling only. User-selected folds cannot alter it."""
    analysis = gaia["analysis"]
    b = analysis["default_band"]
    check = analysis["bands"][b]["screen"]
    best = check.get("best")
    if not best:
        return None
    return {
        "source_id": gaia["source"]["source_id"],
        "band": b,
        "period_days": best["period_days"],
        "status": check["status"],
        "reason": check["reason"],
        "gaia_key": gaia["key"],
    }


def guidance(data):
    series = data["series"]
    if not series:
        return "No public ZTF DR24 measurements in this cone. Check Gaia or the infrared surveys. Image coverage has not been tested."
    if not data["n_accepted"]:
        if any(s["reasons"].get("BRIGHT_LIMIT") for s in series):
            return "Bright readings may be affected by saturation. Inspect the flags and compare with Gaia."
        if not any(s["n_close"] for s in series):
            return "These measurements miss the predicted position. Inspect their sky offsets or select another source."
        return "Check the recorded exclusions before interpreting the field. Nearby data may be confused or below the quality limits."
    if any(s["status"] == "CONFLICT" for s in series):
        return "More than one nearby detection shares an exposure. Compare the sky positions before assigning a counterpart."
    if any(s["transfer"] and s["transfer"]["status"] == "CHECK_AGREEMENT" for s in series):
        return "The Gaia period also predicts changes in at least one ZTF series. Inspect each observing year and the position offsets."
    if data.get("proposal"):
        scored = [s["transfer"] for s in series if s["transfer"].get("blocks")]
        if not scored:
            return "There is too little usable coverage for the Gaia period test. Inspect the individual nights and the rejected exposures."
        if all(t["relative_gain"] <= 0 for t in scored):
            return "The Gaia period increased prediction error or left it unchanged. Inspect the years with the largest errors and compare the ZTF peaks with the observing cadence."
        first = scored[0]
        if first["largest_phase_gap"] > 0.25:
            return (
                f"On the most sampled tested series, {first['largest_phase_gap']:.1%} of the cycle is missing from the fit. "
                + first["phase_coverage"]["next_check"]
            )
        return "Compare the held-out years at the Gaia period. Inspect the cautions and the separate ZTF peaks before interpreting the overlap."
    return "Inspect the brightest and faintest nights in a single filter. A separate Gaia series can supply an independent test period."


class GroundHistory(CollectionStore):
    folder = "ground-history"
    initial = "objects"

    def __init__(self, settings, *, optical=None, transport=None):
        super().__init__(settings, transport=transport)
        self.optical = optical or OpticalHistory(settings)

    def get(self, reference, *, radius=3, source_id=None, collect=False, background=False, long_wait=False):
        if type(long_wait) is not bool or (long_wait and not collect):
            raise ValueError("Use long_wait only when requesting ZTF measurements.")
        subject = reference
        gaia_ref = proposal = None
        if source_id is not None:
            gaia = self.optical.get(reference, radius=radius, source_id=source_id)
            if gaia.get("status") != "COMPLETED" or gaia.get("stage") != "series":
                raise ValueError("Load the selected Gaia time series before checking that source in ZTF.")
            source = gaia["source"]
            if source["source_id"] != source_id or gaia["reference"] != reference:
                raise ValueError("The selected series belongs to another field or Gaia source.")
            subject = ztf.gaia_anchor(source, reference)
            gaia_ref = {
                "key": gaia["key"],
                "source": source,
                "radius_arcmin": radius,
                "record_sha256": gaia["record_sha256"],
                "archive_sha256": gaia["archive"]["sha256"],
            }
            proposal = _external(gaia)
        elif radius != 3:
            raise ValueError("Select a Gaia source to use the Gaia field radius.")
        region = ztf.cone(subject)
        base = {
            "schema": SCHEMA,
            "method_version": METHOD,
            "reference": reference,
            "subject": subject,
            "cone": region,
            "gaia": gaia_ref,
            "proposal": proposal,
            "collection": ztf.COLLECTION,
            "match_radius_arcsec": ztf.RADIUS,
            "status": "NOT_REQUESTED",
        }
        base["key"] = digest(base, 32)
        if long_wait:
            base["long_wait"] = True
        return self._run(base, collect=collect, background=background)

    def _collect(self, base, prior):
        def progress(stage, count, n_objects):
            with self._lock:
                self._current[base["key"]] = base | {
                    "status": "COLLECTING",
                    "active": stage,
                    "n_expected": count,
                    "n_objects": n_objects,
                }

        try:
            info, rows = ztf.fetch(
                self.settings,
                base["cone"],
                transport=self.transport,
                progress=progress,
                long_wait=base.get("long_wait", False),
            )
            base = {k: v for k, v in base.items() if k != "long_wait"}
            out = base | {"archive": info, "status": info["status"], "created_at": now_iso()}
            if rows is not None:
                progress("nightly fits", len(rows), info["n_objects"])
                result = analyse(ztf.associate(rows, base["subject"]), base["proposal"])
                out.update(result)
                out["next_check"] = guidance(out)
                out = self._save(out)
            else:
                out["reason"] = info["reason"]
        except Exception:
            logging.getLogger(__name__).exception("ZTF catalogue analysis failed")
            out = base | {
                "status": "FAILED",
                "reason": "Could not finish this ZTF analysis. Check the server log and retry.",
            }
        with self._lock:
            self._current[base["key"]] = out
        return out
