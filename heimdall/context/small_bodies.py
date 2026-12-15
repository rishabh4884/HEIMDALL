"""Known small bodies from the JPL Small-Body Identification API (sb_ident, version 1.1).

The interface follows the official documentation
(https://ssd-api.jpl.nasa.gov/doc/sb_ident.html):

- the observer is given as a geocentric ICRF state vector ``xobs`` (km, km/s);
  SPHEREx headers provide ``X_SC/Y_SC/Z_SC`` and ``VX_SC/VY_SC/VZ_SC`` at mid-exposure;
- ``obs-time`` is given as a JD (UT); the field as centre (``hh-mm-ss.ss``,
  ``dd-mm-ss.ss`` with ``M`` for negative) and half-widths in degrees;
- ``two-pass=true`` adds numerically integrated positions, and the first pass
  gives estimated position errors (``Est. error RA/Dec (")``).

A detection matches a predicted body when its separation is within
``sqrt(chi2_2^-1(gate))`` times the combined sigma (detection centroid, registration floor and
ephemeris error). When the API gives no ephemeris error, a stated provisional value is used.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import threading
import urllib.parse
from dataclasses import dataclass, field

from scipy import stats as _st

from ..engine.skygeom import angular_separation_deg
from . import CachedService

SBIDENT_URL = "https://ssd-api.jpl.nasa.gov/sb_ident.api"
EXPECTED_VERSION = "1.1"
_JPL_REQUEST = threading.Lock()


def _sexagesimal(value_deg: float, hours: bool) -> str:
    """Round the entire angle, including minute, hour and day rollover."""
    unit = 15 if hours else 1
    value = value_deg % 360 if hours else value_deg
    ticks = round(abs(value) * 360000 / unit)
    if hours:
        ticks %= 24 * 360000
    whole, remainder = divmod(ticks, 360000)
    minute, seconds = divmod(remainder, 6000)
    sign = "M" if value < 0 and ticks else ""
    return f"{sign}{whole:02d}-{minute:02d}-{seconds / 100:05.2f}"


def parse_ra(text: str) -> float:
    if not isinstance(text, str) or not re.fullmatch(r"\s*\d{1,2}:\d{1,2}:\d{1,2}(?:\.\d+)?\s*", text):
        raise ValueError("invalid JPL right ascension")
    h, m, s = (float(x) for x in text.strip().split(":"))
    if h >= 24 or m >= 60 or s >= 60:
        raise ValueError("JPL right ascension outside valid range")
    return 15.0 * (h + m / 60.0 + s / 3600.0)


def parse_dec(text: str) -> float:
    m = (
        re.fullmatch(r"""\s*([+-]?)(\d{1,2})\s+(\d{1,2})'\s*(\d{1,2}(?:\.\d+)?)"?\s*""", text)
        if isinstance(text, str)
        else None
    )
    if not m:
        raise ValueError("invalid JPL declination")
    d, minute, sec = map(float, m.groups()[1:])
    value = d + minute / 60.0 + sec / 3600.0
    if value > 90 or minute >= 60 or sec >= 60:
        raise ValueError("JPL declination outside valid range")
    return -value if m.group(1) == "-" else value


def search_radius(ra, dec, half_diagonal, detections, floor_arcsec, assumed_error_arcsec, gate_probability):
    """Enclose the cutout and all candidate gates, including distorted corners."""
    radius = half_diagonal + 0.01
    k = math.sqrt(float(_st.chi2.ppf(gate_probability, 2)))
    for d in detections:
        if not all(
            _isnum(x) for x in (d.ra, d.dec, d.sigma_major_arcsec, k, floor_arcsec, assumed_error_arcsec)
        ):
            return math.nan
        tol = k * math.hypot(d.sigma_major_arcsec, floor_arcsec, assumed_error_arcsec)
        radius = max(radius, float(angular_separation_deg(ra, dec, d.ra, d.dec)) + tol / 3600.0)
    return radius


