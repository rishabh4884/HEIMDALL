"""Bounded, explicitly requested Gaia DR3 epoch photometry from ESA and CDS.

The ESA cone lists only sources with published epoch photometry. A neighbouring
Gaia source is never attached to the selected target based on proximity alone.
VizieR returns one DR3 source per request. IDs stay strings through JSON and JS.
"""

from __future__ import annotations

import csv
import dataclasses
import math
import re
import threading
from functools import partial
from urllib.parse import urlencode

from ..data_access.http import urllib_transport
from ..engine.skygeom import angular_separation_deg
from . import CachedService
from .gaia import ESA_TAP_SYNC
from .survey_archive import numeric
from .survey_match import predict

BANDS = ("G", "BP", "RP")
MAX_SOURCES = 12
MAX_BYTES = 1_048_576
MAX_ROWS = 1000
RADII = (3, 12)
VIZIER = "https://vizier.cfa.harvard.edu/viz-bin/asu-tsv"
SOURCE_COLUMNS = "source_id,ra,dec,phot_g_mean_mag,phot_variable_flag,pmra,pmdec"
BAND_COLUMNS = {p + b for b in BANDS for p in ("Time", "F", "e_F")} | {b + "mag" for b in BANDS}
FLAGS = {"noisyFlag", "GrVFlag", "BPuFlag", "BPrFlag", "BPrVFlag", "RPuFlag", "RPrFlag", "RPrVFlag"}
REQUIRED = BAND_COLUMNS | FLAGS | {"Source", "RA_ICRS", "DE_ICRS", "TransitID", "NG"}
_LOCK = threading.Lock()


def cone(reference, radius):
    if radius not in RADII:
        raise ValueError("Use a Gaia search radius of 3 or 12 arcmin.")
    # The catalogue gives barycentric positions at J2016.0. Do not apply Earth's annual parallax.
    ra, dec = predict(reference | {"parallax_mas": None}, [57388.5])
    return {"ra_deg": float(ra[0]), "dec_deg": float(dec[0]), "radius_arcmin": radius, "epoch_jyear": 2016.0}


def query_url(region):
    x, y = region["ra_deg"], region["dec_deg"]
    sep = f"DISTANCE(POINT('ICRS',{x:.9f},{y:.9f}),POINT('ICRS',ra,dec))"
    adql = (f"SELECT TOP {MAX_SOURCES + 1} {SOURCE_COLUMNS},{sep} AS dist FROM gaiadr3.gaia_source "
            f"WHERE 1=CONTAINS(POINT('ICRS',ra,dec),CIRCLE('ICRS',{x:.9f},{y:.9f},{region['radius_arcmin']/60:g})) "
            "AND has_epoch_photometry='true' ORDER BY dist ASC,source_id ASC")
    return ESA_TAP_SYNC + "?" + urlencode(dict(REQUEST="doQuery", LANG="ADQL", FORMAT="csv", QUERY=adql))


def epochs_url(source_id):
    if not isinstance(source_id, str) or not re.fullmatch(r"[1-9][0-9]{0,18}", source_id):
        raise ValueError("Supply the decimal Gaia DR3 source ID as a string.")
    return f"{VIZIER}?-source=I/355/epphot&Source={source_id}&-out.all=1&-out.max={MAX_ROWS}"


def _text(raw):
    if len(raw) > MAX_BYTES or not raw.endswith(b"\n"):
        raise ValueError("The Gaia response was too large or ended unexpectedly. No partial sample was used.")
    return raw.decode("utf-8-sig")


def _separation(row, col_ra, col_dec, ref):
    x, y = numeric(row, col_ra), numeric(row, col_dec)
    if x is None or y is None or not 0 <= x < 360 or not -90 <= y <= 90:
        raise ValueError("The source position is missing or invalid.")
    d = float(angular_separation_deg(x, y, ref["ra_deg"], ref["dec_deg"])) * 3600
    return x, y, d


def parse_sources(raw, region, reference):
    table = csv.DictReader(_text(raw).splitlines())
    if table.fieldnames != (SOURCE_COLUMNS + ",dist").split(","):
        raise ValueError("Unexpected ESA Gaia catalogue table.")
    seen, sources = set(), []
    adopted = str(reference.get("source_id") or "").removeprefix("Gaia DR3 ") if reference.get("catalogue") == "Gaia DR3" else ""
    for row in table:
        sid = row["source_id"]
        if None in row or not re.fullmatch(r"[1-9][0-9]{0,18}", sid or "") or sid in seen or len(seen) > MAX_SOURCES:
            raise ValueError("Invalid or repeated Gaia source ID, or too many results.")
        seen.add(sid)
        ra, dec, d = _separation(row, "ra", "dec", region)
        dist = numeric(row, "dist")
        if dist is None or abs(3600 * dist - d) > .01 or d > region["radius_arcmin"] * 60 + .01:
            raise ValueError("A Gaia position disagrees with the requested field.")
        sources.append({"source_id": sid, "ra_deg": ra, "dec_deg": dec, "separation_arcsec": d,
                        "g_mean_mag": numeric(row, "phot_g_mean_mag"), "catalogue_flag": row["phot_variable_flag"],
                        "pmra_mas_yr": numeric(row, "pmra"), "pmdec_mas_yr": numeric(row, "pmdec"),
                        "identity": "SAVED_REFERENCE" if sid == adopted and reference.get("reference_status") == "RESOLVED"
                        else "POSSIBLE_REFERENCE" if sid == adopted else "SEPARATE_SOURCE"})
    sources.sort(key=lambda s: (s["separation_arcsec"], s["source_id"]))
    return {"sources": sources[:MAX_SOURCES], "more": len(sources) > MAX_SOURCES}


