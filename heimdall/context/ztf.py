"""Version-pinned, bounded ZTF DR24 archive requests and positional controls.

The API returns per-detection positions and magnitudes. Its cone selection is
based on catalogue objects. A row in the requested cone is not an identification.
"""

from __future__ import annotations

import csv
import math
import re
import threading
from collections import Counter, defaultdict
from dataclasses import replace
from functools import partial
from io import StringIO
from urllib.parse import quote

import numpy as np

from ..data_access.http import urllib_transport
from ..engine.skygeom import angular_separation_deg
from . import CachedService
from .survey_match import position, predict

ENDPOINT = "https://irsa.ipac.caltech.edu/cgi-bin/ZTF/nph_light_curves"
OBJECTS = "https://irsa.ipac.caltech.edu/TAP/sync"
FIELDS = "oid,ra,dec,filtercode,field,ccdid,qid,nobsrel"
COLLECTION = "ztf_dr24"
MAX_BYTES = 8 * 1024**2
MAX_ROWS = 24000
MAX_OBJECTS = 64
LONG_WAIT = 420
MAX_ARCSEC = 55
MJD_RANGE = (58000, 61000)
RADIUS = 1.0
BANDS = ("zg", "zr", "zi")
_LOCK = threading.Lock()
INTS = ("oid", "expid", "filefracday", "catflags", "field", "programid")
NUMBERS = (
    "hjd",
    "mjd",
    "mag",
    "magerr",
    "ra",
    "dec",
    "chi",
    "sharp",
    "limitmag",
    "magzp",
    "magzprms",
    "clrcoeff",
    "clrcounc",
    "exptime",
    "airmass",
)
COLUMNS = set(INTS + NUMBERS + ("ccdid", "qid", "filtercode"))


def gaia_anchor(source, reference=None):
    a = position(source["ra_deg"], source["dec_deg"])
    pm1, pm2 = source["pmra_mas_yr"], source["pmdec_mas_yr"]
    a.update(
        catalogue="Gaia DR3",
        source_id=source["source_id"],
        epoch_mjd=57388.5,
        reference_status=source["identity"],
    )
    if pm1 is not None and pm2 is not None:
        a.update(mode="PROPAGATED", pmra_mas_yr=pm1, pmdec_mas_yr=pm2)
        # The epoch-photometry list does not include parallaxes. Only reuse
        # that of the same, resolved DR3 entry, never one from a neighbour.
        if (
            reference
            and reference.get("catalogue") == "Gaia DR3"
            and source["identity"] == "SAVED_REFERENCE"
            and str(reference.get("source_id")).removeprefix("Gaia DR3 ") == source["source_id"]
        ):
            a["parallax_mas"] = reference.get("parallax_mas")
    return a


def cone(ref):
    """Allow for the displacement of the seed position across the release."""
    start, end = MJD_RANGE
    pm = math.hypot(ref.get("pmra_mas_yr") or 0, ref.get("pmdec_mas_yr") or 0) / 1000
    plx = max(0.0, ref.get("parallax_mas") or 0) / 1000
    epoch = ref["epoch_mjd"] if ref["mode"] == "PROPAGATED" else (start + end) / 2
    if ref["mode"] != "PROPAGATED":
        pm = plx = 0
    drift = pm * max(abs(start - epoch), abs(end - epoch)) / 365.25 + 2.1 * plx
    if drift <= 0.5:
        x, y, r = ref["ra_deg"], ref["dec_deg"], 3
    else:
        ra, dec = predict(ref, [(start + end) / 2])
        x, y = float(ra[0]), float(dec[0])
        r = math.ceil(3 + pm * (end - start) / 730.5 + 2.1 * plx)
    if r > MAX_ARCSEC:
        raise ValueError(
            "This path is too long for a single ZTF cone. Choose a fixed position near one epoch."
        )
    return {"ra_deg": x, "dec_deg": y, "radius_arcsec": r}


def query_url(region):
    circle = f"{region['ra_deg']:.10f} {region['dec_deg']:.10f} {region['radius_arcsec'] / 3600:.10f}"
    return f"{ENDPOINT}?CIRCLE={quote(circle)}&COLLECTION={COLLECTION}&FORMAT=CSV"


