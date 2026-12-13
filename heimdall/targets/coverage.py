"""Metadata-only screening for an image of a point target, before any download."""

from __future__ import annotations

import math
from collections import Counter

from ..engine.footprints import footprint_margin_deg, parse_polygon

# Allow for the stamp radius and separately for a polygon that approximates
# a curved, distorted detector boundary. Neither calibrates WCS uncertainty.
STAMP_ARCSEC = 40.0
POLYGON_ALLOWANCE_ARCSEC = 40.0
EDGE_ARCSEC = STAMP_ARCSEC + POLYGON_ALLOWANCE_ARCSEC
METHOD = "spherical_footprint/2"


def _uncertainty(position):
    mat = position.cov_arcsec2
    total = mat[0][0] + mat[1][1]
    if not math.isfinite(total) or total < 0:
        raise ValueError("Invalid tangent-plane covariance")
    return 3 * math.sqrt(total)


def _classify(poly, ref, when, base, cache):
    if not poly:
        return "UNKNOWN", None, None
    margin = footprint_margin_deg(poly, base.ra_deg, base.dec_deg)
    if margin is None:
        return "UNKNOWN", None, None
    # Bound the angular travel before doing expensive epoch propagation.
    # This shortcut can only retain an image, never exclude one.
    years = abs(when - base.mjd) / 365.25
    speed = math.hypot(ref.pmra_mas_yr or 0.0, ref.pmdec_mas_yr or 0.0) / 1000
    error = math.hypot(ref.pmra_err_mas_yr or 0.0, ref.pmdec_err_mas_yr or 0.0) / 1000
    parallax = (abs(ref.parallax_mas or 0.0) + 3 * abs(ref.parallax_err_mas or 0.0)) / 1000
    travel = years * (speed + 3 * error) + 2.1 * parallax
    if margin * 3600 > EDGE_ARCSEC + _uncertainty(base) + travel + 10.0 and abs(base.dec_deg) < 89.0:
        return "INTERIOR", None, None
    if when not in cache:
        cache[when] = ref.at_mjd(when)
    pos = cache[when]
    dist = footprint_margin_deg(poly, pos.ra_deg, pos.dec_deg)
    if dist is None:
        return "UNKNOWN", None, None
    dist *= 3600
    allowance = EDGE_ARCSEC + _uncertainty(pos)
    if dist < -allowance:
        return "OUTSIDE", dist, allowance
    if dist < allowance:
        return "EDGE", dist, allowance
    return "INTERIOR", dist, allowance


def assess_footprints(records, ref, base_time):
    """Return per-ID priorities plus the auditable exceptions, with no flux or name input."""
    cache = {}
    base = ref.at_mjd(base_time)
    cases = {}
    review = []
    for time, oid, footprint in records:
        try:
            state, margin, guard = _classify(parse_polygon(footprint), ref, time, base, cache)
        except (ValueError, ArithmeticError, TypeError):
            # Uncertain geometry must not be turned into an absence of coverage.
            state, margin, guard = "UNKNOWN", None, None
        cases[oid] = state
        if state in ("EDGE", "OUTSIDE"):
            review.append(
                {"obs_id": oid, "mjd": time, "status": state, "margin_arcsec": margin, "guard_arcsec": guard}
            )
    counts = Counter(cases.values())
    return cases, {
        "method": METHOD,
        "edge_arcsec": EDGE_ARCSEC,
        "stamp_arcsec": STAMP_ARCSEC,
        "polygon_allowance_arcsec": POLYGON_ALLOWANCE_ARCSEC,
        "n_interior": counts["INTERIOR"],
        "n_unknown": counts["UNKNOWN"],
        "n_edge": counts["EDGE"],
        "n_outside": counts["OUTSIDE"],
        "exceptions": review,
        "interpretation": "Positive margins are inside the reported footprint. Prioritize full stamps, keep unknown coverage, defer edges and skip likely misses. FITS coverage is checked separately.",
    }


def eligible_count(selection):
    """The exposure cap cannot recover an image that misses the requested position."""
    total = selection.get("n_timed_unique", selection.get("n_available"))
    missed = (selection.get("footprint_check") or {}).get("n_outside", 0)
    return max(0, total - missed) if total is not None else None
