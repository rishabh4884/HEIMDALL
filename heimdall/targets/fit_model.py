"""Learn fit-quality trends from repeated comparison stars in one local field.

The response is log reduced chi-square, not the physical nature of a source.
Identities, target outcomes and field names never enter the regression. Each
star is kept out of every training exposure when scoring its predictions.
"""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from dataclasses import dataclass
from statistics import median

import numpy as np

from .control_series import finite, gaia_id
from .measure import SATURATION_FLAGS

ORIGINAL_MODEL = "field_fit/1"
MODEL = "field_fit/2"
MIN_STARS = 6
MIN_PREDICTIONS = 12
MIN_PEERS = 5
MIN_GAIN = 0.10
MAX_DISTANCE = math.log(3.0)
MIN_PAIR = math.log(1.2)


@dataclass(frozen=True)
class Fit:
    star: str
    x: float
    y: float
    wavelength: float
    width: float


def _logfit(row, sid):
    snr, chi, wave, width = (row.get(k) for k in ("snr", "chi2_red", "wavelength_um", "bandwidth_um"))
    if not all(finite(x) and x > 0 for x in (snr, chi, wave, width)) or snr < 3:
        return None
    if (
        row.get("status", "MEASURED") != "MEASURED"
        or row.get("saturation_risk")
        or any(
            set(row.get(k) or []) & set(SATURATION_FLAGS)
            for k in ("flags", "peak_flags", "footprint_warning_flags")
        )
    ):
        return None
    return Fit(sid, math.log(snr), math.log(chi), wave, width)


def _same_band(a, b):
    return abs(a.wavelength - b.wavelength) <= 0.5 * min(a.width, b.width)


def _fields(measurements, target):
    """Each exposure belongs to exactly one detector, release and processing version."""
    counts = Counter(m.get("obs_id") for m in measurements)
    groups = defaultdict(dict)
    for m in measurements:
        obs = m.get("obs_id")
        if not obs or counts[obs] != 1 or m.get("status") != "MEASURED" or not m.get("detector"):
            continue
        key = (str(m["detector"]), m.get("release") or "", m.get("pipeline_version") or "")
        if not all(key):
            continue  # Older records lack the information needed to pool images safely.
        controls = m.get("control_fluxes") or []
        ids = Counter(gaia_id(c.get("gaia_source_id")) for c in controls)
        valid = {}
        for row in controls:
            sid = gaia_id(row.get("gaia_source_id"))
            if not sid or sid == target or ids[sid] != 1:
                continue
            fit = _logfit(row, sid)
            if fit:
                valid[sid] = fit
        if valid:
            groups[key][obs] = dict(sorted(valid.items()))
    return {k: dict(sorted(v.items())) for k, v in sorted(groups.items())}


def _pair_slopes(frames):
    """Within-image contrasts cancel exposure offsets. One median per pair limits the weight of repeated stars."""
    by_pair = defaultdict(list)
    for fields in frames.values():
        stars = list(fields.values())
        for j, a in enumerate(stars):
            for b in stars[j + 1 :]:
                if abs(a.x - b.x) < MIN_PAIR or not _same_band(a, b):
                    continue
                by_pair[a.star, b.star].append((a.y - b.y) / (a.x - b.x))
    return [(a, b, median(vals)) for (a, b), vals in by_pair.items()]


def _slope(pairs, held_out=None):
    use = [v for a, b, v in pairs if held_out != a and held_out != b]
    if len(use) < MIN_STARS:
        return None
    # A constant trend and a quadratic increase in S/N are the bounds of this model family.
    return min(2.0, max(0.0, median(use)))


def _predict(target, stars, slope):
    if slope is None:
        return None
    nearby = sorted(
        (abs(v.x - target.x), v.star, v)
        for v in stars.values()
        if v.star != target.star and _same_band(target, v) and abs(v.x - target.x) <= MAX_DISTANCE
    )
    if len(nearby) < 3:
        return None
    peers = [v for _, _, v in nearby]
    if not min(v.x for v in peers) <= target.x <= max(v.x for v in peers):
        return None
    return {
        "trend": median(v.y + slope * (target.x - v.x) for v in peers),
        "constant": median(v.y for v in peers),
        "nearest": median(v.y for v in peers[:3]),
        "peer_ids": [v.star for v in peers],
    }


def _score(frames, pairs):
    # Each fold excludes the held star from the trend, matching, normalisation and baseline fits.
    folds = {}
    for sid in sorted({s for row in frames.values() for s in row}):
        slope = _slope(pairs, sid)
        errors, images = [], []
        for obs, stars in frames.items():
            if sid not in stars:
                continue
            pred = _predict(stars[sid], stars, slope)
            if pred:
                images.append(obs)
                errors.append([abs(pred[k] - stars[sid].y) for k in ("trend", "constant", "nearest")])
        if errors:
            folds[sid] = {
                "star": sid,
                "training_slope": slope,
                "n": len(errors),
                "images": images,
                "errors": np.median(np.array(errors), axis=0).tolist(),
            }
    return list(folds.values())