def objects_url(region):
    circle = f"{region['ra_deg']:.10f},{region['dec_deg']:.10f},{region['radius_arcsec'] / 3600:.10f}"
    q = (
        f"select top {MAX_OBJECTS + 1} {FIELDS} from ztf_objects_dr24 "
        f"where contains(point('ICRS',ra,dec),circle('ICRS',{circle}))=1"
    )
    return f"{OBJECTS}?REQUEST=doQuery&LANG=ADQL&FORMAT=csv&QUERY={quote(q, safe='')}"


def ids_url(objects):
    args = "&".join(f"ID={oid}" for oid in sorted(objects) if objects[oid]["nobsrel"])
    if not args:
        raise ValueError("No ZTF light curves were requested.")
    return f"{ENDPOINT}?{args}&COLLECTION={COLLECTION}&FORMAT=CSV"


def parse_objects(raw, region):
    """The released detection count is a separate check against incomplete light curves."""
    if not raw or len(raw) > 64 * 1024 or not raw.endswith(b"\n"):
        raise ValueError("Incomplete or oversized ZTF object list.")
    table = csv.DictReader(StringIO(raw.decode("utf-8-sig")), strict=True)
    if table.fieldnames != FIELDS.split(","):
        raise ValueError("The archive did not return the ZTF object table.")
    objects = {}
    for row in table:
        if len(objects) >= MAX_OBJECTS:
            raise ValueError("Over 64 ZTF objects fall in the cone. Choose a less crowded position.")
        if (
            None in row
            or None in row.values()
            or not all(
                re.fullmatch("[0-9]{1,20}", row[k]) for k in ("oid", "field", "ccdid", "qid", "nobsrel")
            )
        ):
            raise ValueError("Invalid ZTF object table.")
        oid = row["oid"]
        for k in ("ccdid", "qid", "nobsrel"):
            row[k] = int(row[k])
        ra, dec = float(row["ra"]), float(row["dec"])
        if (
            oid in objects
            or not 0 <= ra < 360
            or not -90 <= dec <= 90
            or row["filtercode"] not in BANDS
            or not 1 <= row["ccdid"] <= 16
            or not 1 <= row["qid"] <= 4
            or angular_separation_deg(ra, dec, region["ra_deg"], region["dec_deg"]) * 3600
            > region["radius_arcsec"] + 0.01
        ):
            raise ValueError("Unexpected object, detector or coordinates in the ZTF catalogue.")
        objects[oid] = row | {"ra": ra, "dec": dec}
    return dict(sorted(objects.items()))


def verified_rows(raw, region, objects):
    rows = parse(raw, region)
    counts = Counter(r["oid"] for r in rows)
    if counts != {key: obj["nobsrel"] for key, obj in objects.items() if obj["nobsrel"]}:
        raise ValueError(
            "The downloaded counts disagree with the DR24 release. Retry before using any series."
        )
    if any(row[k] != objects[row["oid"]][k] for row in rows for k in ("filtercode", "field", "ccdid", "qid")):
        raise ValueError("The detector or filter disagrees with the ZTF object table.")
    return rows


def _number(text):
    if text.lower() in ("", "nan", "null", "inf", "-inf", "\\n"):
        return None
    v = float(text)
    if not math.isfinite(v):
        raise ValueError("Invalid ZTF number")
    return v


