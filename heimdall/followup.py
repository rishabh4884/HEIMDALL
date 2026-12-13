"""Version-bound follow-up planning for registered objects and arbitrary sky positions.

Costs reserve the full new selection cap. Epoch balancing and a moving cutout centre can change
every product, even when the cap rises only a little. Browsing does not submit analysis jobs.
"""

from __future__ import annotations

import json
from datetime import timedelta

from .contracts import ErrorCode, HeimdallError
from .dataservice.inventory import now_iso
from .dataservice.schemas import digest
from .targets.coverage import eligible_count

FOLLOWUP_SCHEMA = "heimdall.followup/1.1"
OPEN = {"CANNOT_EXCLUDE", "NOT_ASSESSABLE", "CONSISTENT", "SUPPORTED"}
DDL = """CREATE TABLE IF NOT EXISTS followup_actions(
  action_id TEXT PRIMARY KEY, target_id TEXT NOT NULL, kind TEXT NOT NULL, params TEXT NOT NULL, state TEXT NOT NULL,
  from_investigation TEXT NOT NULL, job_id TEXT, est_products INTEGER, est_bytes INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  outcome TEXT)"""


def _db(service):
    service.db.execute(DDL)
    return service.db


def _mean_cutout_bytes(service) -> float | None:
    r = service.db.one("SELECT COUNT(*) n, AVG(p.size) s FROM product_keys k JOIN products p ON p.sha256=k.sha256 WHERE k.kind='science'")
    return r["s"] if r and r["n"] else None


def _open(result):
    return sorted(h["slug"] for h in result.get("hypotheses") or [] if h.get("slug") and h.get("status") in OPEN
                  and not h["slug"].startswith("insufficient_evidence"))