def _band(row, b, flags):
    t, mag = numeric(row, "Time" + b), numeric(row, b + "mag")
    flux, error = numeric(row, "F" + b), numeric(row, "e_F" + b)
    reasons = []
    if flags[b + "rVFlag"]:
        reasons.append("variability_pipeline")
    if b == "G":
        if flags["noisyFlag"]:
            reasons.append("noisy_ccd_scatter")
        if int(row["NG"]) < 5:
            reasons.append("few_ccds")
    else:
        if flags[b + "uFlag"]:
            reasons.append("unavailable")
        if flags[b + "rFlag"]:
            reasons.append("photometry_pipeline")
    if t is None or not 1500 < t < 2800 or mag is None or not -20 < mag < 45:
        reasons.append("missing_time_or_magnitude")
    sigma = None
    if error is None or error <= 0 or flux is None or flux <= 0:
        reasons.append("missing_flux_or_error")
    elif flux < 5 * error:
        reasons.append("low_snr")
    else:
        sigma = (2.5 / math.log(10)) * (error / flux)
    return {"time": t, "mag": mag, "flux": flux, "flux_error": error, "sigma_mag": sigma,
            "accepted": not reasons, "reasons": reasons}


def parse_epochs(raw, source):
    lines = _text(raw).splitlines()
    if "#Name: I/355/epphot" not in lines or any(re.match(r"#(?:ERROR|WARNING|.*overflow)", l, re.I) for l in lines):
        raise ValueError("CDS did not return a complete Gaia DR3 epoch table.")
    data = [s for s in lines if s.strip() and not s.startswith("#")]
    if len(data) < 4:
        raise ValueError("ESA lists a time series but CDS returned no transits. Check the archive response and retry.")
    columns = data[0].split("\t")
    if (len(set(columns)) != len(columns) or not REQUIRED.issubset(columns)
            or not re.fullmatch(r"[-\t]+", data[2]) or len(data) - 3 >= MAX_ROWS):
        raise ValueError("Unrecognised columns or possible row limit in the Gaia DR3 time series.")
    units = dict(zip(columns, data[1].split("\t")))
    if any(units.get("Time"+b) != "d" or units.get(b+"mag") != "mag" or units.get("F"+b) != "e-/s"
           or units.get("e_F"+b) != "e-/s" for b in BANDS):
        raise ValueError("Unexpected Gaia photometric units.")
    rows, seen = [], set()
    for line in data[3:]:
        values = line.split("\t")
        if len(values) != len(columns):
            raise ValueError("Incomplete transit record.")
        row = dict(zip(columns, (v.strip() for v in values)))
        transit = row["TransitID"]
        if (row["Source"] != source["source_id"] or not re.fullmatch(r"[0-9]{1,19}", transit)
                or transit in seen or _separation(row, "RA_ICRS", "DE_ICRS", source)[2] > .01):
            raise ValueError("A repeated transit, source ID or position disagrees with the ESA record.")
        seen.add(transit)
        if not re.fullmatch(r"[0-9]", row["NG"]) or any(row[k] not in ("0", "1") for k in FLAGS):
            raise ValueError("Unrecognised quality flag in an optical transit.")
        flags = {k: int(row[k]) for k in sorted(FLAGS)}
        rows.append({"transit_id": transit, "flags": flags, "n_g_ccds": int(row["NG"]),
                     "bands": {b: _band(row, b, flags) for b in BANDS}})
    def time(r):
        return min((x["time"] for x in r["bands"].values() if x["time"] is not None), default=math.inf)
    return sorted(rows, key=lambda r: (time(r), r["transit_id"]))


def fetch(settings, url, parser, *, transport=None):
    service = CachedService("gaia-epochs", dataclasses.replace(settings, max_retries=0, request_timeout_s=min(settings.request_timeout_s, 50.0)),
                            transport=transport or partial(urllib_transport, max_bytes=MAX_BYTES))
    parsed = None

    def validate(raw):
        nonlocal parsed
        try:
            parsed = parser(raw)
        except (ValueError, csv.Error) as exc:
            return str(exc)

    with _LOCK:
        ans = service.fetch(url, validate=validate)
    meta = {"query": url, "from_cache": ans.from_cache, "status": ans.status}
    if ans.status != "COMPLETED":
        return meta | {"reason": ans.reason, "error_code": ans.error_code}, None
    if parsed is None:
        problem = validate(ans.body)
        if problem:
            return meta | {"status": "FAILED", "reason": problem}, None
    entry = service.cache.get(url)
    if entry is None:
        return meta | {"status": "FAILED", "reason": "The saved catalogue response could not be verified."}, None
    return meta | {"sha256": entry.sha256, "bytes": entry.size, "fetched_at": entry.fetched_at}, parsed