def query_box(ra, dec, radius_deg):
    """Enclose a spherical cap in RA/Dec coordinates for SB Ident.

    The longitude at the tangent to the cap obeys sin(delta RA) =
    sin(radius) / cos(dec). Add centre rounding errors, then round each
    half-width outwards. Do not truncate a field that crosses a pole.
    """
    if not all(_isnum(x) for x in (ra, dec, radius_deg)) or radius_deg <= 0 or abs(dec) >= 90:
        raise ValueError("Invalid search centre or radius")
    # Centre is sent to 0.01 seconds of time in RA and 0.01 arcsec in Dec.
    ra_pad = 0.075 / 3600
    dec_pad = 0.005 / 3600
    if abs(dec) + radius_deg + dec_pad + 0.0001 >= 90:
        raise ValueError("The field reaches a pole. A compact RA/Dec query cannot cover all positions.")
    lon = math.degrees(math.asin(math.sin(math.radians(radius_deg)) / math.cos(math.radians(dec))))
    return {
        "fov-ra-center": _sexagesimal(ra, hours=True),
        "fov-dec-center": _sexagesimal(dec, hours=False),
        "fov-ra-hwidth": f"{math.ceil((lon + ra_pad) * 1e4) / 1e4:.4f}",
        "fov-dec-hwidth": f"{math.ceil((radius_deg + dec_pad) * 1e4) / 1e4:.4f}",
    }


@dataclass
class Prediction:
    name: str
    ra: float
    dec: float
    vmag: float | None
    error_arcsec: (
        float | None
    )  # uncertainty of the reported position; None for second-pass positions (not given)
    source_pass: str
    first_pass_error_arcsec: float | None = (
        None  # describes the two-body first-pass position, not the second pass
    )


@dataclass
class FieldQuery:
    obs_id: str
    status: str
    reason: str
    from_cache: bool
    params: dict
    predictions: list[Prediction] = field(default_factory=list)
    api_version: str | None = None
    response_sha256: str | None = None


def _table(payload, which):
    count = payload.get(f"n_{which}_pass")
    fields = payload.get(f"fields_{which}", [])
    rows = payload.get(f"data_{which}_pass", [])
    if (
        type(count) is not int
        or count < 0
        or not isinstance(rows, list)
        or len(rows) != count
        or not isinstance(fields, list)
        or not all(isinstance(k, str) for k in fields)
        or len(fields) != len(set(fields))
    ):
        raise ValueError(f"missing or inconsistent {which}-pass object count or columns")
    table = {}
    for row in rows:
        if not isinstance(row, list) or len(row) != len(fields):
            raise ValueError(f"truncated {which}-pass row")
        rec = dict(zip(fields, row, strict=True))
        name = rec.get("Object name")
        if not isinstance(name, str) or not name.strip() or name.strip() in table:
            raise ValueError(f"missing or repeated object identifier in {which} pass")
        table[name.strip()] = rec
    return table


def parse_response(raw: bytes) -> tuple[list[Prediction], str]:
    payload = json.loads(raw.decode("utf-8"))
    if (
        not isinstance(payload, dict)
        or payload.get("error")
        or not isinstance(payload.get("signature"), dict)
    ):
        raise ValueError("missing JPL signature or error response")
    signature = payload["signature"]
    version = signature.get("version")
    if version != EXPECTED_VERSION or signature.get("source") != "NASA/JPL Small-Body Identification API":
        raise ValueError("unexpected JPL service or SB Ident version")
    first = _table(payload, "first")
    second = _table(payload, "second")
    out = []
    # When the second (numerically integrated) pass ran, it alone lists the bodies in the field; first-pass rows are
    # two-body screening candidates, many far outside it. The first pass only supplies error estimates.
    for name in sorted(second):
        rec = second[name]
        first_err = None
        f = first.get(name)
        if f is not None:
            vals = [
                float(f[k]) for k in ('Est. error RA (")', 'Est. error Dec (")') if k in f and _isnum(f[k])
            ]
            first_err = max(vals) if vals else None
        vmag = float(rec["Visual magnitude (V)"]) if _isnum(rec.get("Visual magnitude (V)")) else None
        out.append(
            Prediction(
                name=name,
                ra=parse_ra(rec["Astrometric RA (hh:mm:ss)"]),
                dec=parse_dec(rec["Astrometric Dec (dd mm'ss\")"]),
                vmag=vmag,
                error_arcsec=None,
                source_pass="second",
                first_pass_error_arcsec=first_err,
            )
        )
    return out, version


def _isnum(x) -> bool:
    try:
        return math.isfinite(float(x))
    except (TypeError, ValueError):
        return False


