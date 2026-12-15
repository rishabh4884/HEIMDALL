"""Compare a finished, position-blind search with an expected path and displaced paths."""

from __future__ import annotations

import math
from collections import Counter, defaultdict

import numpy as np

from ..engine.sky_controls import N_SKY, SKY_RADIUS_ARCSEC, sky_control_positions
from ..engine.skygeom import angular_separation_deg
from .control_series import finite


def _radius(expected, scale):
    """One pixel + three times the largest formal positional standard deviation."""
    try:
        cov = np.asarray(expected["cov_arcsec2"], dtype=float)
        if (
            not finite(scale)
            or scale <= 0
            or cov.shape != (2, 2)
            or not np.isfinite(cov).all()
            or not np.allclose(cov, cov.T, atol=1.0e-10)
        ):
            return None
        small, large = np.linalg.eigvalsh(cov)
        if small < -1.0e-10:
            return None
        r = scale + 3 * math.sqrt(max(0.0, large))
        # Do not extend an ambiguous search to the size of the control ring.
        return float(r) if r <= min(2.5 * scale, SKY_RADIUS_ARCSEC / 4) else None
    except (ArithmeticError, KeyError, ValueError, TypeError, np.linalg.LinAlgError):
        return None


def _eligible(image, mask, ra, dec):
    """Check the actual peak-finding pixel at the centre, not a nominal footprint."""
    try:
        x, y = map(float, image.world_to_pixel(ra, dec))
        i, j = math.floor(x + 0.5) - image.origin[0], math.floor(y + 0.5) - image.origin[1]
        if not (0 <= i < mask.shape[1] and 0 <= j < mask.shape[0]):
            return "OUTSIDE_IMAGE", None
        if not mask[j, i]:
            return "MASK_OR_EDGE", None
        return None, image.wavelength_at(x, y)
    except (ArithmeticError, ValueError, TypeError):
        return "PROJECTION", None


def _compatible(a, b, fraction):
    if not a or not b or not a[2] or a[2] != b[2]:
        return False
    return all(finite(x) and x > 0 for x in (*a[:2], *b[:2])) and abs(a[0] - b[0]) <= fraction * min(
        a[1], b[1]
    )


def _peaks(group, ra, dec, radius):
    if not group:
        return []
    coordinates, detections = group
    dist = 3600 * angular_separation_deg(ra, dec, coordinates[:, 0], coordinates[:, 1])
    rows = []
    for index in np.flatnonzero(dist <= radius):
        d = detections[index]
        rows.append(
            {
                "det_id": d["det_id"],
                "separation_arcsec": float(dist[index]),
                "snr": d.get("snr_fit"),
                "grade": d.get("quality_grade"),
                "reasons": d.get("rejection_reasons") or d.get("quality_reasons") or [],
            }
        )
    return sorted(rows, key=lambda p: (p["separation_arcsec"], p["det_id"]))


def _by_obs(rows):
    grouped = defaultdict(list)
    for d in rows:
        if finite(d.get("ra")) and finite(d.get("dec")):
            grouped[d["obs_id"]].append(d)
    return {obs: (np.array([(v["ra"], v["dec"]) for v in ds]), ds) for obs, ds in grouped.items()}


def _summarize_controls(rows):
    # Each offset is compared only on frames the target and that offset share.
    samples = []
    for i in range(N_SKY):
        trials = [
            (r, r["controls"][i]) for r in rows if r.get("controls") and not r["controls"][i].get("excluded")
        ]
        if not trials:
            continue
        epochs = {r["epoch_index"] for r, _ in trials if r["epoch_index"] is not None}

        def epochs_with_peaks(side, trials=trials):
            return len(
                {
                    r["epoch_index"]
                    for r, c in trials
                    if r["epoch_index"] is not None and (r["accepted"] if side == "target" else c["n_peaks"])
                }
            )

        samples.append(
            {
                "index": i,
                "n_shared": len(trials),
                "n_epochs": len(epochs),
                "target_epochs": epochs_with_peaks("target"),
                "offset_epochs": epochs_with_peaks("sky"),
                "n_target": sum(bool(r["accepted"]) for r, c in trials),
                "n_offset": sum(bool(c["n_peaks"]) for r, c in trials),
            }
        )
    repeated = [s for s in samples if s["n_epochs"] >= 2]
    return {
        "offsets": samples,
        "radius_arcsec": SKY_RADIUS_ARCSEC,
        "n_repeated": len(repeated),
        "n_equal_or_more": sum(s["offset_epochs"] >= s["target_epochs"] for s in repeated),
        "scope": "Each offset uses only shared searchable images with similar passbands. Real sources, blends, masks and correlated visits can affect these counts. They are not a false-alarm probability.",
    }


