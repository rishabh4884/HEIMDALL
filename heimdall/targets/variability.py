"""Uncertainty-aware light curves and variability tests for a target.

SPHEREx observes a sky position through a linear variable filter, so successive exposures sample different
wavelengths. A raw flux-versus-time list therefore mixes spectrum and time. This module never treats it as one
light curve: points are grouped into *comparable series* (same detector and release, wavelengths within a
fraction of the bandwidth, see ``engine.temporal.build_series``) and each series is tested separately.

Calibration and contamination are handled with the target's own field:

- only Gaia stars measured in every exposure of the same band enter its comparison.
  Their scatter sets a shared error scale and a finite-sample reference rank.
- saturation/non-linearity flags, neighbour contamination, pipeline-version mixing and single-detector coverage
  are reported as caveats that downgrade the verdict instead of being silently ignored.

Measurements below 3 sigma with stable image fits yield formal upper limits and are not used in chi2 tests.
No period is ever fitted: ``period_assessment`` states the sampling requirement and why it fails or passes.
"""

from __future__ import annotations

import math
from collections import Counter, defaultdict

import numpy as np

from ..engine.config import EngineConfig
from ..engine.spectral import assemble_spectrum, compare_point_sets
from ..engine.temporal import ComparableSeries, SeriesPoint, VariabilityResult, build_epochs, build_series
from .control_series import (DETECT_SIGMA, MIN_SNR, RANK_LIMIT, compare_field, finite, rank_reference)
from .flux_checks import hold_reasons, image_checks
from .repeat_flux import signed_repeats

MIN_EPOCHS_FOR_TREND = 3
MIN_EPOCHS_FOR_PERIOD = 6  # and a baseline of at least two cycles of any candidate period
CONTAMINATION_RATIO_LIMIT = 0.1
METHOD_VERSION = "1.6.0-provisional"


def _point(m: dict, epoch_of: dict[str, int], duplicate=False) -> tuple[SeriesPoint, dict | None]:
    f = m["forced"]
    reasons: list[str] = []
    flux, sigma = f.get("flux_ujy"), f.get("flux_sigma_ujy")
    snr = flux / sigma if finite(flux) and finite(sigma) and sigma > 0 else None
    usable = f.get("status") == "MEASURED" and finite(snr)
    if not usable:
        reasons += list(f.get("reasons") or ["FORCED_PHOTOMETRY_UNUSABLE"])
    if m.get("saturation_risk"):
        usable = False
        reasons.append("SATURATION_OR_NONLINEARITY_FLAGS")
    if duplicate or m["obs_id"] not in epoch_of:
        usable = False
        reasons.append("DUPLICATE_EXPOSURE" if duplicate else "NO_VALID_EPOCH")
    wl = f.get("wavelength_um")
    if not finite(wl) or wl <= 0:
        usable = False
        reasons.append("NO_WAVELENGTH")
    if not finite(f.get("bandwidth_um")) or f["bandwidth_um"] <= 0:
        usable = False
        reasons.append("NO_BANDWIDTH")
    if not m.get("detector") or not m.get("release"):
        usable = False
        reasons.append("UNKNOWN_DETECTOR_OR_RELEASE")
    if usable:
        held = hold_reasons(m, snr)
        if held:
            usable = False
            reasons.extend(held)
    limit = None
    if usable and snr is not None and snr < MIN_SNR:
        limit = {"obs_id": m["obs_id"], "mjd": m["mjd"], "wavelength_um": wl, "upper_limit_3sigma_ujy": max(f["flux_ujy"], 0.0) + 3.0 * f["flux_sigma_ujy"],
                 "state": "UPPER_LIMIT", "measured_flux_ujy": f["flux_ujy"], "sigma_ujy": f["flux_sigma_ujy"]}
        usable = False
        reasons.append("BELOW_3_SIGMA_CENSORED")
    return (SeriesPoint(obs_id=m["obs_id"], mjd=m.get("mjd") if finite(m.get("mjd")) else None, epoch_index=epoch_of.get(m["obs_id"]), detector=m.get("detector"), release=m.get("release"),
                        pipeline_version=m.get("pipeline_version"), wavelength_um=wl if finite(wl) else None, bandwidth_um=f.get("bandwidth_um"),
                        wavelength_source=f.get("wavelength_source"), flux_ujy=flux if finite(flux) else None, flux_sigma_ujy=sigma if finite(sigma) else None,
                        measurement="FORCED", det_id=None, quality_grade=None, peak_flags=list(f.get("peak_flags") or []), usable=bool(usable),
                        reasons=reasons), limit)


