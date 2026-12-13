"""Conditional one-pixel sensitivity of repeated local-scene fluxes.

Replace one native sample at a time by its omission from the local fixed-template
fit. Do not delete a pixel from multiple exposures at once. Recompute the
affected visit, its weight, inter-visit scatter and systematic floor. The
comparison field and off-position scales remain fixed. The nominal two-model
comparison in repeat_fit continues to use identical weights for both models.
"""

from __future__ import annotations

from collections import defaultdict

from .control_series import MIN_SNR, finite
from .repeat_fit import _epoch, _fit, _weights


def _deletions(scene):
    """Only complete, mask-consistent arrays earn full coverage.

    Older records contain the greatest flux shift only. A malformed full
    array may still have this one independently saved fit.
    """
    stamp = scene.get("stamp") or {}
    data = stamp.get("data_mjy_sr")
    size = stamp.get("size")
    base = scene.get("formal_sigma_ujy")
    if (
        not isinstance(size, int)
        or not 1 <= size <= 63
        or not isinstance(data, list)
        or len(data) != size * size
    ):
        return "MISSING", []
    if not finite(base) or base <= 0:
        return "MISSING", []
    indices = [k for k, x in enumerate(data) if finite(x)]
    if not indices:
        return "MISSING", []

    def valid(f, s):
        return finite(f) and finite(s) and s > 0 and s >= base * (1 - 1.0e-10) and finite(f / s)

    d = scene.get("pixel_omissions") or {}
    fs, ss = d.get("flux_ujy"), d.get("sigma_ujy")
    if (
        d.get("method") == "joint_pixel_omissions/1"
        and d.get("n") == len(indices)
        and all(isinstance(a, list) and len(a) == len(data) for a in (fs, ss))
        and all(valid(f, s) if finite(v) else f is None and s is None for f, s, v in zip(fs, ss, data))
    ):
        return "ALL_PIXELS", [(j, fs[j], ss[j]) for j in indices]
    one = scene.get("most_influential_pixel") or {}
    i, f, s = (one.get(k) for k in ("index", "flux_without_ujy", "sigma_without_ujy"))
    if type(i) is int and i in indices and valid(f, s):
        return "LARGEST_SHIFT_ONLY", [(i, f, s)]
    return "MISSING", []


def _combine(visits, fit):
    weights = _weights([v["sigma_ujy"] for v in visits])
    return _fit(visits, weights, fit["field_scale"], fit["common_systematic_fraction"])


def _case(obs, pixel, f, s, epoch, fit):
    return {
        "obs_id": obs,
        "index": pixel,
        "flux_without_ujy": f,
        "sigma_without_ujy": s,
        "epoch_snr": epoch["flux_ujy"] / epoch["sigma_ujy"],
        "snr": fit["snr"],
        "flux_ujy": fit["flux_ujy"],
        "sigma_ujy": fit["sigma_ujy"],
        "inflation": fit["inflation"],
        "unscaled_sigma_ujy": fit["unscaled_sigma_ujy"],
        "chi2": fit["chi2"],
        "dof": fit["dof"],
    }


def _screen(summary, estimate):
    """Explain sensitivity. Never convert a deletion into a new positive result."""
    ref = summary["reference"]
    low, high = summary["weakest"], summary["strongest"]
    if (ref["snr"] >= MIN_SNR) != (estimate["alternate"]["snr"] >= MIN_SNR):
        return (
            "WEIGHT",
            "Using the local fits’ own errors changes which side of 3σ the combined fit falls on.",
            low,
        )
    if ref["snr"] >= MIN_SNR > low["snr"]:
        cause = "Compare the refitted error and brightness."
        if low["inflation"] > ref["inflation"] and low["sigma_ujy"] > ref["sigma_ujy"]:
            cause = (
                "The fitted flux rises, but the visits disagree more and the error grows faster."
                if low["flux_ujy"] > ref["flux_ujy"]
                else "The visits disagree more, increasing the combined error."
            )
        elif low["flux_ujy"] >= ref["flux_ujy"]:
            cause = "The error grows faster than the brightness."
        return (
            "COMBINED_LOSS",
            "Omitting one detector pixel drops the combined local fit below 3σ. " + cause,
            low,
        )
    if high["snr"] >= MIN_SNR > ref["snr"]:
        return (
            "COMBINED_GAIN",
            "Omitting a pixel can raise the combined local fit above 3σ. That selected result cannot establish a signal.",
            high,
        )
    if low["snr"] <= -MIN_SNR < ref["snr"]:
        return (
            "NEGATIVE",
            "A pixel omission makes the combined local fit strongly negative. Inspect the background.",
            low,
        )
    shift = summary.get("large_shift")
    if shift:
        return (
            "BRIGHTNESS",
            "One pixel changes a local brightness by at least 3 original errors and 20%. Inspect it and compare another visit.",
            shift,
        )
    if len(estimate["epochs"]) == 2 and ref["snr"] >= MIN_SNR and summary.get("lost_visit"):
        return (
            "PRECISION",
            "A visit drops below 3σ without one pixel. The combined fit stays positive. Check how much precision that pixel supplied.",
            summary["lost_visit"],
        )
    return None, None, None


