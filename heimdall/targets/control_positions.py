"""Locate comparison stars using the inputs of a particular exposure."""

import math
from collections import Counter
from dataclasses import replace

from ..context import CachedService
from ..context.gaia import GAIA_ENDPOINTS, GaiaCatalogue
from .control_series import gaia_id
from .measure import reference_from_star


def _finite(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def _field_stars(doc, settings):
    field = doc.get("field_catalogue") or {}
    cutout = doc.get("cutout") or {}
    endpoint = next((e for e in GAIA_ENDPOINTS if e[0] == field.get("service")), None)
    values = [cutout.get(k) for k in ("center_ra_deg", "center_dec_deg", "size_deg")] + [field.get("g_max")]
    if doc.get("data_origin") != "REAL" or field.get("status") != "COMPLETED" or not endpoint or not all(map(_finite, values)):
        return {}
    ra, dec, size, g_max = values
    cache = CachedService("gaia", replace(settings, offline=True))
    query = GaiaCatalogue(cache, endpoint).cone(ra, dec, size * .75, g_max)
    counts = Counter(s.source_id for s in query.stars)
    return {s.source_id: s for s in query.stars if counts[s.source_id] == 1 and s.pmra is not None and s.pmdec is not None}


def control_positions(doc, exposure, settings):
    """Prefer the recorded fit coordinate. Reconstruct older positions only from the original query and source ID."""
    mjd = exposure.get("mjd")
    controls = exposure.get("control_fluxes") or []
    ids = Counter(gaia_id(c.get("gaia_source_id")) for c in controls)
    positions = []
    stars = None
    for c in controls:
        sid = gaia_id(c.get("gaia_source_id"))
        if not sid or ids[sid] != 1 or not _finite(mjd):
            continue
        p = c.get("fit_position")
        if p is not None:
            if not isinstance(p, dict) or p.get("mjd") != mjd:
                continue
            ra, dec = p.get("ra_deg"), p.get("dec_deg")
            origin = "Recorded fit position"
        else:
            if stars is None:
                stars = _field_stars(doc, settings)
            if sid not in stars:
                continue
            predicted = reference_from_star(stars[sid]).at_mjd(mjd)
            ra, dec = predicted.ra_deg, predicted.dec_deg
            origin = "Reconstructed from cached Gaia DR3 astrometry"
        if _finite(ra) and 0 <= ra < 360 and _finite(dec) and abs(dec) <= 90:
            positions.append({"gaia_source_id": sid, "ra_deg": ra, "dec_deg": dec, "origin": origin})
    return {"investigation_id": doc["investigation_id"], "obs_id": exposure["obs_id"], "mjd": mjd,
            "catalogue_service": (doc.get("field_catalogue") or {}).get("service"), "positions": positions}