def _select(frames):
    pairs = _pair_slopes(frames)
    slope = _slope(pairs)
    folds = _score(frames, pairs)
    n = sum(f["n"] for f in folds)
    tested_images = len({o for fold in folds for o in fold["images"]})
    result = {
        "n_images": len(frames),
        "n_stars": len({s for frame in frames.values() for s in frame}),
        "n_pairs": len(pairs),
        "n_tested_stars": len(folds),
        "n_predictions": n,
        "slope": slope,
        "folds": folds,
        "n_tested_images": tested_images,
        "error_order": ["trend", "constant", "nearest"],
    }
    if not folds:
        return {
            **result,
            "status": "INSUFFICIENT_SUPPORT",
            "reason": "No held-out stars have enough same-band neighbours on both sides in signal-to-noise.",
        }
    scores = np.array([fold["errors"] for fold in folds])
    err = np.median(scores, axis=0)
    better = int(np.sum((scores[:, 0] < scores[:, 1]) & (scores[:, 0] < scores[:, 2])))
    best = float(min(err[1:]))
    gain = float(1 - err[0] / best) if best > 0 else None
    result.update(median_log_errors=err.tolist(), gain=gain, n_beating_both=better)
    if tested_images < 2 or len(folds) < MIN_STARS or n < MIN_PREDICTIONS:
        return {
            **result,
            "status": "INSUFFICIENT_SUPPORT",
            "reason": f"Selection requires two images, {MIN_STARS} distinct held-out stars and {MIN_PREDICTIONS} predictions.",
        }
    constant_wins = int(np.sum(scores[:, 1] < scores[:, 2]))
    constant_gain = float(1 - err[1] / err[2]) if err[2] > 0 else None
    result.update(constant_gain=constant_gain, n_constant_wins=constant_wins)
    if slope is not None and gain is not None and gain >= MIN_GAIN and better * 2 > len(folds):
        return {
            **result,
            "status": "USE_TREND",
            "reason": "The trend reduced held-out error and beat both comparisons for a majority of stars.",
        }
    if constant_gain is not None and constant_gain >= MIN_GAIN and constant_wins * 2 > len(folds):
        return {
            **result,
            "status": "USE_MEDIAN",
            "reason": "All matched peers predicted held-out fits better than the three nearest. The slope did not earn a place.",
        }
    return {
        **result,
        "status": "KEEP_BASELINE",
        "reason": "Neither alternative improved enough on the three nearest stars.",
    }


def _exposure_shifts(frames):
    """Check field-wide residual changes, even when every target value is censored.

    Compare repeated stars separately. This check is an instrument diagnostic,
    so it allows different wavelengths on one detector and records that caveat.
    """
    by_star = defaultdict(list)
    for obs, stars in frames.items():
        for sid, p in stars.items():
            by_star[sid].append((obs, p))
    rows = []
    for obs, stars in frames.items():
        deltas = []
        reference_counts = Counter()
        band_counts = Counter()
        for sid, point in stars.items():
            others = [(o, p) for o, p in by_star[sid] if o != obs and abs(point.x - p.x) <= math.log(2.0)]
            if len(others) < 2:
                continue
            reference_counts.update(o for o, _ in others)
            band_counts.update(o for o, p in others if _same_band(point, p))
            deltas.append(
                {
                    "star": sid,
                    "references": [o for o, _ in others],
                    "log_ratio": point.y - median(p.y for _, p in others),
                }
            )
        if len(deltas) < MIN_PEERS:
            continue
        delta = median(x["log_ratio"] for x in deltas)
        above = sum(x["log_ratio"] > 0 for x in deltas)
        if abs(delta) > 700:
            continue
        best = min(reference_counts, key=lambda o: (-band_counts[o], -reference_counts[o], o))
        rows.append(
            {
                "obs_id": obs,
                "matched": len(deltas),
                "higher": above,
                "ratio": math.exp(delta),
                "flagged": delta >= math.log(2.0) and 4 * above >= 3 * len(deltas),
                "stars": deltas,
                "reference_image": {
                    "obs_id": best,
                    "shared": reference_counts[best],
                    "matched_band": band_counts[best],
                },
            }
        )
    return rows


def _prediction(model, query, stars):
    """Fall back to the existing three-star comparison outside the validated range."""
    key = {"USE_TREND": "trend", "USE_MEDIAN": "constant"}.get(model["status"])
    if key and query:
        pred = _predict(query, stars, model["slope"])
        if pred and abs(pred[key]) <= 700 and abs(query.y - pred[key]) <= 700:
            return pred[key], pred["peer_ids"]
    return None


