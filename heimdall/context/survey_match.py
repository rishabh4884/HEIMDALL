"""Epoch-aware infrared counterpart matching on the sphere and per-band quality screens."""

from __future__ import annotations

import math
from collections import defaultdict

import numpy as np

from ..engine.skygeom import ARCSEC, angular_separation_deg, gnomonic, inverse_gnomonic, radec_from_vector, tangent_basis
from .survey_archive import numeric

# Envelopes deliberately extend beyond the actual survey dates. A row outside the envelope invalidates this query.
DATES = {"neowise": (56600, 60600), "2mass": (50500, 52700)}
BANDS = {"neowise": ("W1", "W2"), "2mass": ("J", "H", "Ks")}
MATCH_RADIUS = {"neowise": 2.5, "2mass": 1.5}
NEIGHBOUR_RADIUS = {"neowise": 5.5, "2mass": 3.0}
MAX_RADIUS = 90


def position(ra: float, dec: float) -> dict:
    if not (math.isfinite(ra) and math.isfinite(dec) and 0 <= ra < 360 and -90 <= dec <= 90):
        raise ValueError("Enter an ICRS position in degrees.")
    return {"mode": "FIXED_POSITION", "ra_deg": float(ra), "dec_deg": float(dec), "epoch_mjd": 51544.5, "pmra_mas_yr": None,
            "pmdec_mas_yr": None, "parallax_mas": None, "catalogue": None, "source_id": None, "investigation_id": None}


def anchor(doc: dict) -> dict:
    if doc.get("data_origin") == "SYNTHETIC":
        raise ValueError("A synthetic field cannot be matched to real survey measurements.")
    t, ref = doc.get("target") or {}, doc.get("reference") or {}
    adopted = ref.get("status") in ("RESOLVED", "AMBIGUOUS") and all(numeric(ref, k) is not None for k in ("ra_deg", "dec_deg"))
    ra, dec = ((ref["ra_deg"], ref["dec_deg"]) if adopted else (t.get("seed_ra_deg"), t.get("seed_dec_deg")))
    if ra is None or dec is None:
        raise ValueError("No usable position in this investigation.")
    a = position(float(ra), float(dec))
    a.update(investigation_id=doc.get("investigation_id"), target_id=t.get("target_id"), reference_status=ref.get("status"))
    if not adopted:
        return a
    a.update(catalogue=ref.get("catalogue"), source_id=str(ref["source_id"]) if ref.get("source_id") is not None else None)
    epoch = numeric(ref, "epoch_mjd")
    if epoch is None and numeric(ref, "epoch_jyear") is not None:
        epoch = 51544.5 + (ref["epoch_jyear"] - 2000) * 365.25
    a["epoch_mjd"] = epoch
    if epoch is not None and all(numeric(ref, k) is not None for k in ("pmra_mas_yr", "pmdec_mas_yr")):
        a.update(mode="PROPAGATED", pmra_mas_yr=ref["pmra_mas_yr"], pmdec_mas_yr=ref["pmdec_mas_yr"],
                 parallax_mas=numeric(ref, "parallax_mas"), pm_source=ref.get("pm_source"))
    return a


def predict(a: dict, times) -> tuple[np.ndarray, np.ndarray]:
    """First-order 3-vector proper motion and annual parallax. The observer is approximated by the geocentre."""
    t = np.asarray(times, dtype=float)
    if a["mode"] == "FIXED_POSITION":
        return np.full(t.shape, a["ra_deg"], dtype=float), np.full(t.shape, a["dec_deg"], dtype=float)
    u, east, north = tangent_basis(a["ra_deg"], a["dec_deg"])
    years = (t - a["epoch_mjd"]) / 365.25
    direction = u + years[..., None] * (a["pmra_mas_yr"] * east + a["pmdec_mas_yr"] * north) * ARCSEC / 1000
    if (a.get("parallax_mas") or 0) >= 1:
        from astropy.coordinates import get_body_barycentric
        from astropy.time import Time
        earth = get_body_barycentric("earth", Time(t, format="mjd"), ephemeris="builtin")
        direction -= earth.xyz.to_value("au").T * a["parallax_mas"] * ARCSEC / 1000
    return radec_from_vector(direction)


