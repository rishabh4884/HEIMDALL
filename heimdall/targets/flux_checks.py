"""Quality and model-sensitivity checks on signed forced fluxes.

The primary fit, the tilted-sky fit and the neighbour fit share pixels.
Differences are perturbation diagnostics, never independent measurements.
"""

from __future__ import annotations

from collections import Counter

from .control_series import finite

REASONS = {
    "EXTREME_NEGATIVE_FLUX": "The fitted flux is at least five formal errors below zero. Check the sky subtraction.",
    "DEGENERATE_SCENE": "The pixels cannot separate the source from its neighbours.",
    "FLUX_MODEL_DEPENDENT": "The flux changes substantially when the background and catalogue sources are fitted together.",
    "NEIGHBOUR_THRESHOLD_CROSSING": "The reading falls below 3σ when fitting the nearby light and sky together.",
    "OFF_POSITION_BIAS": "Other positions in the image show a common offset from zero.",
    "OFF_POSITION_EXCESS_SCATTER": "The spread at nearby positions is at least twice the expected noise.",
    "POOR_FIT_FOR_LIMIT": "The mismatch between the point-source model and pixels is too large for a reliable limit.",
    "LOCAL_SKY_UNRESOLVED": "There are too few independent pixels to check the local sky.",
    "UNSTABLE_WITHOUT_ONE_PIXEL": "The brightness estimate depends strongly on one pixel.",
}


def hold_reasons(m, snr):
    """Conservative vetoes for numeric limits and photometric series. Retain the raw fit."""
    scene = m.get("local_scene") or {}
    flags = set(scene.get("flags") or [])
    f = m.get("forced") or {}
    reasons = []
    if snr <= -5 or "STRONG_NEGATIVE" in flags:
        reasons.append("EXTREME_NEGATIVE_FLUX")
    if (
        "UNRESOLVED_NEIGHBOUR" in flags
        or scene.get("status") == "CROWDED"
        or (scene.get("status") == "UNRESOLVED" and scene.get("n_neighbours", 0))
    ):
        reasons.append("DEGENERATE_SCENE")
    if "MODEL_SENSITIVE" in flags:
        # A small fractional mismatch on a bright source can be many formal errors.
        original, other = f.get("flux_ujy"), scene.get("flux_ujy")
        if (
            not finite(original)
            or not finite(other)
            or abs(other - original) >= 0.2 * max(abs(original), abs(other))
        ):
            reasons.append("FLUX_MODEL_DEPENDENT")
    scene_snr = scene.get("snr")
    if (
        scene.get("n_neighbours", 0)
        and finite(scene_snr)
        and snr >= 3 > scene_snr
        and (scene.get("change_in_error_units") or 0) >= 1.0
    ):
        reasons.append("NEIGHBOUR_THRESHOLD_CROSSING")
    if snr < 3:
        if "FIELD_OFFSET" in flags:
            reasons.append("OFF_POSITION_BIAS")
        if "FIELD_SCATTER" in flags:
            reasons.append("OFF_POSITION_EXCESS_SCATTER")
        if "EXCESS_RESIDUALS" in flags or (finite(f.get("chi2_red")) and f["chi2_red"] >= 5):
            reasons.append("POOR_FIT_FOR_LIMIT")
        if scene.get("status") == "UNRESOLVED" and not scene.get("n_neighbours"):
            reasons.append("LOCAL_SKY_UNRESOLVED")
    if "PIXEL_SENSITIVE" in flags:
        omit = scene.get("most_influential_pixel") or {}
        if snr < 3 or (
            finite(omit.get("flux_without_ujy"))
            and finite(omit.get("sigma_without_ujy"))
            and omit["flux_without_ujy"] < 3 * omit["sigma_without_ujy"]
        ):
            reasons.append("UNSTABLE_WITHOUT_ONE_PIXEL")
    return reasons


def image_checks(measurements):
    """Index the checks for the workbench. Every item links to a specific exposure."""
    counts = Counter(m["obs_id"] for m in measurements)
    rows = []
    n_scenes = 0
    for m in measurements:
        scene = m.get("local_scene") or {}
        f = m.get("forced") or {}
        if (
            m.get("status") != "MEASURED"
            or m.get("saturation_risk")
            or counts[m["obs_id"]] != 1
            or f.get("status") != "MEASURED"
            or not finite(f.get("flux_ujy"))
            or not finite(f.get("flux_sigma_ujy"))
            or f["flux_sigma_ujy"] <= 0
        ):
            continue
        snr = f["flux_ujy"] / f["flux_sigma_ujy"]
        if not finite(snr):
            continue
        held = hold_reasons(m, snr)
        if scene.get("stamp"):
            n_scenes += 1
        if scene or held:
            rows.append(
                {
                    "obs_id": m["obs_id"],
                    "snr": snr,
                    "scene_snr": scene.get("snr"),
                    "flags": scene.get("flags") or [],
                    "held": held,
                    "reasons": [REASONS[r] for r in held],
                    "status": "WITHHELD" if held else scene.get("status"),
                    "change_in_error_units": scene.get("change_in_error_units"),
                }
            )
    rows.sort(
        key=lambda r: (
            not bool(r["held"]),
            not bool(r["flags"]),
            -(r["change_in_error_units"] or 0),
            r["obs_id"],
        )
    )
    return {
        "n_scenes": n_scenes,
        "rows": rows,
        "n_withheld": sum(bool(r["held"]) for r in rows),
        "n_limits_withheld": sum(bool(r["held"]) and r["snr"] < 3 for r in rows),
        "n_review": sum(bool(r["flags"]) for r in rows),
        "scope": "Local fits test sensitivity to background and neighbouring sources. The same pixels enter both estimates.",
    }


def supported_limits(result):
    """Do not promote a legacy anomalous measurement into a fresh upper-limit claim."""
    series = (result.get("analyses") or {}).get("variability") or {}
    limits = series.get("upper_limits") or []
    measurements = result.get("measurements") or []
    if not measurements:
        return limits
    by_id = {m.get("obs_id"): m for m in measurements}
    counts = Counter(m.get("obs_id") for m in measurements)
    allowed = []
    for row in limits:
        obs = row.get("obs_id")
        m = by_id.get(obs) or {}
        f = m.get("forced") or {}
        flux, sigma = f.get("flux_ujy"), f.get("flux_sigma_ujy")
        if (
            not obs
            or counts[obs] != 1
            or m.get("saturation_risk")
            or m.get("status") != "MEASURED"
            or f.get("status") != "MEASURED"
            or not finite(flux)
            or not finite(sigma)
            or sigma <= 0
            or not finite(row.get("upper_limit_3sigma_ujy"))
            or row["upper_limit_3sigma_ujy"] <= 0
        ):
            continue
        snr = flux / sigma
        if finite(snr) and snr < 3 and not hold_reasons(m, snr):
            allowed.append(row)
    return allowed