class SmallBodyIdentifier:
    def __init__(self, service: CachedService, vmag_limit: float = 21.0) -> None:
        self.service = service
        self.vmag_limit = vmag_limit

    def field(
        self,
        obs_id: str,
        mjd_utc: float,
        ra: float,
        dec: float,
        half_width_deg: float,
        state_km: tuple | None,
    ) -> FieldQuery:
        if state_km is None or len(state_km) not in (3, 6) or not all(_isnum(v) for v in state_km[:3]):
            return FieldQuery(obs_id, "FAILED", "no observer state vector in the product", False, {})
        if not _isnum(mjd_utc):
            return FieldQuery(obs_id, "FAILED", "no valid observation time in the product", False, {})
        try:
            bounds = query_box(ra, dec, half_width_deg)
        except ValueError as exc:
            return FieldQuery(obs_id, "FAILED", str(exc), False, {})
        vector = state_km if all(_isnum(v) for v in state_km) else state_km[:3]
        # mag-required=true and vmag-lim keep the query to bodies bright enough to matter (minutes -> about 25 s).
        # Bodies without magnitude parameters (mostly comets) are therefore not checked.
        params = {
            "xobs": ",".join(f"{v:.6E}" for v in vector),
            "obs-time": f"{mjd_utc + 2400000.5:.6f}",
            **bounds,
            "two-pass": "true",
            "suppress-first-pass": "false",
            "mag-required": "true",
            "vmag-lim": f"{self.vmag_limit:g}",
            "req-elem": "false",
        }
        url = SBIDENT_URL + "?" + urllib.parse.urlencode(params)

        def validate(raw: bytes):
            try:
                parse_response(raw)
            except (ValueError, KeyError, TypeError) as exc:
                return f"unexpected sb_ident response: {exc}"
            return None

        with _JPL_REQUEST:
            ans = self.service.fetch(url, validate=validate)
        if ans.status != "COMPLETED":
            return FieldQuery(obs_id, ans.status, ans.reason, False, params)
        # Older caches may predate the count, signature and row checks.
        try:
            preds, version = parse_response(ans.body)
        except (ValueError, KeyError, TypeError) as exc:
            return FieldQuery(
                obs_id, "FAILED", f"Invalid stored SB Ident response. {exc}", ans.from_cache, params
            )
        return FieldQuery(
            obs_id,
            "COMPLETED",
            "",
            ans.from_cache,
            params,
            preds,
            version,
            hashlib.sha256(ans.body).hexdigest(),
        )


def match_detections(
    detections, query: FieldQuery, floor_arcsec: float, assumed_error_arcsec: float, gate_probability: float
) -> list[dict]:
    """Known bodies predicted within tolerance of each detection of one image."""
    if query.status != "COMPLETED":
        return []
    k = math.sqrt(float(_st.chi2.ppf(gate_probability, 2)))
    out = []
    for d in detections:
        for p in query.predictions:
            if d.obs_id != query.obs_id:
                continue
            err = p.error_arcsec if p.error_arcsec is not None else assumed_error_arcsec
            tol = k * math.sqrt(d.sigma_major_arcsec**2 + floor_arcsec**2 + err**2)
            sep = float(angular_separation_deg(d.ra, d.dec, p.ra, p.dec)) * 3600.0
            if sep <= tol:
                out.append(
                    {
                        "det_id": d.det_id,
                        "obs_id": d.obs_id,
                        "name": p.name,
                        "separation_arcsec": sep,
                        "tolerance_arcsec": tol,
                        "vmag": p.vmag,
                        "ephemeris_error_arcsec": p.error_arcsec,
                        "ephemeris_error_assumed": p.error_arcsec is None,
                        "mjd": d.mjd,
                        "predicted_ra_deg": p.ra,
                        "predicted_dec_deg": p.dec,
                        "source_pass": p.source_pass,
                        "sigma_used_arcsec": err,
                    }
                )
    # A single predicted object cannot be assigned to several peaks, or
    # vice versa, simply by the order in which a table happened to arrive.
    for m in out:
        m["ambiguous"] = any(
            other is not m and (m["det_id"] == other["det_id"] or m["name"] == other["name"]) for other in out
        )
    return out