def search_cone(a: dict, catalogue: str) -> dict:
    lo, hi = DATES[catalogue]
    ra, dec = predict(a, [(lo + hi) / 2])
    pm = math.hypot(a.get("pmra_mas_yr") or 0, a.get("pmdec_mas_yr") or 0) / 1000
    radius = math.ceil(10 + pm * (hi - lo) / (2 * 365.25) + 2.1 * max(0.0, a.get("parallax_mas") or 0) / 1000)
    if catalogue == "neowise" and a["mode"] == "FIXED_POSITION":
        radius = max(30, radius)  # context for repeatable *other* positions, never a wider match tolerance
    if radius > MAX_RADIUS:
        raise ValueError(f"The predicted path requires a {radius}″ search. The limit is {MAX_RADIUS}″. Select a fixed position instead.")
    return {"ra_deg": float(ra[0]), "dec_deg": float(dec[0]), "radius_arcsec": radius}


def _flag(r, key, j):
    return (r.get(key) or "")[j:j+1]


def _band(r, catalogue, j, confused):
    """Keep each rejection reason. An upper limit may be present in a magnitude field."""
    reasons = ["competing_source"] if confused else []
    quality = _flag(r, "ph_qual", j)
    if quality not in ("A", "B"):
        reasons.append("upper_limit" if quality == "U" else "photometric_quality")
    if catalogue == "neowise":
        b = f"w{j+1}"
        mag, sigma = numeric(r, b + "mpro"), numeric(r, b + "sigmpro")
        snr, sat, chi = numeric(r, b + "snr"), numeric(r, b + "sat"), numeric(r, b + "rchi2")
        if any((numeric(r, k) or 0) <= 0 for k in ("qi_fact", "qual_frame", "saa_sep")):
            reasons.append("frame_quality")
        if _flag(r, "cc_flags", j) != "0":
            reasons.append("artifact")
        if _flag(r, "moon_masked", j) != "0":
            reasons.append("moon_mask")
        if numeric(r, "nb") != 1 or numeric(r, "na") != 0:
            reasons.append("blending")
        if snr is None or snr < 5:
            reasons.append("low_snr")
        if sat is None or sat != 0:
            reasons.append("saturation_or_unknown")
        if chi is None or not 0 < chi <= 3:
            reasons.append("profile_fit")
    else:
        b = "jhk"[j]
        mag, sigma = numeric(r, b + "_m"), numeric(r, b + "_msigcom")
        if _flag(r, "cc_flg", j) != "0":
            reasons.append("artifact")
        if _flag(r, "rd_flg", j) not in ("1", "2"):
            reasons.append("read_mode")
        if _flag(r, "bl_flg", j) != "1" or numeric(r, "gal_contam") != 0:
            reasons.append("blending")
        if numeric(r, "mp_flg") != 0:
            reasons.append("minor_planet")
    if mag is None or sigma is None or sigma <= 0:
        reasons.append("missing_photometry")
    return {"mag": mag, "sigma": sigma, "quality": quality, "accepted": not reasons, "reasons": reasons}