def pixel_stress(rows, measurements, fit):
    """Run only on the independently reweighted local model, never on censored bounds."""
    if "alternate" not in fit:
        return {
            "coverage": "UNAVAILABLE",
            "n_tests": 0,
            "reason": "The local fit is missing in at least one visit.",
        }
    grouped = defaultdict(list)
    for r in rows:
        grouped[r["epoch_index"]].append({**r, **r["alternate"], "alternate": None})
    order = sorted(grouped)
    baseline = [_epoch(key, grouped[key]) for key in order]
    ref = _combine(baseline, fit)
    result = {
        "coverage": "COMPLETE",
        "n_tests": 0,
        "reference": ref,
        "exposures": [],
        "n_below": 0,
        "n_at_or_above": 0,
    }
    weak, strong, shift, lost = None, None, None, None
    for j, key in enumerate(order):
        visit = baseline[j]
        for k, r in enumerate(grouped[key]):
            obs = r["obs_id"]
            scene = measurements[obs].get("local_scene") or {}
            scope, deletions = _deletions(scene)
            info = {"obs_id": obs, "coverage": scope, "n_tests": len(deletions)}
            result["exposures"].append(info)
            if scope != "ALL_PIXELS":
                result["coverage"] = "PARTIAL"
            if not deletions:
                continue
            base = scene["formal_sigma_ujy"]
            samples = []
            info["snr_by_pixel"] = [None] * len(scene["stamp"]["data_mjy_sr"])
            for index, f, s in deletions:
                replaced = list(grouped[key])
                replaced[k] = {**r, "flux_ujy": f, "sigma_ujy": s * (r["grid_scale"] or 1.0)}
                visits = list(baseline)
                visits[j] = _epoch(key, replaced)
                combined = _combine(visits, fit)
                case = _case(obs, index, f, s, visits[j], combined)
                case.update(
                    shift_sigma=abs(f - r["flux_ujy"]) / base, information_loss=max(0.0, 1 - (base / s) ** 2)
                )
                samples.append(case)
                info["snr_by_pixel"][index] = case["snr"]
                if weak is None or case["snr"] < weak["snr"]:
                    weak = case
                if strong is None or case["snr"] > strong["snr"]:
                    strong = case
                if (
                    case["shift_sigma"] >= 3
                    and abs(f - r["flux_ujy"]) >= 0.2 * max(abs(f), abs(r["flux_ujy"]))
                    and (not shift or case["shift_sigma"] > shift["shift_sigma"])
                ):
                    shift = case
                if visit["flux_ujy"] / visit["sigma_ujy"] >= MIN_SNR > case["epoch_snr"] and (
                    not lost or case["epoch_snr"] < lost["epoch_snr"]
                ):
                    lost = case
                result["n_tests"] += 1
                result["n_below" if case["snr"] < MIN_SNR else "n_at_or_above"] += 1
            info.update(
                weakest=min(samples, key=lambda c: c["snr"]),
                largest_shift=max(samples, key=lambda c: c["shift_sigma"]),
                largest_loss=max(samples, key=lambda c: c["information_loss"]),
                original_epoch_snr=visit["flux_ujy"] / visit["sigma_ujy"],
            )
    if not result["n_tests"]:
        result.update(coverage="UNAVAILABLE", reason="No saved pixel omissions. A new image fit is needed.")
        return result
    result.update(weakest=weak, strongest=strong, large_shift=shift, lost_visit=lost)
    code, reason, example = _screen(result, fit)
    result.update(check=code, reason=reason, inspect=example or weak)
    return result