def _visits(matches):
    # Paired detectors can share a single spacecraft exposure. Count the
    # image once even if detector times are represented at different precision.
    by_exposure = {}
    for m in matches:
        exposure = re.sub(r"D[1-6]$", "", m["obs_id"])
        key = round(float(m["mjd"]) * 86400.0) if _isnum(m.get("mjd")) else exposure
        by_exposure.setdefault(exposure, key)
    return len(set(by_exposure.values()))


def confirm_across_subjects(status: dict, all_matches: list[dict]) -> dict:
    """Upgrade a one-image match when the same body is matched, at its predicted positions, in other images too.

    A body predicted by its ephemeris at several times and positions and found at each one is identified even
    when HEIMDALL's association split it into several single-image sources (it moves between images).
    """
    if (
        status.get("status") != "PROBABLE_MATCH"
        or status.get("partial")
        or status.get("ambiguous")
        or status.get("incomplete_queries")
    ):
        return status
    supported = [m for m in all_matches if m["name"] == status["name"] and not m.get("ambiguous")]
    images = sorted({m["obs_id"] for m in supported})
    if _visits(supported) < 2:
        return status
    return {
        **status,
        "status": "CONFIRMED_MATCH",
        "n_images_matched_all_sources": len(images),
        "images": images,
        "n_distinct_exposures": _visits(supported),
        "note": f"{status['name']} matches predictions in {_visits(supported)} distinct exposures across separate sources.",
    }


def subject_status(det_obs_ids: list[str], matches: list[dict], queries: dict[str, FieldQuery]) -> dict:
    """Known-object state for a subject (source or track) from its detections' images."""
    relevant = sorted(set(det_obs_ids))
    incomplete = [o for o in relevant if o not in queries or queries[o].status != "COMPLETED"]
    names: dict[str, set] = {}
    matches = [
        m
        for m in matches
        if m["obs_id"] in queries and m["obs_id"] in relevant and queries[m["obs_id"]].status == "COMPLETED"
    ]
    for m in matches:
        names.setdefault(m["name"], set()).add(m["obs_id"])
    if names:
        name, imgs = min(names.items(), key=lambda kv: (-len(kv[1]), kv[0]))
        # Confirmed only when the body explains every detection image of the subject. A body matching some images of a track while
        # the others are unexplained makes the track a mixed association, not an identified body.
        partial = len(imgs) < len(relevant)
        chosen = [m for m in matches if m["name"] == name]
        ambiguous = len(names) > 1 or len(chosen) > len(imgs) or any(m.get("ambiguous") for m in chosen)
        visits = _visits(chosen)
        state = (
            "CONFIRMED_MATCH"
            if visits >= 2 and not (ambiguous or partial or incomplete)
            else "PROBABLE_MATCH"
        )
        out = {
            "status": state,
            "name": name,
            "n_images_matched": len(imgs),
            "n_images": len(relevant),
            "matches": matches,
            "incomplete_queries": incomplete,
            "n_distinct_exposures": visits,
            "ambiguous": ambiguous,
            "matching_bodies": sorted(names),
        }
        if partial:
            out["partial"] = True
            out["note"] = (
                f"{name} matches {len(imgs)} of {len(relevant)} detection images; the other detections are not explained by it"
            )
        elif visits < 2:
            out["note"] = "Only one exposure time supports the identification. Another epoch is needed."
        if ambiguous:
            out["note"] = (
                "Overlapping match regions leave more than one plausible assignment. Check each position."
            )
        return out
    if not relevant:
        return {"status": "NOT_ASSESSABLE", "reason": "No detections to check against predicted positions."}
    if incomplete:
        return {
            "status": "NOT_ASSESSABLE",
            "reason": f"{len(incomplete)} of {len(relevant)} image queries did not complete",
            "incomplete_queries": incomplete,
            "n_images": len(relevant),
        }
    limits = sorted({str(getattr(queries[o], "params", {}).get("vmag-lim", "")) for o in relevant} - {""})
    scope = f" through V = {limits[0]}" if len(limits) == 1 else " within the queried magnitude limits"
    return {
        "status": "NO_MATCH",
        "n_images": len(relevant),
        "limiting_magnitudes": limits,
        "reason": f"No JPL SB Ident position matched{scope}. Objects without magnitude estimates and fainter bodies remain possible.",
    }