def repeat_positions(rows, separation, cone):
    """Compact, repeated locations away from the search path. These are leads, not identifications or controls."""
    from scipy.spatial import cKDTree
    candidates = [r for r, dist in zip(rows, separation) if dist > NEIGHBOUR_RADIUS["neowise"]
                  and any(_band(r, "neowise", b, False)["accepted"] for b in range(2))]
    if len(candidates) < 8:
        return []
    centre = cone["ra_deg"], cone["dec_deg"]
    points = np.column_stack(gnomonic([r["ra"] for r in candidates], [r["dec"] for r in candidates], *centre)) * 3600
    tree = cKDTree(points)
    density = tree.query_ball_point(points, 1.2, return_length=True)
    used, positions = set(), []
    for i in sorted(range(len(candidates)), key=lambda j: (-int(density[j]), candidates[j]["id"])):
        if density[i] < 8:
            break
        if i in used:
            continue
        local = tree.query_ball_point(points[i], 1.2)
        middle = np.median(points[local], axis=0)
        group = tree.query_ball_point(middle, 1.2)
        # Do not split the same source into multiple claimed neighbours.
        if used.intersection(group):
            continue
        used.update(tree.query_ball_point(middle, 3.0))
        frames = [candidates[k] for k in group]
        if len(frames) < 8 or len({(r["scan_id"], r["frame_num"]) for r in frames}) != len(frames):
            continue
        dates = sorted(r["mjd"] for r in frames)
        visits = 1 + sum(right - left > 5 for left, right in zip(dates, dates[1:]))
        if visits < 3:
            continue
        ra, dec = inverse_gnomonic(*(middle / 3600), *centre)
        positions.append({"ra_deg": float(ra), "dec_deg": float(dec), "distance_from_cone_centre_arcsec": float(np.linalg.norm(middle)),
                          "n_frames": len(frames), "visits": visits, "first_mjd": dates[0], "last_mjd": dates[-1],
                          "representative_id": candidates[i]["id"]})
    return sorted(positions, key=lambda p: p["distance_from_cone_centre_arcsec"])[:8]


def match(a: dict, catalogue: str, rows: list[dict]) -> dict:
    """A conservative positional association per frameset. Do not substitute a better-looking neighbour."""
    lo, hi = DATES[catalogue]
    if not all(lo <= r["mjd"] <= hi for r in rows):
        raise ValueError("Unexpected survey dates. No association was made.")
    radius = MATCH_RADIUS[catalogue]
    nearby = defaultdict(list)
    n_near = 0
    other_positions = []
    if rows:
        ras, decs = predict(a, [r["mjd"] for r in rows])
        sep = angular_separation_deg([r["ra"] for r in rows], [r["dec"] for r in rows], ras, decs) * 3600
        if catalogue == "neowise":
            other_positions = repeat_positions(rows, sep, search_cone(a, catalogue))
        for i in np.flatnonzero(sep <= NEIGHBOUR_RADIUS[catalogue]):
            r = rows[i]
            frame = (r["scan_id"], r["frame_num"]) if catalogue == "neowise" else ("psc",)
            nearby[frame].append((float(sep[i]), i, r))
            n_near += int(sep[i] <= radius)
    matches, conflicts = [], 0
    for candidates in nearby.values():
        offset, i, row = min(candidates, key=lambda c: (c[0], c[2]["id"]))
        if offset > radius:
            continue
        conflicts += int(len(candidates) > 1)
        bands = {b: _band(row, catalogue, j, len(candidates) > 1) for j, b in enumerate(BANDS[catalogue])}
        matches.append({"id": row["id"], "mjd": row["mjd"], "ra_deg": row["ra"], "dec_deg": row["dec"],
                        "predicted_ra_deg": float(ras[i]), "predicted_dec_deg": float(decs[i]), "separation_arcsec": offset,
                        "bands": bands, "competing_ids": [x[2]["id"] for x in candidates if x[1] != i],
                        "flags": {k: row[k] for k in ("scan_id", "frame_num", "ph_qual", "cc_flags", "moon_masked", "qi_fact", "qual_frame",
                                                       "saa_sep", "nb", "na", "w1sat", "w2sat", "w1snr", "w2snr", "w1rchi2", "w2rchi2",
                                                       "cc_flg", "rd_flg", "bl_flg", "gal_contam", "mp_flg") if k in row}})
    matches.sort(key=lambda m: (m["mjd"], m["id"]))
    usable = [m for m in matches if any(b["accepted"] for b in m["bands"].values())]
    state = "MATCHED" if usable else "QUALITY_LIMITED" if matches else "NO_POSITIONAL_MATCH"
    return {"association": state, "radius_arcsec": radius, "neighbour_radius_arcsec": NEIGHBOUR_RADIUS[catalogue],
            "n_within_radius": n_near, "n_confused": conflicts, "n_matched_frames": len(matches), "n_usable_frames": len(usable),
            "median_offset_arcsec": float(np.median([x["separation_arcsec"] for x in usable])) if usable else None,
            "matches": matches, "other_positions": other_positions}