def _series_summary(s: ComparableSeries, r: VariabilityResult | None, scale: float) -> dict:
    d = {"series_id": s.series_id, "detector": s.detector, "release": s.release, "wavelength_um": s.wavelength_um,
         "wavelength_span_um": s.wavelength_span_um, "bandwidth_um": s.bandwidth_um, "n_points": len(s.points), "n_epochs": s.n_epochs,
         "pipeline_versions": s.pipeline_versions, "points": [{"obs_id": p.obs_id, "mjd": p.mjd, "flux_ujy": p.flux_ujy,
                                                               "flux_sigma_ujy": p.flux_sigma_ujy, "wavelength_um": p.wavelength_um} for p in s.points]}
    if r is not None:
        d["test"] = {"status": r.status, "reasons": r.reasons, "weighted_mean_ujy": r.weighted_mean_ujy, "chi2": r.chi2, "dof": r.dof,
                     "reduced_chi2": (r.chi2 / r.dof) if r.chi2 is not None and r.dof else None,
                     "sigma_equivalent": r.significance.sigma_equivalent if r.significance else None,
                     "log10_p": r.significance.log10_p if r.significance else None, "peak_to_peak_ujy": r.peak_to_peak_ujy,
                     "fractional_peak_to_peak": (r.peak_to_peak_ujy / r.weighted_mean_ujy) if r.peak_to_peak_ujy is not None and r.weighted_mean_ujy else None,
                     "max_abs_pull": r.max_abs_pull, "leave_one_out_sigma": r.leave_one_out.sigma_equivalent if r.leave_one_out else None,
                     "error_scale_applied": scale}
    return d


PSF_FWHM_SPREAD_LIMIT = 0.2  # fractional spread of PSF FWHM within a series above which PSF treatment is a stated limitation


def series_comparability(s: ComparableSeries, meas_by_obs: dict[str, dict], err: dict, tolerance_fraction: float,
                         min_points: int = 3, min_epochs: int = 2) -> dict:
    """First-class comparison record for one comparable series: ``COMPARABLE``, ``COMPARABLE_WITH_LIMITATIONS`` or ``NOT_COMPARABLE``.

    Each dimension is recorded with its evidence. ``NOT_COMPARABLE`` (fewer than 3 points or 2 epochs) means no change significance may be
    computed from the series; limitations are carried into the verdict's caveats, never silently ignored."""
    ms = [meas_by_obs.get(p.obs_id, {}) for p in s.points]
    def dim(name, status, detail, **extra):
        return {"dimension": name, "status": status, "detail": detail, **extra}
    fwhm = [m.get("psf_fwhm_arcsec") for m in ms if m.get("psf_fwhm_arcsec")]
    spread = (max(fwhm) - min(fwhm)) / float(np.median(fwhm)) if len(fwhm) >= 2 else 0.0
    regs = [((m.get("registration") or {}).get("status")) for m in ms]
    blends = [c for m in ms for c in m.get("contamination") or [] if c.get("optical_flux_ratio_to_target", 0) >= CONTAMINATION_RATIO_LIMIT]
    flagged = [p.obs_id for p in s.points if p.peak_flags]
    dims = [
        dim("sampling", "OK" if sum(p.usable for p in s.points) >= min_points and s.n_epochs >= min_epochs else "NOT_COMPARABLE",
            f"{sum(p.usable for p in s.points)} usable points over {s.n_epochs} epochs (minimum {min_points} points, {min_epochs} epochs)"),
        dim("passband", "OK", f"single detector {s.detector}, release {s.release}; wavelength span {s.wavelength_span_um:.4f} um within "
            f"{tolerance_fraction} x bandwidth ({s.tolerance_um:.4f} um)"),
        dim("processing_versions", "OK" if len(s.pipeline_versions) <= 1 else "LIMITATION", f"pipeline versions {s.pipeline_versions}"),
        dim("registration", "OK" if regs and all(r == "ESTIMATED" for r in regs) else "LIMITATION",
            f"control-star registration per image: {sorted({str(r) for r in regs})}"),
        dim("psf_treatment", "OK" if spread <= PSF_FWHM_SPREAD_LIMIT else "LIMITATION",
            f"PSF FWHM spread {spread:.2f} (limit {PSF_FWHM_SPREAD_LIMIT}) over {len(fwhm)} images" if fwhm else "PSF FWHM not recorded",
            fwhm_arcsec=[round(f, 3) for f in fwhm]),
        dim("noise_model", "OK" if err.get("status") == "COMPLETED" else "LIMITATION",
            "field error scale estimated from control stars" if err.get("status") == "COMPLETED" else f"formal errors only ({err.get('reason')})"),
        dim("blending", "OK" if not blends else "LIMITATION", f"{len(blends)} neighbour(s) with optical flux ratio >= {CONTAMINATION_RATIO_LIMIT} in the PSF stamp"),
        dim("pixel_flags", "OK" if not flagged else "LIMITATION", f"{len(flagged)} point(s) with flags at the peak pixel", obs_ids=flagged),
        dim("saturation", "OK", "saturated or non-linear images are excluded before series construction"),
    ]
    status = ("NOT_COMPARABLE" if any(d["status"] == "NOT_COMPARABLE" for d in dims)
              else "COMPARABLE_WITH_LIMITATIONS" if any(d["status"] == "LIMITATION" for d in dims) else "COMPARABLE")
    return {"status": status, "dimensions": dims, "limitations": [d["dimension"] for d in dims if d["status"] == "LIMITATION"],
            "change_significance_allowed": status != "NOT_COMPARABLE"}


