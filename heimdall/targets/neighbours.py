"""Scope of the Gaia neighbour check in saved SPHEREx image stamps."""

from __future__ import annotations

import math

GAIA_STAMP_TEST = "Gaia neighbours inside the PSF stamp"


def _number(value):
    return isinstance(value, (float, int)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0


def assess_neighbours(result: dict) -> dict:
    catalogue = result.get("field_catalogue") or {}
    measurements = [m for m in result.get("measurements") or [] if m.get("status") == "MEASURED"]
    stamps = [m for m in measurements if isinstance(m.get("contamination"), list)]
    sightings = [c for m in stamps for c in m["contamination"]]
    ratios = [c["optical_flux_ratio_to_target"] for c in sightings if _number(c.get("optical_flux_ratio_to_target"))]
    missing_ratios = len(sightings) - len(ratios)
    bright = sorted({str(c["gaia_source_id"]) for c in sightings if c.get("gaia_source_id") is not None
                     and _number(c.get("optical_flux_ratio_to_target")) and c["optical_flux_ratio_to_target"] >= 0.1})
    separations = [c["separation_arcsec"] for c in sightings if _number(c.get("separation_arcsec"))]
    available = catalogue.get("status") == "COMPLETED" and bool(stamps)
    if catalogue.get("status") == "FAILED":
        detail = "The Gaia field search failed, so this investigation could not check nearby stars."
    elif catalogue.get("status") != "COMPLETED":
        detail = "A completed Gaia field search is missing from this investigation."
    elif not stamps:
        detail = "There are no measured image stamps with a saved neighbour check."
    elif not sightings:
        detail = f"The Gaia search returned no neighbours inside the {len(stamps)} checked image stamps."
    elif bright:
        subject = "One catalogued source reaches" if len(bright) == 1 else f"{len(bright)} catalogued sources reach"
        detail = f"{subject} at least 10% of the target’s Gaia G-band flux inside a checked stamp."
    elif missing_ratios:
        detail = "Gaia neighbours fall inside the checked image stamps."
    else:
        detail = "All catalogued neighbours in the checked stamps fall below 10% of the target’s Gaia G-band flux."
    if missing_ratios:
        pair = "pair" if missing_ratios == 1 else "pairs"
        detail += f" The relative G-band brightness is unknown for {missing_ratios} neighbour–exposure {pair}."
    return {"catalogue_status": catalogue.get("status"), "catalogue_reason": catalogue.get("reason"), "g_max": catalogue.get("g_max"),
            "search_available": available, "n_measured": len(measurements), "n_stamps_with_records": len(stamps),
            "n_with_neighbour": sum(bool(m["contamination"]) for m in stamps) if available or sightings else None,
            "bright_neighbours": bright, "n_missing_ratios": missing_ratios, "closest_arcsec": min(separations, default=None),
            "max_optical_flux_ratio": max(ratios, default=None), "summary": detail}


def gaia_only_blend_exclusion(hypothesis: dict) -> bool:
    return (hypothesis.get("slug") in ("blend_confusion", "blend_contamination")
            and hypothesis.get("status") == "DISFAVOURED" and hypothesis.get("tests_run") == [GAIA_STAMP_TEST])
