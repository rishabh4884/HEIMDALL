"""Compact, version-bound map of the coincidences in a finished blind search.

This projection never runs a detector, refits a source or queries a catalogue.
The scientific run remains available for every field candidate and association.
"""

from __future__ import annotations

from collections import Counter

from ..engine.skygeom import angular_separation_deg, offsets_arcsec
from ..pipeline.results import canonical_hash
from .blind_replay import _matches
from .control_series import finite
from .recheck import _invalid

SCHEMA = "heimdall.peak_map/1"


def peak_map(run, *, forecast_engine=None):
    run_id = run["run_id"]
    replay = run.get("replay") or {}
    request = replay.get("request")
    if not request or not _matches(run, run_id, request):
        _invalid("A verified saved-image search is required. Check the source version or run a new search.")
    data = replay["comparison"]
    observed = {o["obs_id"]: o for o in run["observations"]}
    sources = {k: s for s in run.get("sources") or [] for k in s["det_ids"]}
    accepted = {d["det_id"]: d for d in run["detections"]}
    rejected = {d["det_id"]: d for d in run["rejected_detections"]}
    if (
        accepted.keys() & rejected.keys()
        or len(accepted) != len(run["detections"])
        or len(rejected) != len(run["rejected_detections"])
    ):
        _invalid("The saved peak identifiers are ambiguous.")
    grades = Counter()

    def point(info, row, *, reject=False, origin=None):
        det = (rejected if reject else accepted).get(info["det_id"])
        if not det or det["obs_id"] != row["obs_id"] or not all(finite(det[k]) for k in ("ra", "dec")):
            _invalid("The peak does not belong to this image.")
        source = sources.get(det["det_id"]) or {}
        centre = origin or row
        separation = (
            float(angular_separation_deg(det["ra"], det["dec"], centre["ra_deg"], centre["dec_deg"])) * 3600
        )
        if (
            abs(info["separation_arcsec"] - separation) > 1e-6
            or info["snr"] != det.get("snr_fit")
            or info["grade"] != det.get("quality_grade")
            or info["reasons"] != (det.get("rejection_reasons") or det.get("quality_reasons") or [])
        ):
            _invalid("The recorded separation or quality differs from the source measurement.")
        east, north = offsets_arcsec(det["ra"], det["dec"], centre["ra_deg"], centre["dec_deg"])
        if not reject and origin is None:
            grades[info.get("grade") or "ungraded"] += 1
        return info | {
            "ra_deg": det["ra"],
            "dec_deg": det["dec"],
            "east_arcsec": float(east),
            "north_arcsec": float(north),
            "source_id": source.get("source_id"),
            "source_ambiguous": source.get("ambiguous"),
            "source_epochs": source.get("n_epochs"),
            "sigma_major_arcsec": det.get("sigma_major_arcsec"),
            "flux_ujy": det.get("flux_ujy"),
            "flux_sigma_ujy": det.get("flux_sigma_ujy"),
            "chi2_red": det.get("chi2_red"),
            "masked_fraction": det.get("masked_fraction"),
            "snr_peak": det.get("snr_peak"),
            "peak_flags": det.get("peak_flags") or [],
        }

    rows = []
    for row in data["rows"]:
        o = observed[row["obs_id"]]
        test = o.get("detection") or {}
        controls = [
            c | {"nearest": point(c["nearest"], row, origin=c)} if c.get("nearest") else c
            for c in row.get("controls") or []
        ]
        rows.append(
            row
            | {
                "sha256": o["product_checksum"],
                "controls": controls,
                "accepted": [point(d, row) for d in row.get("accepted") or []],
                "rejected": [point(d, row, reject=True) for d in row.get("rejected") or []],
                "psf": test.get("psf"),
                "exclusion_detail": test.get("reasons") or o.get("exclusion_reasons") or [],
                "n_field_peaks": test.get("n_accepted"),
                "n_rejected": test.get("n_rejected"),
            }
        )
    context = run.get("context") or {}
    gaia = context.get("gaia") or {}
    solar = context.get("small_bodies") or {}
    queries = solar.get("queries") or []
    result = {
        "schema": SCHEMA,
        "run_id": run_id,
        "results_hash": run["results_hash"],
        "data_origin": run["data_origin"],
        "request": request,
        "context_hash": replay["context_hash"],
        "support_hash": replay.get("support_hash"),
        "validation": {
            "requested": request.get("run_validation"),
            "runs": [
                {k: r.get(k) for k in ("procedure", "procedure_version", "outcome", "metrics", "reasons")}
                for r in (run.get("validation") or {}).get("runs") or []
                if r.get("procedure") in ("injection_recovery", "null_detection_inverted")
            ],
        },
        "status": run["status"],
        "comparison": data | {"rows": rows, "grades": dict(grades)},
        "gaia": {k: gaia.get(k) for k in ("status", "n_stars", "service", "n_sources_matched")},
        "solar": {
            "n_requested": len(queries),
            "n_completed": sum(q["status"] == "COMPLETED" for q in queries),
            "n_retryable": sum(q["status"] != "COMPLETED" and bool(q.get("params")) for q in queries),
            "matches": solar.get("matches") or [],
            "queries": queries,
        },
        "n_candidates": len(run.get("candidates") or []),
    }
    if forecast_engine is not None:
        from .recovery_forecast import forecast
        result["forecast"] = forecast(forecast_engine, run)
    result["map_hash"] = canonical_hash(result)
    return result