def _pooled_prediction(query, stars):
    """The pre-specified fallback, conditional on local two-sided S/N support."""
    if query is None:
        return None
    # With zero slope _predict returns a within-image median without
    # pretending the group has a trained trend.
    p = _predict(query, stars, 0.0)
    if not p or len(p["peer_ids"]) < MIN_PEERS:
        return None
    value = p["constant"]
    if abs(value) > 700 or abs(query.y - value) > 700:
        return None
    return value, p["peer_ids"]


def _peer_check(query, stars, ids, slope, selected):
    """Delete each reference once at fixed response slope, recomputing the three-star gate."""
    peers = [stars[k] for k in ids]
    trials = []
    for omit in peers:
        # The original peer IDs are sorted by distance in S/N. Never add a
        # more distant star from outside the qualified set.
        rest = [p for p in peers if p.star != omit.star]
        if len(rest) < 3 or not min(p.x for p in rest) <= query.x <= max(p.x for p in rest):
            continue
        log_value = median(p.y + slope * (query.x - p.x) for p in rest)
        if abs(query.y - log_value) > 700:
            continue
        ratio = math.exp(query.y - log_value)
        flag = ratio >= 2 and query.y > max(p.y for p in rest[:3])
        trials.append({"star": omit.star, "ratio": ratio, "flagged": flag})
    return {
        "n_eligible": len(trials),
        "n_without_support": len(ids) - len(trials),
        "n_flagged": sum(r["flagged"] for r in trials),
        "changes": [r["star"] for r in trials if r["flagged"] != selected],
        "trials": trials,
    }


def fit_review(measurements, target_id, ranked, *, pooled=True):
    """Select on control stars only. Predictions never change the stored photometry or claim."""
    groups = _fields(measurements, gaia_id(target_id))
    forced = {m["obs_id"]: m.get("forced") or {} for m in measurements if m.get("obs_id")}
    by_obs = {r["obs_id"]: r for r in ranked}
    models, shifts, applied = [], [], 0
    n_pooled = 0
    for (detector, release, version), frames in groups.items():
        model = _select(frames)
        if pooled:
            model["fallback"] = (
                "Median of at least five matched stars bracketing the target in S/N. Otherwise use the nearest three."
            )
            if model["status"] == "KEEP_BASELINE":
                model["reason"] = (
                    "Neither alternative met the local training criteria. Use the standard within-image comparison."
                )
        key = {"detector": detector, "release": release, "pipeline_version": version}
        models.append({**key, **model})
        shifts.extend({**key, **row} for row in _exposure_shifts(frames))
        for obs, stars in frames.items():
            if obs not in by_obs:
                continue
            row = by_obs[obs]
            row.update(
                model_index=len(models) - 1, review_ratio=row["ratio"], prediction_method="NEAREST_THREE"
            )
            query = _logfit(forced[obs], "")
            pred = _prediction(model, query, stars)
            fallback = False
            if pooled and not pred and row["bracketed"]:
                pred = _pooled_prediction(query, stars)
                fallback = bool(pred)
            if not pred:
                if model["status"] in ("USE_TREND", "USE_MEDIAN"):
                    row["model_limit"] = "The local model has no support at this signal-to-noise."
                continue
            value, peers = pred
            ratio = math.exp(query.y - value)
            trend = not fallback and model["status"] == "USE_TREND"
            row.update(
                prediction_method="POOLED_MEDIAN"
                if fallback
                else "ROBUST_TREND"
                if trend
                else "MATCHED_MEDIAN",
                predicted_chi2_red=math.exp(value),
                review_ratio=ratio,
                prediction_peers=peers,
                flagged=ratio >= 2.0 and row["target_chi2_red"] > max(c["chi2_red"] for c in row["controls"]),
            )
            if pooled:
                row["method_disagreement"] = row["flagged"] != row["baseline_flagged"]
                row["peer_check"] = _peer_check(
                    query, stars, peers, model["slope"] if trend else 0.0, row["flagged"]
                )
            if fallback:
                n_pooled += 1
            else:
                applied += 1
    return {
        "method": MODEL if pooled else ORIGINAL_MODEL,
        **(
            {
                "n_pooled": n_pooled,
                "n_disagreements": sum(r.get("method_disagreement", False) for r in ranked),
                "n_peer_sensitive": sum(bool((r.get("peer_check") or {}).get("changes")) for r in ranked),
            }
            if pooled
            else {}
        ),
        "models": models,
        "n_applied": applied,
        "field_checks": sorted(shifts, key=lambda row: (-row["ratio"], row["obs_id"])),
        "scope": "Review priority only. Each scoring fold holds out every image of one star. "
        "The scores select the model and do not measure its accuracy on another field.",
        "field_scope": "Each comparison uses the same stars on this detector and processing version, "
        "at similar signal-to-noise in at least two other images. Filter changes and crowding can also affect the fit.",
    }
