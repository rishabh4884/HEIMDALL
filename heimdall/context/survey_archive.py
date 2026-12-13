"""Bounded reads of IRSA's NEOWISE single exposures and 2MASS Point Source Catalog.

No column type inference. In particular, 0000 and 000 are strings of per-band flags.
The raw IPAC table, query and checksum are kept in the ordinary local archive cache.
"""

from __future__ import annotations

import dataclasses
import math
import re
import urllib.parse
from functools import partial

from ..data_access.http import urllib_transport
from . import CachedService

GATOR = "https://irsa.ipac.caltech.edu/cgi-bin/Gator/nph-query"
MAX_BYTES = 6 * 1024 * 1024
MAX_ROWS = 16_000
TABLES = {"neowise": "neowiser_p1bs_psd", "2mass": "fp_psc"}
COLUMNS = {
    "neowise": "source_id,ra,dec,mjd,scan_id,frame_num,w1mpro,w1sigmpro,w1snr,w1sat,w1rchi2,w2mpro,w2sigmpro,w2snr,w2sat,w2rchi2,"
               "ph_qual,cc_flags,qual_frame,qi_fact,saa_sep,moon_masked,nb,na",
    "2mass": "designation,ra,dec,j_m,h_m,k_m,j_msigcom,h_msigcom,k_msigcom,ph_qual,cc_flg,rd_flg,bl_flg,gal_contam,mp_flg,jdate",
}


def url_for(catalogue: str, cone: dict) -> str:
    pos = f"{cone['ra_deg']:.9f} {cone['dec_deg']:.9f}"
    return GATOR + "?" + urllib.parse.urlencode({"catalog": TABLES[catalogue], "spatial": "cone", "radius": cone["radius_arcsec"],
                                                "radunits": "arcsec", "objstr": pos, "outfmt": 1, "selcols": COLUMNS[catalogue]})


def numeric(row, key):
    value = row.get(key)
    if value is None:
        return None
    try:
        n = float(value)
    except (TypeError, ValueError):
        return None
    return n if math.isfinite(n) else None


def parse_table(raw: bytes, catalogue: str) -> list[dict]:
    """Read the pipe-delimited column boundaries of an IRSA IPAC fixed-width table, including empty tables."""
    if len(raw) > MAX_BYTES:
        raise ValueError("The cone exceeds the 6 MiB response limit. No truncated sample was used.")
    text = raw.decode("ascii")
    count = re.search(r"^\\RowsRetrieved\s*=\s*(\d+)\s*$", text, re.M)
    if not count or re.search(r"^\\.*(?:truncat(?:ed|ion)|overflow)\b", text, re.M | re.I):
        raise ValueError("IRSA returned an error or an incomplete table.")
    expected = int(count.group(1))
    if expected > MAX_ROWS:
        raise ValueError("The cone exceeds the row budget. No truncated sample was used.")
    lines = [line for line in text.splitlines() if line.strip() and not line.startswith("\\")]
    if not lines or not lines[0].startswith("|"):
        raise ValueError("Missing IRSA table header.")
    header = lines[0]
    cuts = [i for i, c in enumerate(header) if c == "|"]
    names = [header[a+1:b].strip().lower() for a, b in zip(cuts, cuts[1:])]
    if len(names) != len(set(names)) or not set(COLUMNS[catalogue].split(",")).issubset(names):
        raise ValueError("Unexpected IRSA column layout.")
    rows = []
    ids = set()
    for line in lines[1:]:
        if line.startswith("|"):
            continue
        if len(line) < cuts[-1]:
            raise ValueError("An archive row was cut short.")
        row = {}
        for name, a, b in zip(names, cuts, cuts[1:]):
            val = line[a+1:b].strip()
            row[name] = None if val.lower() in ("null", "nan", "") else val
        ra, dec = numeric(row, "ra"), numeric(row, "dec")
        time = numeric(row, "mjd" if catalogue == "neowise" else "jdate")
        ident = row.get("source_id" if catalogue == "neowise" else "designation")
        if (ra is None or dec is None or not 0 <= ra < 360 or not -90 <= dec <= 90 or time is None
                or not ident or ident in ids or (catalogue == "neowise" and (not row.get("scan_id") or not row.get("frame_num")))):
            raise ValueError("Missing, duplicate or invalid archive identity, position or time.")
        ids.add(ident)
        row.update(ra=ra, dec=dec, id=ident, mjd=time if catalogue == "neowise" else time - 2400000.5)
        rows.append(row)
    if len(rows) != expected:
        raise ValueError("Archive row count disagrees with the response header.")
    return rows


def fetch(settings, catalogue: str, cone: dict, *, transport=None) -> tuple[dict, list[dict]]:
    """One bounded catalogue query. An unsuccessful response is never a scientific zero."""
    url = url_for(catalogue, cone)
    service = CachedService("irsa-history", dataclasses.replace(settings, max_retries=0, request_timeout_s=min(settings.request_timeout_s, 65.0)),
                            transport=transport or partial(urllib_transport, max_bytes=MAX_BYTES))
    parsed = None

    def validate(raw):
        nonlocal parsed
        try:
            parsed = parse_table(raw, catalogue)
            return None
        except ValueError as exc:
            return str(exc)

    ans = service.fetch(url, validate=validate)
    info = {"table": TABLES[catalogue], "query": url, "cone": cone, "from_cache": ans.from_cache, "status": ans.status}
    if ans.status != "COMPLETED":
        return info | {"reason": ans.reason, "error_code": ans.error_code}, []
    if parsed is None:  # disk cache hits go through the current schema checks as well
        error = validate(ans.body)
        if error:
            return info | {"status": "FAILED", "reason": error, "error_code": "DATA_MALFORMED"}, []
    entry = service.cache.get(url)
    if entry is None:
        return info | {"status": "FAILED", "reason": "Archive response could not be verified after caching."}, []
    return info | {"sha256": entry.sha256, "fetched_at": entry.fetched_at, "n_rows": len(parsed), "bytes": entry.size}, parsed
