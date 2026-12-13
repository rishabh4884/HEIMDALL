"""Local, checksum-bound image comparisons for the scientific workbench.

The original display pair schema is extended with float samples, a reason
mask, and a second, optional PSF check. Neither difference is a detection.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
from datetime import UTC, datetime
from pathlib import Path

import numpy as np

from .contracts.provenance import DataOrigin, Provenance
from .engine import image_pair as align
from .engine.config import EngineConfig
from .engine.pair_frames import frame_plan, residual_check
from .ingest.spherex import read_spherex_mef, release_from_path
from .web_preview import _candidate_paths

PAIR_SCHEMA = "heimdall.product_pair/1.0"
MAX_NPIX = 128
CLIP_SIGMA = 5.0
NO_CLAIM = "not a photometric measurement or a detection. Use the investigation's gated analyses."
MASK = {
    1: "A excluded or outside",
    2: "B excluded or outside",
    4: "wavelength unavailable",
    8: "local wavelengths differ",
    16: "incomplete PSF support",
}


def _release(path, sha):
    sidecar = Path(path).with_suffix(".json")
    try:
        if sidecar.stat().st_size <= 64 * 1024:
            record = json.loads(sidecar.read_text(encoding="utf-8"))
            if isinstance(record, dict) and record.get("sha256") == sha:
                meta = record.get("meta")
                if isinstance(meta, dict):
                    return release_from_path(str(meta.get("uri", "")))
    except (OSError, ValueError):
        pass
    return release_from_path(str(path))


def _load(service, cache: Path, sha: str):
    for path in _candidate_paths(service, cache, sha):
        try:
            with Path(path).open("rb") as stream:
                if hashlib.file_digest(stream, "sha256").hexdigest() != sha:
                    continue
        except OSError:
            continue
        # The ingest origin guard rejects synthetic content under CACHED.
        # Only retry that case, preserving the synthetic label throughout.
        for origin in (DataOrigin.CACHED, DataOrigin.SYNTHETIC_TEST_FIXTURE):
            prov = Provenance(origin=origin, retrieved_at=datetime.now(UTC), software_version="preview")
            ing = read_spherex_mef(
                path, source_id="local-cache", provenance=prov, release=_release(path, sha)
            )
            if ing.image is not None:
                return ing.image
            if not any(i.check == "data_origin" and i.state == "FAILED" for i in ing.qc.items):
                break
    return None


def _encode(values, dtype="u1"):
    return base64.b64encode(np.ascontiguousarray(values, dtype=dtype).tobytes()).decode("ascii")


def _u8(values: np.ndarray, lo: float, hi: float) -> str:
    out = np.zeros(values.shape, dtype=np.uint8)
    ok = np.isfinite(values)
    out[ok] = np.rint(1 + 254 * np.clip((values[ok] - lo) / (hi - lo), 0, 1)).astype(np.uint8)
    return _encode(out)


def _stretch(*arrays) -> tuple[float, float]:
    vals = np.concatenate([a[np.isfinite(a)] for a in arrays])
    if vals.size == 0:
        return 0.0, 1.0
    lo, hi = np.percentile(vals, [2, 99.5])
    return float(lo), float(hi if hi > lo else lo + 1.0)


def _series_record(doc, a, b):
    for s in ((doc or {}).get("analyses") or {}).get("variability", {}).get("series") or []:
        ids = {p.get("obs_id") for p in s.get("points") or []}
        if a in ids and b in ids:
            return {"series_id": s.get("series_id"), **(s.get("comparability") or {})}
    return None


def _positive(value):
    return float(value) if value is not None and math.isfinite(value) and value > 0 else None


def _record(img, sha, doc, reasons):
    release = img.meta.release
    measurement = None
    if doc is not None:
        products = [p for p in doc.get("products") or [] if p.get("obs_id") == img.obs_id]
        measurements = [m for m in doc.get("measurements") or [] if m.get("obs_id") == img.obs_id]
        if (
            len(products) != 1
            or products[0].get("sha256") != sha
            or len(measurements) > 1
            or any(m.get("product_checksum") and m["product_checksum"] != sha for m in measurements)
        ):
            reasons.append(f"{img.obs_id} does not match the saved investigation's exact product")
        else:
            saved = products[0].get("release")
            if release in ("UNKNOWN", None):
                release = saved
            elif saved and saved != release:
                reasons.append(f"{img.obs_id} has conflicting release records")
            if measurements and measurements[0].get("product_checksum") == sha:
                measurement = measurements[0]
    return release, measurement


def _image(img, sha, sample, common, ra, dec, release, reasons):
    meta = img.meta
    contains = img.contains(ra, dec)
    cx, cy = img.world_to_pixel(ra, dec)
    lam, bw, src = img.wavelength_at(float(cx), float(cy)) if contains else (None, None, None)
    if img.qc.excluded or not all(img.qc.suitability.get(k) for k in ("astrometry", "spectral", "temporal")):
        reasons.append(f"{img.obs_id} failed image, coordinate, wavelength or time checks")
    own = _stretch(sample.brightness)
    return {
        "sha256": sha,
        "obs_id": img.obs_id,
        "detector": meta.detector,
        "release": release,
        "pipeline_version": meta.pipeline_version,
        "mjd": meta.mjd_avg,
        "psf_fwhm_arcsec": meta.psf_fwhm_arcsec,
        "psf_model": img.psf.kind if img.psf else None,
        "native_pixel_arcsec": round(meta.pixel_scale_arcsec, 5),
        "bunit": "MJy/sr",
        "synthetic": bool(meta.synthetic),
        "contains_centre": contains,
        "wavelength_um": _positive(lam),
        "bandwidth_um": _positive(bw),
        "wavelength_source": src,
        "coverage_fraction": round(float(sample.mapping.covered.mean()), 4),
        "usable_fraction": round(float(sample.usable.mean()), 4),
        "display": {
            "own": _u8(sample.brightness, *own),
            "own_stretch": list(own),
            "common": _u8(sample.brightness, *common),
            "engine_mask": _encode(~sample.usable),
            "engine_mask_fraction": round(float((~sample.usable).mean()), 4),
        },
        "brightness_f32le": _encode(sample.brightness, "<f4"),
        "sigma_f32le": _encode(np.sqrt(sample.variance), "<f4"),
        "wavelength_um_f32le": _encode(sample.wavelength, "<f4"),
        "bandwidth_um_f32le": _encode(sample.bandwidth, "<f4"),
    }


def _check(a, b, tolerance, reasons):
    if not (a["contains_centre"] and b["contains_centre"]):
        reasons.append("the requested position is outside at least one image")
    if (
        a["obs_id"] == b["obs_id"]
        or a["mjd"] == b["mjd"]
        or not all(m["mjd"] is not None and math.isfinite(m["mjd"]) for m in (a, b))
    ):
        reasons.append("the two files do not establish distinct exposure times")
    if a["synthetic"] != b["synthetic"]:
        reasons.append("a synthetic fixture and an archive observation cannot be subtracted")
    if a["release"] != b["release"] or a["pipeline_version"] != b["pipeline_version"]:
        reasons.append(
            f"processing differs ({a['release']} {a['pipeline_version']} vs {b['release']} {b['pipeline_version']})"
        )
    elif not a["synthetic"] and (a["release"] in ("UNKNOWN", None, "") or not a["pipeline_version"]):
        reasons.append("the release and processing version could not be verified")
    if a["detector"] != b["detector"]:
        reasons.append(
            f"different detectors ({a['detector']} vs {b['detector']}) sample different wavelengths"
        )
    elif not a["detector"] or any(
        m[k] is None for m in [a, b] for k in ("wavelength_um", "bandwidth_um", "wavelength_source")
    ):
        reasons.append("the detector, wavelength and bandwidth must be established at both centres")
    elif a["wavelength_source"] != b["wavelength_source"]:
        reasons.append("the two wavelength calibrations differ")
    else:
        allowed = tolerance * min(a["bandwidth_um"], b["bandwidth_um"])
        delta = abs(a["wavelength_um"] - b["wavelength_um"])
        if delta > allowed:
            reasons.append(
                f"wavelength difference {delta:.5f} µm exceeds {tolerance} × bandwidth ({allowed:.5f} µm)"
            )


def _difference(diff, variance, codes, backgrounds, limitations, scale, kernels=None):
    crossed = kernels is not None
    sigma = np.sqrt(variance)
    ok = (codes == 0) & np.isfinite(diff) & np.isfinite(sigma) & (sigma > 0)
    if not ok.any():
        return None
    z = diff[ok] / sigma[ok]
    enc = np.zeros(diff.shape, dtype=np.uint8)
    enc[ok] = np.rint(128 + 127 * np.clip(z / CLIP_SIGMA, -1, 1)).astype(np.uint8)
    steps = [
        "verify both file checksums, observation metadata and WCS",
        "reject invalid and flagged detector samples with nonzero weight",
        "align brightness by bilinear interpolation and check the local passbands",
        "subtract each image's 3σ-clipped median on the same usable sky",
    ]
    if crossed:
        steps.append("convolve A with the projected central response of B and B with that of A")
    steps.append("combine weights for each native pixel before squaring and summing its variance")
    return {
        "order": "B minus A",
        "units": "σ (formal pixel uncertainty)",
        "clip_sigma": CLIP_SIGMA,
        "psf_matched": crossed,
        "interpretation": "DISPLAY_ONLY_NOT_EVIDENCE",
        "disclosure": (
            "Local cross-convolution broadens both images. PSF and pixel phase can change across the field. "
            if crossed
            else "Visual subtraction without PSF matching. "
        )
        + "Residuals can follow pointing, background and filter differences. This is not evidence of astrophysical change.",
        "pixels": _encode(enc),
        "encoding": "0 = masked/no data, 128 = 0 sigma, 1 and 255 = -/+ clip",
        "mask_u8": _encode(codes),
        "masked_fraction": round(float(1 - ok.mean()), 4),
        "delta_f32le": _encode(np.where(ok, diff, np.nan), "<f4"),
        "sigma_f32le": _encode(np.where(ok, sigma, np.nan), "<f4"),
        "backgrounds_mjy_sr": backgrounds,
        "field_check": residual_check(diff, sigma, ok, *scale),
        "kernels": kernels,
        "preparation": steps,
        "limitations": limitations + [NO_CLAIM],
    }


def _cross_check(imgs, samples, ra, dec, scale, codes, backgrounds, limitations, frames):
    try:
        kernels = [
            align.local_kernel(i, ra, dec, scale[0], f["sample_offset_arcsec"])
            for i, f in zip(imgs, frames, strict=True)
        ]
    except ValueError as exc:
        return None, str(exc)
    aa, va, sa = align.convolve(samples[0], kernels[1], codes == 0, backgrounds[0])
    bb, vb, sb = align.convolve(samples[1], kernels[0], codes == 0, backgrounds[1])
    missing = ((sa < align.MIN_SUPPORT) | (sb < align.MIN_SUPPORT)) & (codes == 0)
    mask = codes.copy()
    mask[missing] |= align.INCOMPLETE_KERNEL
    result = _difference(
        bb - aa,
        va + vb,
        mask,
        backgrounds,
        [
            "one local effective PSF per image, fixed across the comparison",
            "PSF weights normalized on available support",
            *limitations,
        ],
        scale,
        {"A": kernels[0].description, "B": kernels[1].description, "minimum_support": align.MIN_SUPPORT},
    )
    return (
        result,
        None if result else "No common area supports both PSF kernels. Try a wider field or another epoch.",
    )


def aligned_pair(
    service,
    cache: Path,
    sha_a: str,
    sha_b: str,
    ra: float,
    dec: float,
    size_arcsec: float = 240.0,
    npix: int = 96,
    investigation: dict | None = None,
    frame: str = "sky",
) -> dict | None:
    npix = int(max(16, min(MAX_NPIX, npix)))
    imgs = [_load(service, cache, s) for s in (sha_a, sha_b)]
    if any(i is None for i in imgs):
        return None
    reasons = []
    records = [
        _record(img, sha, investigation, reasons) for img, sha in zip(imgs, (sha_a, sha_b), strict=True)
    ]
    plan = frame_plan(
        [(m, img.meta.pixel_scale_arcsec) for (_, m), img in zip(records, imgs, strict=True)], ra, dec, frame
    )
    frames = plan["frames"]
    samples = [
        align.resample(img, *align.tangent_grid(ra, dec, size_arcsec, npix, f["sample_offset_arcsec"]))
        for img, f in zip(imgs, frames, strict=True)
    ]
    tol = EngineConfig().temporal.wavelength_tolerance_fraction
    codes = align.difference_mask(*samples, tol)
    common = _stretch(*(s.brightness for s in samples))
    a, b = [
        _image(img, sha, s, common, *f["sample_centre_deg"], release, reasons)
        for img, sha, s, f, (release, _) in zip(imgs, (sha_a, sha_b), samples, frames, records, strict=True)
    ]
    _check(a, b, tol, reasons)
    limitations = [
        "neighbouring samples share native pixels",
        "local translation from Gaia controls" if "registered" in plan["mode"] else "WCS alignment only",
        "predicted target frame moves the surrounding sky"
        if "track" in plan["mode"]
        else "fixed sky position",
        "formal errors assume independent native pixels and fixed background, WCS and PSF",
    ]
    series = None if reasons else _series_record(investigation, a["obs_id"], b["obs_id"])
    if series:
        if series.get("status") == "NOT_COMPARABLE":
            rejected = [
                d.get("dimension")
                for d in series.get("dimensions", [])
                if d.get("status") == "NOT_COMPARABLE"
            ]
            if rejected == ["sampling"]:
                limitations.append(
                    "time sampling is insufficient for a change test. The two images can only be inspected."
                )
            else:
                reasons.append("the saved time series rejected this comparison")
        limitations += [f"series {series.get('series_id')}: {x}" for x in series.get("limitations") or []]
    shared = codes == 0
    if not reasons and not shared.any():
        reasons.append("no unmasked positions share a comparable passband")
    step = size_arcsec / npix
    scale = (step, max(i.meta.pixel_scale_arcsec for i in imgs))
    raw_limits = ["no PSF matching", *limitations]
    out = {
        "schema": PAIR_SCHEMA,
        "alignment": plan,
        "grid": {
            "ra_deg": ra,
            "dec_deg": dec,
            "size_arcsec": size_arcsec,
            "npix": npix,
            "pixel_arcsec": step,
            "projection": "TAN",
            "orientation": "north up, east left",
            "pixel_format": "grayscale_8_base64, 0 = no data",
            "sample_format": "base64 float32 little-endian row major, NaN = unavailable. Brightness, difference and sigma in MJy/sr.",
            "mask_format": "uint8 base64, 1 = outside, invalid or excluded from photometry",
            "difference_mask_bits": MASK,
        },
        "images": [a, b],
        "common_stretch": list(common),
        "comparability": {
            "status": "NOT_COMPARABLE" if reasons else "COMPARABLE_WITH_LIMITATIONS",
            "reasons": reasons,
            "limitations": raw_limits,
            "series": series,
            "tolerance_fraction": tol,
            "n_valid": 0 if reasons else int(shared.sum()),
            "n_outside_band": int(((codes & align.OTHER_BAND) != 0).sum()),
            "basis": "distinct exposures, same processing and detector, wavelength agreement at centre and at each compared position",
        },
        "difference": None,
        "psf_difference": None,
        "psf_unavailable": None,
        "display_note": "8-bit display stretches affect appearance only. Pixel readouts use the unstretched aligned values.",
    }
    if not reasons:
        backgrounds = [align.clipped_median(s.brightness[shared]) for s in samples]
        first, second = samples
        diff = (second.brightness - backgrounds[1]) - (first.brightness - backgrounds[0])
        out["difference"] = _difference(
            diff, first.variance + second.variance, codes, backgrounds, raw_limits, scale
        )
        out["psf_difference"], out["psf_unavailable"] = _cross_check(
            imgs, samples, ra, dec, scale, codes, backgrounds, limitations, frames
        )
    return out