def compare_search(run, measurements, search_images, fraction):
    """Positions enter only after extraction, association, validation and ranking finish."""
    accepted = _by_obs(run.get("detections") or [])
    rejected = _by_obs(run.get("rejected_detections") or [])
    epochs = {obs: e["index"] for e in run.get("epochs") or [] for obs in e["obs_ids"]}
    tests = {o["obs_id"]: o.get("detection") or {} for o in run.get("observations") or []}
    rows = []
    for m in sorted(measurements, key=lambda v: (v.get("mjd") or 0, v["obs_id"])):
        obs = m["obs_id"]
        expected = m.get("expected") or {}
        ra, dec = expected.get("ra_deg"), expected.get("dec_deg")
        item = {
            "obs_id": obs,
            "epoch_index": epochs.get(obs),
            "detector": m.get("detector"),
            "mjd": m.get("mjd"),
            "threshold_sigma": tests.get(obs, {}).get("threshold_sigma"),
            "ra_deg": ra,
            "dec_deg": dec,
            "wavelength_um": m.get("wavelength_um"),
        }
        rows.append(item)
        if obs not in search_images or tests.get(obs, {}).get("status") != "COMPLETED":
            item["excluded"] = "NO_BLIND_SEARCH"
            continue
        if not (finite(ra) and 0 <= ra < 360 and finite(dec) and abs(dec) <= 90):
            item["excluded"] = "NO_PREDICTION"
            continue
        image, mask = search_images[obs]
        if m.get("saturation_risk"):
            item["excluded"] = "SATURATED"
            continue
        reason, wave = _eligible(image, mask, ra, dec)
        if reason or m.get("status") != "MEASURED":
            item["excluded"] = reason or "UNMEASURED"
            continue
        r = _radius(expected, image.meta.pixel_scale_arcsec)
        if r is None:
            item["excluded"] = "POSITION_UNCERTAIN"
            continue
        rows_a = _peaks(accepted.get(obs), ra, dec, r)
        rows_r = _peaks(rejected.get(obs), ra, dec, r)
        item.update(
            radius_arcsec=r,
            accepted=rows_a,
            rejected=rows_r,
            state="MULTIPLE"
            if len(rows_a) > 1
            else "NEARBY"
            if rows_a
            else "REJECTED_ONLY"
            if rows_r
            else "NO_PEAK",
        )
        controls = []
        for c in sky_control_positions(ra, dec):
            a, b = c["ra_deg"], c["dec_deg"]
            reason, w = _eligible(image, mask, a, b)
            if not reason and not _compatible(wave, w, fraction):
                reason = "PASSBAND"
            if reason:
                c["excluded"] = reason
            else:
                hits = _peaks(accepted.get(obs), a, b, r)
                c.update(n_peaks=len(hits), nearest=hits[0] if hits else None, wavelength_um=w[0])
            controls.append(c)
        item["controls"] = controls
    eligible = [r for r in rows if not r.get("excluded")]
    hits = [r for r in eligible if r["accepted"]]

    def epochs_in(part):
        return len({r["epoch_index"] for r in part if r["epoch_index"] is not None})

    return {
        "n_requested": len(rows),
        "n_searchable": len(eligible),
        "n_epochs": epochs_in(eligible),
        "n_nearby": len(hits),
        "n_hit_epochs": epochs_in(hits),
        "n_multiple": sum(len(r["accepted"]) > 1 for r in hits),
        "n_rejected_only": sum(r["state"] == "REJECTED_ONLY" for r in eligible),
        "excluded": dict(Counter(r["excluded"] for r in rows if r.get("excluded"))),
        "rows": rows,
        "controls": _summarize_controls(rows),
        "gate": "One local pixel plus three times the largest predicted position error. Skip gates wider than 2.5 pixels or one quarter of the offset radius. The central detection pixel must be searchable.",
        "scope": "The search used the same exposures, without the expected positions or forced fluxes. A nearby peak may belong to a different source. No accepted peak does not rule out faint light.",
    }