def parse(raw, region):
    if not raw or len(raw) > MAX_BYTES or not raw.endswith(b"\n"):
        raise ValueError("ZTF returned too much data or an incomplete table. Try a less crowded position.")
    stream = StringIO(raw.decode("utf-8-sig"))
    csv_rows = csv.DictReader(stream, strict=True)
    header = csv_rows.fieldnames
    if not header or len(header) != len(set(header)) or not COLUMNS.issubset(header):
        raise ValueError("The ZTF response lacks the required light curve columns.")
    rows, seen, groups = [], set(), {}
    for record in csv_rows:
        if len(rows) >= MAX_ROWS or None in record or None in record.values():
            raise ValueError("Incomplete or oversized ZTF table. Choose a less crowded position.")
        row = {k: record[k].strip() for k in sorted(COLUMNS)}
        if (
            not all(re.fullmatch("[0-9]{1,20}", row[k]) for k in INTS)
            or row["filtercode"] not in BANDS
            or not 0 <= int(row["catflags"]) <= 65535
        ):
            raise ValueError("Invalid ZTF object, filter, exposure or quality flags.")
        for k, bound in (("ccdid", 16), ("qid", 4)):
            if not re.fullmatch(r"(?:0x[0-9a-fA-F]{1,2}|[0-9]{1,2})", row[k]):
                raise ValueError("Malformed CCD or quadrant ID in ZTF table.")
            row[k] = int(row[k], 16 if row[k].startswith("0x") else 10)
            if not 1 <= row[k] <= bound:
                raise ValueError("ZTF detector ID outside expected range.")
        row["catflags"] = int(row["catflags"])
        for k in NUMBERS:
            row[k] = _number(row[k])
        if (
            any(row[k] is None for k in ("mjd", "hjd", "ra", "dec"))
            or not 0 <= row["ra"] < 360
            or not -90 <= row["dec"] <= 90
            or not MJD_RANGE[0] <= row["mjd"] <= MJD_RANGE[1]
            or abs(row["hjd"] - (2400000.5 + row["mjd"])) > 0.01
        ):
            raise ValueError("ZTF time or sky coordinates outside the release envelope.")
        oid = row["oid"]
        signature = tuple(row[k] for k in ("filtercode", "field", "ccdid", "qid"))
        identity = (oid, row["expid"])
        if identity in seen or groups.setdefault(oid, signature) != signature:
            raise ValueError("Duplicate exposure or inconsistent object identity in ZTF table.")
        if len(groups) > MAX_OBJECTS:
            raise ValueError("Too many overlapping ZTF objects. Try another position.")
        rows.append(row)
        seen.add(identity)
    if rows:
        dist = (
            angular_separation_deg(
                region["ra_deg"], region["dec_deg"], [r["ra"] for r in rows], [r["dec"] for r in rows]
            )
            * 3600
        )
        nearest = {}
        for r, d in zip(rows, dist):
            nearest[r["oid"]] = min(float(d), nearest.get(r["oid"], math.inf))
        if any(d > region["radius_arcsec"] + 3 for d in nearest.values()):
            raise ValueError("A returned ZTF object is inconsistent with the requested sky position.")
    return sorted(rows, key=lambda r: (r["mjd"], r["oid"], r["expid"]))


def _table(client, url, parse_table):
    parsed = None

    def validate(raw):
        nonlocal parsed
        try:
            parsed = parse_table(raw)
        except ValueError as e:
            # Report only our own messages. Numeric conversion errors may
            # contain arbitrary data from a malformed remote response.
            if str(e).startswith(
                ("The downloaded counts", "The detector", "Over 64", "Too many overlapping")
            ):
                return str(e)
            return "Could not verify the ZTF DR24 response, size, positions or time columns."
        except (csv.Error, OverflowError):
            return "Could not verify the ZTF DR24 response, size, positions or time columns."
        return None

    answer = client.fetch(url, validate=validate)
    meta = {"collection": COLLECTION, "query": url, "from_cache": answer.from_cache, "status": answer.status}
    if answer.status != "COMPLETED":
        return meta | {"reason": answer.reason, "error_code": answer.error_code}, None
    if parsed is None and (problem := validate(answer.body)):
        return meta | {"status": "FAILED", "reason": problem}, None
    item = client.cache.get(url)
    if item is None:
        return meta | {
            "status": "FAILED",
            "reason": "The local copy of the ZTF table could not be verified.",
        }, None
    return meta | {"sha256": item.sha256, "bytes": item.size, "fetched_at": item.fetched_at}, parsed