def _trend(s: ComparableSeries, scaled_systematic_fraction: float) -> dict:
    ep = {p.epoch_index for p in s.points if p.epoch_index is not None}
    if len(ep) < MIN_EPOCHS_FOR_TREND or len(s.points) < MIN_EPOCHS_FOR_TREND:
        return {"series_id": s.series_id, "status": "NOT_ASSESSABLE", "reason": f"fewer than {MIN_EPOCHS_FOR_TREND} epochs"}
    t = np.array([p.mjd for p in s.points], dtype=float)
    f = np.array([p.flux_ujy for p in s.points], dtype=float)
    sg = np.hypot([p.flux_sigma_ujy for p in s.points], f * scaled_systematic_fraction)
    tt = (t - t.mean()) / 365.25
    w = 1.0 / sg ** 2
    A = np.vstack([np.ones_like(tt), tt]).T
    cov = np.linalg.inv((A.T * w) @ A)
    beta = cov @ ((A.T * w) @ f)
    chi2 = float(np.sum(w * (f - A @ beta) ** 2))
    z = beta[1] / math.sqrt(cov[1, 1])
    return {"series_id": s.series_id, "status": "COMPLETED", "slope_ujy_per_yr": float(beta[1]), "slope_sigma_ujy_per_yr": float(math.sqrt(cov[1, 1])),
            "slope_significance_sigma": float(abs(z)), "chi2": chi2, "dof": len(f) - 2,
            "note": "a straight-line trend; with so few epochs it cannot separate a trend from slow variability"}


def period_assessment(epochs: int, baseline_days: float, n_points: int) -> dict:
    ok = epochs >= MIN_EPOCHS_FOR_PERIOD
    return {"status": "NOT_ASSESSABLE" if not ok else "SAMPLING_ADEQUATE_FOR_SEARCH_ONLY",
            "n_epochs": epochs, "baseline_days": baseline_days, "n_points": n_points,
            "reason": (f"{epochs} epochs over {baseline_days:.0f} d; a period search needs at least {MIN_EPOCHS_FOR_PERIOD} epochs and a baseline "
                       "covering at least two cycles of any claimed period, and SPHEREx wavelength sampling varies between exposures")
            if not ok else "sampling meets the minimum epoch count; no period search is performed by this analysis",
            "period_days": None}


