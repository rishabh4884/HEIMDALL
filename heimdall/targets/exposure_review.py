"""Read-only review of exposure-level image fits and sampling in a frozen target investigation."""

from __future__ import annotations

import json
import math
from collections import Counter
from datetime import UTC, datetime
from itertools import pairwise
from statistics import median

from ..pipeline.results import canonical_hash
from .control_series import gaia_id
from .fit_model import _logfit, fit_review
from .measure import SATURATION_FLAGS

LEGACY = "exposure-review/1"
PREVIOUS = "exposure-review/2"
METHOD = "exposure-review/3"
METHODS = (LEGACY, PREVIOUS, METHOD)
SCOPES = ("full", "image_fit", "motion_sampling")
K = 3
MAX_SNR_RATIO = 3.0
FIT_RATIO = 2.0


def positive(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x) and x > 0


def _fit(observation: dict, target_source: str | None, *, legacy=False):
    f = observation.get("forced") or {}
    if observation.get("status") != "MEASURED" or f.get("status") != "MEASURED":
        return None, "No usable forced fit"
    if observation.get("saturation_risk") or set(observation.get("flags") or []) & set(SATURATION_FLAGS):
        return None, "Saturation or detector quality flags"
    snr, chi = f.get("snr"), f.get("chi2_red")
    wave, width = f.get("wavelength_um"), f.get("bandwidth_um")
    if not all(positive(v) for v in (snr, chi, wave, width)) or snr < 3:
        return None, "Insufficient fit information or signal-to-noise"
    if not legacy and not _logfit(f, ""):
        return None, "Saturation or detector quality flags"
    # Repeated rows for a Gaia source cannot provide independent control stars.
    controls = observation.get("control_fluxes") or []
    def identity(c):
        sid = c.get("gaia_source_id")
        return str(sid or "") if legacy else gaia_id(sid)
    ids = Counter(identity(c) for c in controls)
    candidates = []
    for c in controls:
        sid = identity(c)
        if not sid or sid == target_source or ids[sid] != 1:
            continue
        if not legacy:
            if not _logfit(c, sid):
                continue
            c = dict(c, gaia_source_id=sid)
        cs, cw, cb, cc = (c.get(k) for k in ("snr", "wavelength_um", "bandwidth_um", "chi2_red"))
        if not all(positive(v) for v in (cs, cw, cb, cc)) or cs < 3:
            continue
        if abs(cw - wave) > .5 * min(width, cb) or max(cs, snr) / min(cs, snr) > MAX_SNR_RATIO:
            continue
        candidates.append((abs(math.log(cs / snr)), sid, c))
    if len(candidates) < K:
        return None, "Fewer than three matched comparison stars"
    neighbours = [c for _, _, c in sorted(candidates, key=lambda x: x[:2])[:K]]
    expected = median(c["chi2_red"] for c in neighbours)
    ratio = chi / expected
    if not math.isfinite(ratio):
        return None, "Fit ratio exceeds numerical range"
    raw_flag = ratio >= FIT_RATIO and chi > max(c["chi2_red"] for c in neighbours)
    limits = {}
    if not legacy:
        values = [c["snr"] for _, _, c in candidates]
        limits = {"peer_snr_range": [min(values), max(values)], "bracketed": min(values) <= snr <= max(values),
                  "baseline_flagged": raw_flag}
    return {**limits, "obs_id": observation["obs_id"], "mjd": observation.get("mjd"), "detector": observation.get("detector"),
            "wavelength_um": wave, "target_snr": snr, "target_chi2_red": chi, "control_median_chi2_red": expected,
            "ratio": ratio, "n_matched": len(candidates), "flagged": raw_flag and limits.get("bracketed", True),
            "controls": [{k: c[k] for k in ("gaia_source_id", "snr", "chi2_red", "wavelength_um")} for c in neighbours]}, None