def propose(result: dict, service=None) -> list[dict]:
    """Provide concrete alternative tests. A plan is conditional on the inventory at the time of the recorded run."""
    from .targets.investigate import DEFAULT_DETECTORS
    from .targets.control_series import MIN_CONTROL_SERIES
    from .targets.measure import MAX_CONTROL_STARS
    target = result.get("target") or {}
    opts = result.get("options") or {}
    selection = result.get("selection") or {}
    an = result.get("analyses") or {}
    motion, var = an.get("motion") or {}, an.get("variability") or {}
    ref = var.get("control_reference") or {}
    meas = [m for m in result.get("measurements") or [] if m.get("status") == "MEASURED"]
    sat = sum(bool(m.get("saturation_risk")) for m in meas)
    saturated = sat > 0 and 2 * sat >= len(meas)
    mean_b = _mean_cutout_bytes(service) if service else None
    n_now = min(64, max(1, int(opts.get("max_observations") or 16)))
    current = sorted(set(opts.get("detectors") or DEFAULT_DETECTORS.get(target.get("target_id")) or range(1, 7)))
    others = [d for d in range(1, 7) if d not in current]
    open_h = _open(result)
    acts = []
    source = (result.get("discovery") or {}).get("source_id")
    local = result.get("data_origin") == "SYNTHETIC" or source == "local-fits"

    def add(kind, title, params, why, predictions, *, blocked=None, low=False, size_factor=1.0):
        if local:
            blocked = "This record is local or synthetic. Archive jobs would change the source of the data."
        n = 0 if blocked else params.get("max_observations", n_now)
        aid = "fup:" + digest([FOLLOWUP_SCHEMA, result["investigation_id"], kind, params], 14)
        distinguishes = [h for h in predictions if h in open_h] or list(predictions)
        expected = "NOT_RUNNABLE" if blocked else "LOW" if low else "HIGH"
        acts.append({"action_id": aid, "kind": kind, "title": title, "params": params, "distinguishes": distinguishes,
                     "predictions": predictions, "rationale": why, "available": not blocked, "unavailable_reason": blocked,
                     "cost": {"new_products_max": n, "estimated_bytes": int(n * mean_b * size_factor) if mean_b and n else None,
                              "estimate_basis": "mean stored science size scaled by requested area, before cache reuse" if mean_b else "no measured size"},
                     "expected_value": expected, "priority": {"open_hypotheses_addressed": len(set(predictions) & set(open_h)),
                     "rule": "Runnable tests first, then likely usefulness, open hypotheses addressed and lower cutout cap. This is a heuristic."}})

    reasons = set(motion.get("reasons") or [])
    need_motion = bool(reasons & {"FEWER_THAN_2_EPOCHS", "BASELINE_BELOW_20_DAYS", "FEWER_THAN_3_USABLE_POINTS"})
    need_var = var.get("verdict") in {"NOT_ASSESSABLE", "SIGNIFICANT_BUT_NOT_DISTINGUISHABLE_FROM_FIELD_SYSTEMATICS"}
    tests = {}
    why = []
    if need_motion:
        tests.update(catalogue_motion="Additional well-registered positions follow the predicted path.",
                     stationary="Positions stay within the registration uncertainty.",
                     registration_artifact="The same displacement appears in comparison stars.")
        if (result.get("reference") or {}).get("status") == "COORDINATE_ONLY":
            tests.pop("catalogue_motion")
            tests["apparent_motion"] = "The position continues to shift relative to nearby stars."
        why.append("The motion fit needs more usable positions or a longer baseline.")
    if need_var:
        tests.update(intrinsic_variability="A change repeats at comparable wavelengths while comparison stars stay steady.",
                     constant_source="Comparable points remain consistent with a constant flux at this precision.",
                     calibration_artifact="The same change appears in field stars.")
        why.append("Repeated samples in the same band can separate brightness changes from wavelength and calibration effects.")
    if tests:
        available = eligible_count(selection)
        selected = selection.get("n_selected", len(result.get("measurements") or []))
        no_more = available is not None and selected >= available
        cap = min(64, n_now * 2)
        blocked = ("All eligible indexed exposures for this selection were already chosen." if no_more else
                   "Already at the 64-image cap. Narrow the detector selection or change the date range." if cap <= n_now else None)
        if available is not None:
            why.append(f"The recorded selection used {selected} of {available} eligible exposures across {selection.get('n_epochs_available', 'unknown')} indexed epochs.")
        if saturated:
            why.append("Repeated exposures in these detectors may saturate again.")
        why.append("More images do not guarantee new epochs or usable measurements.")
        add("more_epochs", f"Sample up to {cap} exposures", {"max_observations": cap}, " ".join(why), tests, blocked=blocked, low=saturated)
        if any(opts.get(k) is not None for k in ("mjd_start", "mjd_end")):
            add("extend_dates", "Search the full indexed date range", {"mjd_start": None, "mjd_end": None},
                "Release the date filter while keeping the observation cap. Widely separated visits can resolve a short baseline.",
                tests, low=saturated)
    if saturated:
        why_sat = f"{sat} of {len(meas)} measured exposures carry saturation or non-linearity flags. "
        predictions = {"detector_saturation": "The core becomes usable in another detector.",
                       "intrinsic_variability": "Brightness still changes in repeated, unsaturated measurements."}
        if (result.get("reference") or {}).get("status") == "RESOLVED" and motion:
            predictions["catalogue_motion"] = "Reliable centroids follow the predicted trajectory."
        add("other_detectors", "Test unused detectors", {"detectors": others},
            why_sat + "A different wavelength may give usable pixels. Compare changes only within matching bands.",
            predictions,
            blocked=None if others else "All six detectors were already in the search. Inspect the usable subset or check an independent survey.")
    ctl = ref.get("n_control_series_completed") or 0
    minimum = ref.get("minimum_stars") or MIN_CONTROL_SERIES
    if var and ctl < minimum and not saturated:
        size = (result.get("cutout") or {}).get("size_deg") or opts.get("cutout_size_deg") or target.get("cutout_size_deg") or .1
        wider = min(.3, round(size * 1.5, 6))
        add("more_control_stars", f"Expand the comparison field to {wider:g}°", {"cutout_size_deg": wider},
            (f"{ctl} of at least {minimum} matched stars for the selected series. " if ref.get("minimum_stars") else
             f"{ctl} completed comparison series. ") +
            f"A wider cutout may include more isolated stars. Up to {MAX_CONTROL_STARS} can be tested on the same visits and band.",
            {"calibration_artifact": "Several comparison stars show the same change.",
             "intrinsic_variability": "The target departs from the scatter of the field stars."},
            low=not var.get("n_points_usable") or (result.get("field_catalogue") or {}).get("status") == "FAILED",
            blocked=("The number of bands tested requires more stars than the field limit. Check an independent time series."
                     if minimum > MAX_CONTROL_STARS else "Already at the 0.30° analysis width." if wider <= size else None),
            size_factor=(wider / size) ** 2)
    if (result.get("discovery") or {}).get("outcome") == "NO_OBSERVATIONS" and (others or opts.get("mjd_start") or opts.get("mjd_end")):
        add("relax_filters", "Check all detectors and dates", {"detectors": list(range(1, 7)), "mjd_start": None, "mjd_end": None},
            "The filtered inventory contained no exposures. Test whether the filters explain that gap.",
            {"selection_gap": "Other dates or detectors cover this position.", "coverage_gap": "The broader search still returns no observations."})
    if any("deblend" in str(t).lower() for h in result.get("hypotheses") or [] for t in h.get("tests_unavailable") or []):
        add("deblending", "Separate overlapping sources", {}, "Nearby light could shift the centroid or change the measured brightness.",
            {"blending": "Component fluxes or centroids differ."}, blocked="No validated multi-source fit is available for these images.")
    acts.sort(key=lambda a: (not a["available"], a["expected_value"] == "LOW", -a["priority"]["open_hypotheses_addressed"], a["cost"]["new_products_max"]))
    return acts