def analyse_variability(measurements: list[dict], cfg: EngineConfig, *, extra_caveats: list[str] | None = None,
                        target_gaia_id: str | None = None) -> dict:
    meas = [m for m in measurements if m["status"] == "MEASURED" and m.get("forced")]
    counts = Counter(m["obs_id"] for m in meas)
    times = [(m["obs_id"], m["mjd"]) for m in meas if finite(m.get("mjd")) and counts[m["obs_id"]] == 1]
    epochs, epoch_of = build_epochs(times, cfg.temporal.epoch_gap_days)
    pts, limits = [], []
    for m in meas:
        p, lim = _point(m, epoch_of, counts[m["obs_id"]] != 1)
        pts.append(p)
        if lim is not None:
            limits.append(lim)
    baseline = max((t for _, t in times), default=0.) - min((t for _, t in times), default=0.)
    series = build_series(pts, cfg.temporal.wavelength_tolerance_fraction, "TGT")
    series_out, scaled_points = [], {}
    meas_by_obs = {m["obs_id"]: m for m in meas}
    for raw in series:
        s, r, err, scale, reference = compare_field(raw, meas_by_obs, cfg.temporal, target_gaia_id)
        scaled_points.update({p.obs_id: p for p in s.points})
        d = _series_summary(s, r, scale)
        d["comparability"] = series_comparability(s, meas_by_obs, err, cfg.temporal.wavelength_tolerance_fraction,
                                                  cfg.temporal.min_points_variability, cfg.temporal.min_epochs_variability)
        if r.status == "COMPLETED" and r.dof:
            d["test"]["control_comparison"] = reference
        d["trend"] = _trend(s, scale * cfg.temporal.flux_systematic_fraction)
        series_out.append(d)
    completed = [d for d in series_out if d["test"].get("control_comparison") and d["comparability"]["change_significance_allowed"]]
    for d in completed:
        rank_reference(d["test"], len(completed))
    tgt_scaled = [scaled_points.get(p.obs_id, p) for p in pts]
    # Cross-epoch spectral comparison (bands matched by wavelength, never by time alone).
    by_epoch: dict[int, list[SeriesPoint]] = defaultdict(list)
    for p in tgt_scaled:
        if p.epoch_index is not None:
            by_epoch[p.epoch_index].append(p)
    comps = []
    keys = sorted(by_epoch)
    for a, b in zip(keys, keys[1:]):
        c = compare_point_sets(f"epoch {a} vs {b}", by_epoch[a], by_epoch[b], cfg.temporal.wavelength_tolerance_fraction)
        comps.append({"label": c.label, "status": c.status, "reasons": c.reasons, "n_pairs": c.n_pairs,
                      "comparability": "NOT_COMPARABLE" if c.status != "COMPLETED" or not c.n_pairs else "COMPARABLE_WITH_LIMITATIONS",
                      "comparability_note": "matched bands from different epochs (non-simultaneous; same detector/wavelength tolerance)",
                      "sigma_equivalent": c.significance.sigma_equivalent if c.significance else None,
                      "pairs": c.pairs[:12]})
    spectrum = assemble_spectrum("target", [p for p in tgt_scaled if p.usable])
    # Caveats.
    caveats = list(extra_caveats or [])
    checks = image_checks(meas)
    if checks["n_withheld"]:
        caveats.append(f"{checks['n_withheld']} forced fits failed image checks and were withheld from limits and variability tests. Inspect their signed fluxes and residuals.")
    if any(row["flags"] and not row["held"] for row in checks["rows"]):
        caveats.append("Some retained fits show sensitivity to individual pixels, background or the source model. Formal errors may understate the uncertainty.")
    if any(m.get("saturation_risk") for m in meas):
        caveats.append(f"{sum(1 for m in meas if m.get('saturation_risk'))} of {len(meas)} measured images have saturation/non-linearity flags in the PSF footprint (excluded from tests)")
    heavy = [(m["obs_id"], c) for m in meas for c in m.get("contamination", []) if c.get("optical_flux_ratio_to_target", 0) >= CONTAMINATION_RATIO_LIMIT]
    if heavy:
        caveats.append(f"Gaia neighbour(s) with optical flux ratio >= {CONTAMINATION_RATIO_LIMIT} inside the PSF stamp (e.g. {heavy[0][1]['gaia_source_id']} at {heavy[0][1]['separation_arcsec']:.1f} arcsec); not deblended")
    versions = sorted({p.pipeline_version for p in pts if p.pipeline_version})
    if len(versions) > 1:
        caveats.append(f"mixed pipeline versions {versions}: calibration differences can mimic variability")
    if len({p.detector for p in pts if p.usable}) <= 1 and pts:
        caveats.append("single detector in the usable measurements (no cross-detector calibration check)")
    for d in completed:
        test = d["test"]
        ref = test["control_comparison"]
        if ref["error_model"]["status"] != "COMPLETED":
            caveats.append(f"{d['series_id']} uses formal errors. {ref['error_model']['reason']} for the field scale.")
        extra = [x for x in d["comparability"]["limitations"] if x not in {"processing_versions", "noise_model", "blending"}]
        if extra:
            caveats.append(f"series {d['series_id']} is comparable only with limitations: {', '.join(extra)} (see its comparison record)")
        if (test.get("sigma_equivalent") or 0) >= DETECT_SIGMA and (test.get("leave_one_out_sigma") or 0) < MIN_SNR:
            caveats.append(f"{d['series_id']} falls below 3σ without its largest residual. Inspect that exposure for an isolated event or artefact.")
    significant = [d for d in completed if (d["test"].get("sigma_equivalent") or 0) >= DETECT_SIGMA]
    survive = [d for d in significant if d["test"]["control_comparison"]["status"] == "PASSES_RANK"]
    best = max(survive or completed, key=lambda d: d["test"].get("sigma_equivalent") or 0, default=None)
    reference = best["test"]["control_comparison"] if best else {}
    if not completed:
        verdict, why = "NOT_ASSESSABLE", "no comparable series has at least the minimum points and epochs"
    elif survive:
        verdict = "VARIABILITY_DETECTED_WITH_CAVEATS" if caveats else "VARIABILITY_DETECTED"
        why = f"{best['series_id']} passed the formal threshold and matched-star check. " + reference["reason"]
    elif significant:
        verdict = "SIGNIFICANT_BUT_NOT_DISTINGUISHABLE_FROM_FIELD_SYSTEMATICS"
        why = f"{best['series_id']} passed the formal threshold. " + reference["reason"]
    else:
        verdict, why = "NO_SIGNIFICANT_VARIABILITY", "no completed series exceeds the significance threshold"
    return {"method_id": "target_variability", "method_version": METHOD_VERSION, "status": "COMPLETED" if completed else "INSUFFICIENT_INPUTS",
            "verdict": verdict, "verdict_reason": why, "verdict_series_id": best["series_id"] if best else None,
            "thresholds": {"detect_sigma": DETECT_SIGMA, "reference_rank_limit": RANK_LIMIT, "min_snr": MIN_SNR},
            "n_images": len(measurements), "n_measured": len(meas), "n_points_usable": sum(p.usable for p in pts), "n_upper_limits": len(limits),
            "n_epochs": len(epochs), "epochs": [{"index": e.index, "mjd_start": e.mjd_start, "mjd_end": e.mjd_end, "n": e.n_observations} for e in epochs],
            "signed_repeats": signed_repeats(pts, meas, cfg.temporal, target_gaia_id),
            "image_checks": checks, "baseline_days": baseline, "series": series_out, "upper_limits": limits, "epoch_comparisons": comps, "spectrum": {
                "coverage": spectrum.coverage, "band_means": spectrum.band_means, "slope": spectrum.slope, "notes": spectrum.notes},
            "control_reference": {"scope": "VERDICT_SERIES_ONLY", "error_model": reference.get("error_model", {}),
                                  "n_control_series_completed": reference.get("matched_stars", 0),
                                  "minimum_stars": reference.get("minimum_stars"), "status": reference.get("status"),
                                  "reason": reference.get("reason"), "tests": len(completed),
                                  "note": "The rank compares scatter in shared images. Different colours, brightness and shared noise can affect it."},
            "period_assessment": period_assessment(len(epochs), baseline, sum(p.usable for p in pts)),
            "caveats": caveats,
            "comparability_summary": {k: sum(1 for d in series_out if d["comparability"]["status"] == k)
                                      for k in ("COMPARABLE", "COMPARABLE_WITH_LIMITATIONS", "NOT_COMPARABLE")},
            "light_curve": [{"obs_id": p.obs_id, "mjd": p.mjd, "wavelength_um": p.wavelength_um, "detector": p.detector, "flux_ujy": p.flux_ujy,
                             "flux_sigma_ujy": p.flux_sigma_ujy, "usable": p.usable, "reasons": p.reasons, "flags": p.peak_flags,
                             "epoch_index": p.epoch_index} for p in pts],
            "units": {"flux": "microJansky (F_nu)", "wavelength": "micrometre", "time": "MJD (UTC)"},
            }