def _image_fit(doc: dict, measurements: list[dict], *, legacy=False, pooled=True) -> dict:
    ref = doc.get("reference") or {}
    source = str(ref.get("source_id") or "").removeprefix("Gaia DR3 ") if ref.get("catalogue") == "Gaia DR3" else None
    if not legacy:
        source = gaia_id(source)
    variability = (doc.get("analyses") or {}).get("variability") or {}
    excluded = {p["obs_id"] for p in variability.get("light_curve") or []
                if p.get("obs_id") and p.get("usable") is False}
    skipped = []
    ranked = []
    counts = Counter(m["obs_id"] for m in measurements)
    for m in measurements:
        row, reason = _fit(m, source, legacy=legacy)
        if not legacy and counts[m["obs_id"]] > 1:
            row, reason = None, "Repeated exposure identifier"
        if row and m["obs_id"] in excluded:
            row, reason = None, "The saved light curve excludes this measurement"
        if row:
            ranked.append(row)
        else:
            skipped.append({"obs_id": m["obs_id"], "reason": reason})
    extra = {} if legacy else {"learning": fit_review(measurements, source, ranked, pooled=pooled)}
    ranked.sort(key=lambda x: (-x.get("review_ratio", x["ratio"]), x["obs_id"]))
    method = "Nearest-neighbour regression of point-source fit quality" if legacy else "Field comparison of point-source fits with held-out stars"
    return {**extra, "method": method, "n_neighbours": K,
            "max_snr_ratio": MAX_SNR_RATIO, "min_fit_ratio": FIT_RATIO, "ranked": ranked, "skipped": skipped,
            "limitation": "An unusually poor image fit can reflect source structure, crowding, masking or the PSF model. This is an exploratory review priority."}


def _motion_sampling(doc: dict, measurements: list[dict]) -> dict:
    ids = {m["obs_id"] for m in measurements}
    track = (doc.get("analyses") or {}).get("motion") or {}
    points = sorted((p["mjd"], p["obs_id"]) for p in track.get("track") or []
                    if p.get("obs_id") in ids and isinstance(p.get("mjd"), (int, float)) and math.isfinite(p["mjd"]))
    pairs = [(b[0] - a[0], a, b) for a, b in pairwise(points) if b[0] > a[0] and b[1] != a[1]]
    if not pairs:
        return {"reason": "The saved motion track needs at least two exposures at distinct times."}
    gap, first, last = max(pairs, key=lambda row: row[0])
    return {"gap_days": gap, "from_obs": first[1], "to_obs": last[1], "from_mjd": first[0], "to_mjd": last[0],
            "track_points": len(points), "baseline_days": points[-1][0] - points[0][0]}


def review(doc: dict, scope: str = "full", *, method=METHOD) -> dict:
    if method not in METHODS:
        raise ValueError("Unknown exposure review method")
    if scope not in SCOPES:
        raise ValueError("Unknown exposure review scope")
    ms = [m for m in doc.get("measurements") or [] if m.get("obs_id")]
    result = {"method_version": method, "investigation_id": doc["investigation_id"], "target_name": (doc.get("target") or {}).get("name"),
              "data_origin": doc.get("data_origin"), "scope": scope, "n_exposures": len(ms)}
    if scope in ("full", "image_fit"):
        result["image_fit"] = _image_fit(doc, ms, legacy=method == LEGACY, pooled=method == METHOD)
    if scope in ("full", "motion_sampling"):
        result["motion_sampling"] = _motion_sampling(doc, ms)
    return result


def save_review(db, doc: dict, scope: str) -> tuple[dict, bool]:
    """Publish an immutable result once, even for concurrent requests or client retries."""
    rid = "review:" + canonical_hash([METHOD, doc["investigation_id"], scope]).split(":")[-1][:24]
    existing = db.one("SELECT result FROM exposure_reviews WHERE review_id=?", (rid,))
    if existing:
        return json.loads(existing["result"]), False
    result = review(doc, scope)
    result.update(review_id=rid, created_at=datetime.now(UTC).isoformat(), origin="requested")
    with db.transaction() as conn:
        changed = conn.execute("""INSERT INTO exposure_reviews(review_id,investigation_id,target_name,scope,created_at,result)
                                  VALUES(?,?,?,?,?,?) ON CONFLICT(review_id) DO NOTHING""",
                               (rid, doc["investigation_id"], result["target_name"], scope, result["created_at"],
                                json.dumps(result, allow_nan=False))).rowcount
        stored = conn.execute("SELECT result FROM exposure_reviews WHERE review_id=?", (rid,)).fetchone()
    return json.loads(stored["result"]), bool(changed)
