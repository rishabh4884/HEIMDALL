"""Independent, quality-screened visit summaries. Never combine different instruments or bands."""

from __future__ import annotations

import math
from collections import Counter
from itertools import combinations
from statistics import median

from .survey_match import BANDS

VISIT_GAP_DAYS = 5.0
MIN_SAMPLES = 3
MIN_VISITS = 3
REVIEW_FLOOR_MAG = .03
MIN_DELTA_MAG = .10
MAX_PAIRS = 12_000


def _sample(matches, band):
    return [m for m in matches if m["bands"][band]["accepted"]]


def _summary(matches, name):
    rows = _sample(matches, name)
    if not rows:
        return {"n": 0, "eligible": False, "median_mag": None}
    mags = [m["bands"][name]["mag"] for m in rows]
    errors = [m["bands"][name]["sigma"] for m in rows]
    centre = median(mags)
    scatter = 1.4826 * median(abs(x - centre) for x in mags)
    # A screening scale, not an independent-error confidence interval. Visits can carry common systematics.
    scale = max(REVIEW_FLOOR_MAG, 1.2533 * max(scatter, median(errors)) / math.sqrt(len(mags)))
    return {"n": len(rows), "median_mag": centre, "mad_sigma_mag": scatter, "median_error_mag": median(errors),
            "review_scale_mag": scale, "eligible": len(rows) >= MIN_SAMPLES,
            "representative": min(rows, key=lambda r: (abs(r["bands"][name]["mag"] - centre), r["id"]))["id"]}


def _visits(matches):
    groups = []
    for row in sorted(matches, key=lambda r: (r["mjd"], r["id"])):
        if not groups or row["mjd"] - groups[-1][-1]["mjd"] > VISIT_GAP_DAYS:
            groups.append([])
        groups[-1].append(row)
    visits = []
    for idx, rows in enumerate(groups):
        for row in rows:
            row["visit"] = idx
        visits.append({"index": idx, "mjd": median(r["mjd"] for r in rows), "start_mjd": rows[0]["mjd"], "end_mjd": rows[-1]["mjd"],
                       "n_frames": len(rows), "bands": {name: _summary(rows, name) for name in BANDS["neowise"]}})
    return visits


def _pairs(visits):
    eligible = {b: [v for v in visits if v["bands"][b]["eligible"]] for b in BANDS["neowise"]}
    trials = sum(math.comb(len(v), 2) for v in eligible.values() if len(v) >= MIN_VISITS)
    checks = {band: {"eligible_visits": len(group), "pairs": 0, "strongest": None, "flagged_pairs": 0} for band, group in eligible.items()}
    if trials > MAX_PAIRS:
        return checks, None, "PAIR_BUDGET_EXCEEDED"
    flags = {}
    for band, group in eligible.items():
        if len(group) < MIN_VISITS:
            continue
        out = checks[band]
        for left, right in combinations(group, 2):
            a, b = left["bands"][band], right["bands"][band]
            delta = b["median_mag"] - a["median_mag"]
            scale = math.hypot(a["review_scale_mag"], b["review_scale_mag"])
            z = abs(delta) / scale
            # This is a conditional Gaussian reference for triage, never an empirical false-alarm rate.
            adj = min(1., math.erfc(z / math.sqrt(2)) * trials)
            flag = z >= 5 and abs(delta) >= MIN_DELTA_MAG and adj <= .01
            pair = {"first": left["index"], "last": right["index"], "days": right["mjd"] - left["mjd"],
                    "delta_mag": delta, "scale_mag": scale, "score": z, "adjusted_gaussian_tail": adj, "review": flag}
            if not out["strongest"] or z > out["strongest"]["score"]:
                out["strongest"] = pair
            out["pairs"] += 1
            if flag:
                out["flagged_pairs"] += 1
                flags.setdefault((pair["first"], pair["last"]), {})[band] = pair
    both = [p for p in flags.values() if len(p) == 2 and p["W1"]["delta_mag"] * p["W2"]["delta_mag"] > 0]
    shared = max(both, key=lambda p: min(v["score"] for v in p.values()), default=None)
    return checks, shared, ("REVIEW" if flags else "NO_SCREEN_FLAG" if trials else "INSUFFICIENT_VISITS")


def summarise(catalogue: str, association: dict) -> dict:
    matches = association["matches"]
    counts = {}
    for b in BANDS[catalogue]:
        accepted = _sample(matches, b)
        exclusions = Counter(s for m in matches for s in m["bands"][b]["reasons"])
        counts[b] = {"n_accepted": len(accepted), "n_rejected": len(matches) - len(accepted), "exclusions": dict(exclusions),
                     "median_mag": median(m["bands"][b]["mag"] for m in accepted) if accepted else None}
    if catalogue == "2mass":
        colour = None
        if matches:
            j, k = matches[0]["bands"]["J"], matches[0]["bands"]["Ks"]
            if j["accepted"] and k["accepted"]:
                colour = {"j_minus_ks_mag": j["mag"] - k["mag"], "sigma_independent_mag": math.hypot(j["sigma"], k["sigma"])}
        return {"bands": counts, "colour": colour}
    visits = _visits(matches)
    checks, shared, status = _pairs(visits)
    return {"bands": counts, "visits": visits, "screen": {"status": status, "by_band": checks, "same_direction": shared,
            "pair_count": sum(d["pairs"] for d in checks.values()), "visit_gap_days": VISIT_GAP_DAYS, "min_samples_per_visit": MIN_SAMPLES,
            "min_eligible_visits": MIN_VISITS, "review_floor_mag": REVIEW_FLOOR_MAG, "minimum_delta_mag": MIN_DELTA_MAG,
            "interpretation": "Exploratory ranking only. Source extraction, changing blends, scan direction and calibration can mimic changes. "
                              "The adjusted Gaussian tail is a model reference, not an empirical false-alarm probability."}}