def plan(engine, target_id: str, *, budget_products: int = 32, snapshot: dict | None = None) -> dict:
    svc = engine.data_service()
    db = _db(svc)
    res = snapshot if snapshot is not None else engine.target_result(target_id)
    version = res.get("investigation_id")
    if not version or (res.get("target") or {}).get("target_id") != target_id:
        raise HeimdallError.of(ErrorCode.INPUT_INVALID, "the investigation does not belong to this target")
    acts = propose(res, svc)
    now = now_iso(svc.clock())
    for a in acts:
        db.execute("INSERT OR IGNORE INTO followup_actions(action_id,target_id,kind,params,state,from_investigation,est_products,est_bytes,created_at,updated_at) "
                   "VALUES(?,?,?,?,?,?,?,?,?,?)", (a["action_id"], target_id, a["kind"], json.dumps(a["params"], sort_keys=True),
                                                   "PROPOSED" if a["available"] else "UNAVAILABLE", version, a["cost"]["new_products_max"],
                                                   a["cost"]["estimated_bytes"], now, now))
    _refresh(svc, version)
    rows = {r["action_id"]: dict(r) for r in db.query("SELECT * FROM followup_actions WHERE from_investigation=?", (version,))}
    spent = sum(r["est_products"] or 0 for r in rows.values() if r["state"] in ("SUBMITTING", "SUBMITTED", "DONE"))
    for a in acts:
        r = rows[a["action_id"]]
        a["state"], a["job_id"], a["outcome"] = r["state"], r["job_id"], json.loads(r["outcome"]) if r["outcome"] else None
        a["within_budget"] = spent + a["cost"]["new_products_max"] <= budget_products
    runnable = [a for a in acts if a["state"] == "PROPOSED" and a["within_budget"]]
    states = {a["state"] for a in acts}
    stop = (None if runnable else
            "No additional SPHEREx run is indicated by the recorded limits." if not acts else
            "No runnable actions. Review the limits for each test." if states <= {"UNAVAILABLE"} else
            f"The remaining requests exceed this version's budget of {budget_products} cutouts." if "PROPOSED" in states else
            "A follow-up is already in progress." if states & {"SUBMITTED", "SUBMITTING"} else "All available requests have been submitted.")
    return {"schema": FOLLOWUP_SCHEMA, "target_id": target_id, "from_investigation": version, "open_hypotheses": _open(res),
            "budget": {"new_products": budget_products, "committed": spent}, "actions": acts, "next_action": runnable[0]["action_id"] if runnable else None,
            "stopping_reason": stop}


def _refresh(svc, version: str) -> None:
    from .dataservice.schemas import TERMINAL
    # Submissions only consult local state. After a crash reconnect the reservation to its deterministic job or release it.
    for r in svc.db.query("SELECT * FROM followup_actions WHERE from_investigation=? AND state IN ('SUBMITTING','SUBMITTED')", (version,)):
        job = svc.jobs.get(r["job_id"]) if r["job_id"] else None
        if r["state"] == "SUBMITTING":
            if r["updated_at"] >= now_iso(svc.clock() - timedelta(minutes=5)):
                continue
            svc.db.execute("UPDATE followup_actions SET state=?,job_id=?,updated_at=? WHERE action_id=? AND state='SUBMITTING' AND updated_at=?",
                           ("SUBMITTED" if job else "PROPOSED", job["job_id"] if job else None, now_iso(svc.clock()), r["action_id"], r["updated_at"]))
        if job and job["state"] in TERMINAL:
            out = {"job_state": job["state"].value, "investigation_id": (job["result"] or {}).get("investigation_id"),
                   "status": (job["result"] or {}).get("status")}
            svc.db.execute("UPDATE followup_actions SET state='DONE', outcome=?, updated_at=? WHERE action_id=? AND state='SUBMITTED'",
                           (json.dumps(out), now_iso(svc.clock()), r["action_id"]))


