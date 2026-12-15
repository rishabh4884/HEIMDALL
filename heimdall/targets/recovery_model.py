"""Predict one *instrument experiment*, never a source class or detection.

The inputs are available before adding sources. Do not use the site's flux,
neighbourhood test outcomes or the target's identity. Equal weight per sky
direction prevents the longer exposure sequences from dominating the fit.
"""

from __future__ import annotations

import math
from collections import Counter

import numpy as np
from scipy.optimize import minimize
from scipy.special import expit, ndtr

from ..engine.contrast import LEVELS, METHOD
from .control_series import finite

MODEL = "offset_recovery/1"
MULTIPLE = 7
MIN_SITES = 8
MIN_FIELDS = 8
INDEX = LEVELS.index(MULTIPLE)
PENALTY = 0.005
METHOD_ID = "matched_filter_psf_fit"
PIPELINE = "1.1.1"
CONFIG_HASH = "sha256:2df6ff5d869312505cd8fa1adff065c31834f6e85ff48fe8b5fa4d80db399349"
PRIMARY = "combined"
FEATURES = ("noise_ratio", "peak_density")
ARMS = {"constant": (), "noise": (0,), "crowding": (1,), PRIMARY: (0, 1)}
SCOPE = (
    "Expected fraction of shared nearby positions producing a new field-filter peak "
    "after adding a simulated source at seven times the nominal target noise. "
    "Each exposure uses its own flux scale. No evidence of a real source follows."
)


def inputs(observed, measurement):
    """Two diagnostics from the pinned real-image search and forced fit."""
    det = observed.get("detection") or {}
    meta = observed.get("meta") or {}
    fit = measurement.get("forced") or {}
    bg = det.get("background") or {}
    psf = det.get("psf") or {}
    pixels = det.get("searchable_pixels")
    peaks = det.get("n_peaks")
    nominal = det.get("nominal_false_positives")
    sigma = fit.get("amplitude_sigma")
    rms = bg.get("rms")
    if (
        not observed.get("product_checksum")
        or measurement.get("product_checksum") != observed.get("product_checksum")
        or not observed.get("obs_id")
        or observed["obs_id"] != measurement.get("obs_id")
        or meta.get("release") != measurement.get("release")
        or meta.get("pipeline_version") != measurement.get("pipeline_version")
        or meta.get("release") not in ("spherex_dr1", "spherex_qr3")
        or meta.get("pipeline_version") != "7.0.5"
        or psf.get("kind") != "EPSF_EMBEDDED"
        or psf.get("approximation") is not False
        or det.get("method_id") != METHOD_ID
        or det.get("method_version") != "1.0.2"
        or det.get("threshold_sigma") != 5.0
        or det.get("status") != "COMPLETED"
        or bg.get("method") != "global sigma-clipped median"
    ):
        return None, "DIFFERENT_METHOD"
    if (
        fit.get("status") != "MEASURED"
        or measurement.get("saturation_risk") is not False
        or not all(finite(n) and n > 0 for n in (pixels, nominal, sigma, rms))
        or type(pixels) is not int
        or type(peaks) is not int
        or peaks < 0
        or peaks > pixels
    ):
        return None, "INSUFFICIENT_INPUTS"
    # The archived scan stores N_eff * GaussianTail(threshold), where
    # N_eff=searchable pixels * sum(kernel^2). Undo that normalisation
    # to recover the PSF noise-equivalent area, independent of detections.
    footprints = float(nominal / ndtr(-5))
    area = pixels / footprints
    if not 1 <= area <= pixels:
        return None, "INVALID_FOOTPRINT"
    ratio = (sigma / rms) / math.sqrt(area)
    density = peaks / footprints
    if not finite(ratio) or not finite(density) or ratio <= 0:
        return None, "INVALID_FOOTPRINT"
    return {
        "noise_ratio": ratio,
        "peak_density": density,
        "area_px": area,
        "n_peaks": peaks,
        "rms": rms,
        "amplitude_sigma": sigma,
    }, None


def design(row):
    return [math.log(row["noise_ratio"]), math.log1p(100 * row["peak_density"])]


def training_count(response):
    """Require measured counts from the common, initially unoccupied paths."""
    if (
        response.get("method") != METHOD
        or response.get("data_origin") != "REAL"
        or response.get("status") != "COMPLETED"
        or response.get("levels") != list(LEVELS)
        or response.get("threshold") != 5
        or "spread" not in response.get("summary", {})
    ):
        return None
    total = response["common"]
    hits = response["summary"]["field"]["common_recovered"][INDEX]
    if type(total) is not int or type(hits) is not int or not 0 <= hits <= total <= 24 or total < MIN_SITES:
        return None
    return hits, total


def train(rows, arm=PRIMARY):
    """Ridge logistic fractional response with an unpenalised intercept."""
    indices = ARMS[arm]
    counts = Counter(r["field"] for r in rows)
    if any(not f.startswith("COORD-") for f in counts):
        raise ValueError("Training requires coordinate-selected fields")
    if any(
        type(r["hits"]) is not int
        or type(r["tested"]) is not int
        or not MIN_SITES <= r["tested"] <= 24
        or not 0 <= r["hits"] <= r["tested"]
        for r in rows
    ):
        raise ValueError("Invalid recovery counts")
    n = len(counts)
    if n < MIN_FIELDS:
        raise ValueError("Too few independent training fields")
    x = np.array([design(r) for r in rows], dtype=np.float64)[:, list(indices)]
    y = np.array([r["hits"] / r["tested"] for r in rows])
    w = np.array([1 / (n * counts[r["field"]]) for r in rows])
    if not np.isfinite(y).all() or np.any((y < 0) | (y > 1)) or not 0 < w @ y < 1:
        raise ValueError("Insufficient variation or invalid counts")
    centre = w @ x
    scale = np.sqrt(w @ ((x - centre) ** 2))
    if not np.isfinite(scale).all() or np.any(scale < 1e-6):
        raise ValueError("Insufficient variation in image diagnostics")
    matrix = np.column_stack([np.ones(len(rows)), np.clip((x - centre) / scale, -3, 3)])

    def objective(beta):
        u = matrix @ beta
        loss = w @ (np.logaddexp(0, u) - u * y) + PENALTY * 0.5 * (beta[1:] @ beta[1:])
        gradient = matrix.T @ (w * (expit(u) - y)) + PENALTY * np.r_[0, beta[1:]]
        return loss, gradient

    solution = minimize(
        objective,
        np.zeros(matrix.shape[1]),
        jac=True,
        method="L-BFGS-B",
        options={"gtol": 1e-9, "ftol": 1e-14},
    )
    if not np.isfinite(solution.x).all() or np.max(np.abs(solution.jac)) > 1e-6:
        raise ArithmeticError("Recovery model fit did not converge")
    return {
        "arm": arm,
        "fields": n,
        "images": len(rows),
        "centre": centre.tolist(),
        "scale": scale.tolist(),
        "low": x.min(axis=0).tolist(),
        "high": x.max(axis=0).tolist(),
        "beta": solution.x.tolist(),
    }


def predict(fit, row):
    x = np.array(design(row))[list(ARMS[fit["arm"]])]
    z = (x - fit["centre"]) / fit["scale"]
    terms = np.clip(z, -3, 3) * fit["beta"][1:]
    pred = float(expit(fit["beta"][0] + terms.sum()))
    outside = bool(np.any((x < fit["low"]) | (x > fit["high"])))
    return {
        "estimate": pred,
        "outside": outside,
        "terms": terms.tolist(),
        "clipped": bool(np.any(abs(z) > 3)),
    }