def fetch(settings, region, *, transport=None, progress=None, long_wait=False):
    client = CachedService(
        "ztf-dr24",
        replace(
            settings,
            max_retries=0 if long_wait else min(1, settings.max_retries),
            request_timeout_s=min(180.0, settings.request_timeout_s),
        ),
        transport=transport or partial(urllib_transport, max_bytes=MAX_BYTES),
    )
    with _LOCK:
        inventory, objects = _table(client, objects_url(region), lambda raw: parse_objects(raw, region))
        if objects is None:
            return inventory | {"stage": "objects"}, None
        count = sum(r["nobsrel"] for r in objects.values())
        available = {"objects": objects, "n_expected": count, "n_objects": len(objects)}
        if not count:
            return inventory | available | {"stage": "objects"}, []
        if count > MAX_ROWS:
            return inventory | available | {
                "status": "FAILED",
                "stage": "objects",
                "reason": f"The catalogue lists {count:,} detections, above the {MAX_ROWS:,} row limit. Use a fixed position near one epoch.",
            }, None
        if progress:
            progress("light curves", count, len(objects))
        # Accept an existing cone download only after checking it against the
        # same inventory. New downloads request exactly the released IDs.
        url = ids_url(objects)
        if not client.cache.get(url) and client.cache.get(query_url(region)):
            url = query_url(region)
        if long_wait:
            # One long read for the slow light curve endpoint. The metadata
            # query and all other surveys keep their normal time budget.
            client.http.timeout_s = LONG_WAIT
        meta, rows = _table(client, url, lambda raw: verified_rows(raw, region, objects))
        return meta | available | {"stage": "light curves", "inventory": inventory}, rows


def reasons(row):
    """Conservative local choices. Retain excluded rows and every raw flag."""
    why = []
    if row["separation_arcsec"] > RADIUS:
        why.append("POSITION")
    if row.get("competitors"):
        why.append("COMPETING_DETECTIONS")
    flags = row["catflags"]
    if flags & 32768:
        why.append("BAD_EPOCH")
    if flags & 32767:
        why.append("CATALOGUE_FLAGS")
    if row["mag"] is None or row["magerr"] is None or not 0 < row["magerr"] <= 0.2:
        why.append("MAGNITUDE_OR_ERROR")
    if row["mag"] is not None:
        if row["mag"] < 13:
            why.append("BRIGHT_LIMIT")
        if row["limitmag"] is None or row["limitmag"] - row["mag"] < 0.5:
            why.append("NEAR_LIMIT")
    if row["magzprms"] is None or not 0 <= row["magzprms"] <= 0.08:
        why.append("ZEROPOINT_SCATTER")
    if row["chi"] is None or not 0 < row["chi"] <= 3 or row["sharp"] is None or abs(row["sharp"]) > 1:
        why.append("PROFILE")
    if (
        row["airmass"] is None
        or not 0.98 <= row["airmass"] <= 2
        or row["exptime"] is None
        or row["exptime"] <= 0
    ):
        why.append("EXPOSURE_QUALITY")
    return why


def associate(rows, reference):
    """No nearest-ID fallback and no merging object or filter identifiers."""
    if not rows:
        return []
    ra, dec = predict(reference, [r["mjd"] for r in rows])
    dist = angular_separation_deg(ra, dec, [r["ra"] for r in rows], [r["dec"] for r in rows]) * 3600
    by_frame = defaultdict(list)
    copies = []
    for row, a, b, sep in zip(rows, ra, dec, dist):
        s = row | {"expected_ra": float(a), "expected_dec": float(b), "separation_arcsec": float(sep)}
        copies.append(s)
        if sep <= 2 * RADIUS:
            by_frame[row["expid"]].append(row["oid"])
    by_id = defaultdict(list)
    for r in copies:
        r["competitors"] = [oid for oid in by_frame.get(r["expid"], []) if oid != r["oid"]]
        r["reasons"] = reasons(r)
        by_id[r["oid"]].append(r)
    result = []
    for oid, records in sorted(by_id.items()):
        first = records[0]
        signature = {k: first[k] for k in ("filtercode", "field", "ccdid", "qid")}
        kept = [r for r in records if not r["reasons"]]
        close = [r for r in records if r["separation_arcsec"] <= RADIUS]
        offsets = [r["separation_arcsec"] for r in records]
        counts = Counter(k for r in records for k in r["reasons"])
        state = (
            "OFFSET"
            if not close
            else "CONFLICT"
            if any(r["competitors"] for r in close)
            else ("PARTIAL_PATH" if len(close) < 0.8 * len(records) else "POSITION_ONLY")
        )
        result.append(
            dict(
                signature,
                oid=oid,
                status=state,
                n_rows=len(records),
                n_close=len(close),
                n_accepted=len(kept),
                n_excluded=len(records) - len(kept),
                reasons=dict(counts),
                median_arcsec=float(np.median(offsets)),
                min_arcsec=min(offsets),
                rows=records,
            )
        )
    return result