def _inputs(engine, r):
    from .targets import prepare
    from .targets.investigate import TargetOptions
    from .targets.registry import TargetSpec, get_target
    res = prepare.saved_version(engine.data_service(), r["from_investigation"])
    if res is None:  # older stores with just latest.json
        res = engine.target_result(r["target_id"], missing_ok=True)
    if (not res or res.get("investigation_id") != r["from_investigation"]
            or (res.get("target") or {}).get("target_id") != r["target_id"]):
        raise HeimdallError.of(ErrorCode.INPUT_INVALID, "the original investigation is unavailable. Reopen a saved version and plan from there")
    action = next((a for a in propose(res) if a["action_id"] == r["action_id"] and a["available"]), None)
    if not action or action["cost"]["new_products_max"] != r["est_products"] or action["params"] != json.loads(r["params"]):
        raise HeimdallError.of(ErrorCode.INPUT_INVALID, "this action has changed. Refresh the follow-up plan")
    target = res["target"]
    if r["target_id"].startswith("COORD-"):
        if target.get("seed_ra_deg") is None or target.get("seed_dec_deg") is None:
            raise HeimdallError.of(ErrorCode.INPUT_INVALID, "the precise input position is missing")
        spec = TargetSpec.from_coordinates(target["seed_ra_deg"], target["seed_dec_deg"], category=target["category"])
        if spec.target_id != r["target_id"]:
            raise HeimdallError.of(ErrorCode.INPUT_INVALID, "saved coordinates disagree with the investigation identifier")
    else:
        spec = get_target(r["target_id"])
    base = {k: v for k, v in (res.get("options") or {}).items() if k in TargetOptions.__dataclass_fields__}
    opts = TargetOptions(**{k: tuple(v) if isinstance(v, list) else v for k, v in (base | action["params"] | {"save": True}).items()})
    return spec, opts


def run(engine, action_id: str, *, budget_products: int = 32) -> dict:
    """Reserve the full cutout cap atomically before any worker can be queued for this plan."""
    from .targets import prepare
    svc = engine.data_service()
    db = _db(svc)
    query = "SELECT * FROM followup_actions WHERE action_id=?"
    r = db.one(query, (action_id,))
    if r is None:
        raise HeimdallError.of(ErrorCode.INPUT_INVALID, f"unknown follow-up action {action_id}. Plan first")
    _refresh(svc, r["from_investigation"])
    with db.transaction() as tx:
        r = tx.conn.execute(query, (action_id,)).fetchone()
        if r["state"] != "PROPOSED":
            return {"action_id": action_id, "state": r["state"], "job_id": r["job_id"] if r["state"] != "SUBMITTING" else None,
                    "outcome": json.loads(r["outcome"]) if r["outcome"] else None, "note": "No job added. Existing actions are never repeated."}
        spent = tx.conn.execute("SELECT COALESCE(SUM(est_products),0) FROM followup_actions WHERE from_investigation=? "
                                "AND state IN ('SUBMITTING','SUBMITTED','DONE')", (r["from_investigation"],)).fetchone()[0]
        if spent + (r["est_products"] or 0) > budget_products:
            return {"action_id": action_id, "state": "PROPOSED", "note": f"over budget ({spent} + {r['est_products']} > {budget_products} cutouts)"}
        spec, opts = _inputs(engine, r)
        expected = svc.jobs.job_id(prepare.KIND_TARGET, {"spec": spec.to_dict(), "options": opts.to_dict()})
        tx.conn.execute("UPDATE followup_actions SET state='SUBMITTING',job_id=?,updated_at=? WHERE action_id=?",
                        (expected, now_iso(svc.clock()), action_id))
    try:
        st = prepare.request_investigation(svc, spec, opts, settings=engine.settings, config=engine.config, registry=engine.validation,
                                           store=engine.store, analyse_inline=False)
    except Exception:
        db.execute("UPDATE followup_actions SET state='PROPOSED', job_id=NULL WHERE action_id=? AND state='SUBMITTING'", (action_id,))
        raise
    job_id = (st.get("job") or {}).get("job_id")
    state = "SUBMITTED" if job_id else "DONE"
    outcome = None if job_id else json.dumps({"investigation_id": st.get("investigation_id"), "note": "served from a stored identical result"})
    db.execute("UPDATE followup_actions SET state=?, job_id=?, outcome=?, updated_at=? WHERE action_id=?", (state, job_id, outcome, now_iso(svc.clock()), action_id))
    return {"action_id": action_id, "state": state, "job_id": job_id, "investigation_id": st.get("investigation_id"),
            "data_status": {k: st.get(k) for k in ("readiness", "message", "must_resubmit")}}
