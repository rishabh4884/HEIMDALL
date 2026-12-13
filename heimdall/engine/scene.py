"""Local image checks using the same pixels as the primary forced measurement.

At the recorded detector coordinates fit a PSF for each catalogue position and
a tilted sky plane. A separate perturbation can move one bright neighbour.
Amplitudes can be negative. The model
is a perturbation test and cannot replace the primary extraction by itself.
"""

from __future__ import annotations

import math

import numpy as np
from scipy.optimize import least_squares

from .detection import MJY_TO_UJY, _amp_sigma, _cut, fit_psf
from .sky_controls import sky_controls

METHOD = "local_scene/3"
MAX_NEIGHBOURS = 8
MAX_CONDITION = 1e5
MAX_CORRELATION = 0.95
MIN_DOF = 12


class UnresolvedScene(ValueError):
    """The pixels cannot support the requested scene."""


def solve_scene(data, weights, profiles, *, check_shape=True):
    """Whiten then scale the columns before the SVD. Return signed linear estimates.

    Pixel coordinates are relative to the stamp centre. Formal covariance treats
    the supplied variances as known and independent. No reduced-chi-square
    rescaling or positivity constraint enters the solution.
    """
    data, weights = np.asarray(data, dtype=float), np.asarray(weights, dtype=float)
    if data.ndim != 2 or data.shape != weights.shape or not profiles:
        raise UnresolvedScene("The image needs a variance and at least one point-source template.")
    yy, xx = np.indices(data.shape, dtype=float)
    xx -= (data.shape[1] - 1) / 2
    yy -= (data.shape[0] - 1) / 2
    use = (weights > 0) & np.isfinite(weights) & np.isfinite(data)
    root_w = np.sqrt(weights[use])
    dof = len(root_w) - len(profiles) - 3
    if dof < MIN_DOF:
        raise UnresolvedScene("Too few unmasked pixels for the sources and a local sky plane.")
    design = np.column_stack([p[use] for p in [*profiles, np.ones_like(xx), xx, yy]])
    weighted = design * root_w[:, None]
    scales = np.linalg.norm(weighted, axis=0)
    if np.any(~np.isfinite(scales)) or np.any(scales <= 0):
        raise UnresolvedScene("A source or sky component has no usable pixels.")
    u, s, vt = np.linalg.svd(weighted / scales, full_matrices=False)
    if s[-1] <= s[0] / MAX_CONDITION:
        raise UnresolvedScene("The source and background templates cannot be separated at these positions.")
    inverse = (vt.T / s) @ u.T / scales[:, None]
    beta = inverse @ (root_w * data[use])
    cov = inverse @ inverse.T
    errors = np.sqrt(np.diag(cov))
    if not (np.all(np.isfinite(beta)) and np.all(np.isfinite(errors)) and np.all(errors > 0)):
        raise UnresolvedScene("The flux or covariance is outside numerical range.")
    # Removing one whitened observation at a time via its leverage.
    fitted = design @ beta
    normal_resid = (data[use] - fitted) * root_w
    leverage = np.sum(u * u, axis=1)
    if np.max(leverage) > 1 - 1e-8:
        raise UnresolvedScene("A component depends on a single pixel.")
    influence = inverse[0] * normal_resid / (1 - leverage)
    worst = int(np.argmax(np.abs(influence)))
    where = np.flatnonzero(use)[worst]
    fraction = float(np.max(np.abs(influence)) / errors[0])
    # Sherman–Morrison downdate of the *joint* covariance, including sky and
    # neighbours. A sample with a tiny residual can still carry most of the
    # information. The weakest S/N need not coincide with the largest shift.
    without_flux = beta[0] - influence
    without_sigma = np.sqrt(cov[0, 0] + inverse[0] ** 2 / (1 - leverage))
    if not (np.isfinite(without_sigma).all() and np.isfinite(without_flux).all()):
        raise UnresolvedScene("A pixel omission exceeds the numerical range.")
    discrepancy = float(normal_resid[worst] / math.sqrt(1 - leverage[worst]))
    correlation = cov[0, : len(profiles)] / (errors[0] * errors[: len(profiles)])
    chi2 = float(normal_resid @ normal_resid)
    # Project the change in the PSF orthogonally to *all* fitted columns. This
    # is equivalent to a joint fit with a free flux-conserving shape term.
    shape = None
    if check_shape:
        q = (_blur(profiles[0]) - profiles[0])[use] * root_w
        perpendicular = q - u @ (u.T @ q)
        norm = float(np.linalg.norm(perpendicular))
        if norm > 1.0e-6 * scales[0]:
            pull = float(perpendicular @ normal_resid) / norm
            response = float(inverse[0] @ q) / norm
            shape = {
                "pull": pull,
                "flux": float(beta[0]) - response * pull,
                "sigma": math.hypot(errors[0], response),
            }
    return {
        "values": beta,
        "shape": shape,
        "sigma": errors,
        "target_correlations": correlation,
        "dof": dof,
        "chi2_red": chi2 / dof,
        "condition": float(s[0] / s[-1]),
        "worst_pixel": int(where),
        "max_change_sigma": fraction,
        "omitted_flux": float(without_flux[worst]),
        "omitted_sigma": float(without_sigma[worst]),
        "without_flux": without_flux,
        "without_sigma": without_sigma,
        "discrepancy": discrepancy,
        "valid": use,
        "fitted": fitted,
        "residual": normal_resid,
    }


def _blur(profile):
    """Spread 5% to each axial neighbour. No wrap across stamp edges."""
    q = np.pad(profile, 1)
    return 0.8 * profile + 0.05 * (q[2:, 1:-1] + q[:-2, 1:-1] + q[1:-1, 2:] + q[1:-1, :-2])


def stress_test(data, weights, profiles, render, reference, factor=1.0):
    """Refit after bounded perturbations. Never select the most favourable result."""
    checks = []

    def trial(label, variants, dx=0.0, dy=0.0):
        record = {"test": label, "dx": dx, "dy": dy}
        try:
            result = solve_scene(data, weights, variants, check_shape=False)
        except (UnresolvedScene, np.linalg.LinAlgError, ArithmeticError):
            checks.append({**record, "unresolved": True})
            return
        value, error = result["values"][0], result["sigma"][0]
        delta = abs(value - reference["values"][0]) / max(error, reference["sigma"][0])
        checks.append(
            {
                **record,
                "flux": float(value * factor),
                "sigma": float(error * factor),
                "change": float(delta),
                "chi2_red": result["chi2_red"],
            }
        )

    trial("BROADER_PSF", [_blur(p) for p in profiles])
    for dx, dy in ((0.25, 0.0), (-0.25, 0.0), (0.0, 0.25), (0.0, -0.25)):
        shifted = [render(k, dx, dy) for k in range(len(profiles))]
        trial("POINTING", shifted, dx, dy)
        if len(profiles) > 1:
            trial("NEIGHBOUR_POSITION", [profiles[0], *shifted[1:]], dx, dy)
    return checks


def move_neighbour(data, weights, profiles, render, original, factor=1.0):
    """Profile over the position of one bright neighbour, keeping the target fixed.

    Fit signed amplitudes and the plane at each trial position (variable
    projection). At the solution include positional derivatives in the
    covariance. A boundary fit cannot identify the neighbour reliably.
    """
    if len(profiles) < 2:
        return None
    snr = original["values"][1 : len(profiles)] / original["sigma"][1 : len(profiles)]
    i = int(np.argmax(snr)) + 1
    if snr[i - 1] < 10.0:
        return {"status": "FAINT", "reason": "No neighbour reached S/N 10 in the fixed-position fit."}

    def shifted(offset):
        trial = list(profiles)
        trial[i] = render(i, *offset)
        return trial

    def residual(offset):
        return solve_scene(data, weights, shifted(offset), check_shape=False)["residual"]

    try:
        solution = least_squares(
            residual, [0.0, 0.0], bounds=(-0.75, 0.75), max_nfev=32, jac="3-point", xtol=1.0e-6, ftol=1.0e-8
        )
        x, y = map(float, solution.x)
        if not solution.success or math.hypot(x, y) >= 0.749:
            raise UnresolvedScene("The offset did not converge inside the 0.75-pixel search radius.")
        moved = shifted(solution.x)
        fitted = solve_scene(data, weights, moved, check_shape=False)
        h = 0.01
        dx = (render(i, x + h, y) - render(i, x - h, y)) / (2 * h)
        dy = (render(i, x, y + h) - render(i, x, y - h)) / (2 * h)
        joint = solve_scene(data, weights, [*moved, dx, dy])
        amp = fitted["values"][i]
        if (
            amp < 10 * joint["sigma"][i]
            or np.max(np.abs(joint["target_correlations"][1:])) >= MAX_CORRELATION
        ):
            raise UnresolvedScene("The shifted neighbour is weak or inseparable from the target.")
        error = joint["sigma"][0]
        value = fitted["values"][0]
        return {
            "status": "FITTED",
            "index": i - 1,
            "dx": x,
            "dy": y,
            "sigma_x": float(joint["sigma"][len(profiles)] / amp),
            "sigma_y": float(joint["sigma"][len(profiles) + 1] / amp),
            "chi2_red": fitted["chi2_red"] * fitted["dof"] / joint["dof"],
            "dof": joint["dof"],
            "flux": float(value * factor),
            "sigma": float(error * factor),
            "change": float(abs(value - original["values"][0]) / max(error, original["sigma"][0])),
        }
    except (UnresolvedScene, np.linalg.LinAlgError, ValueError, ArithmeticError):
        return {
            "status": "UNRESOLVED",
            "index": i - 1,
            "reason": "The neighbour was unstable, degenerate or outside the 0.75-pixel search radius.",
        }


def _stamp(values, valid):
    # Rounded only for the inspector. Masked pixels never masquerade as zeros.
    result = np.full(valid.shape, None, dtype=object)
    result[valid] = np.round(values, 6)
    return result.ravel().tolist()


def pixel_omissions(result, factor):
    """Store full-precision deletions in native row order for subsequent band tests."""
    valid = result["valid"]
    indices = np.flatnonzero(valid)
    flux = result["without_flux"] * factor
    sigma = result["without_sigma"] * factor
    snr = flux / sigma
    loss = 1 - (result["sigma"][0] * factor / sigma) ** 2
    if not all(np.isfinite(x).all() for x in (flux, sigma, loss, snr)):
        raise UnresolvedScene("A pixel omission cannot be converted to a finite flux and error.")

    def plane(values):
        out = np.full(valid.size, None, dtype=object)
        out[indices] = values
        return out.tolist()

    return {
        "method": "joint_pixel_omissions/1",
        "n": int(indices.size),
        "min_snr": float(snr.min()),
        "min_snr_index": int(indices[np.argmin(snr)]),
        "max_snr": float(snr.max()),
        "max_snr_index": int(indices[np.argmax(snr)]),
        "max_information_loss": float(np.clip(loss.max(), 0, 1)),
        "max_loss_index": int(indices[np.argmax(loss)]),
        "flux_ujy": plane(flux),
        "sigma_ujy": plane(sigma),
    }


def control_grid(analysis, forced, config, saturation_flags):
    """Fixed off-centre fits, without choosing positions based on their measured flux.

    Non-overlapping stamps with the same subpixel phase as the target probe the
    effective scatter and background. The grid can include real sources.
    """
    img = analysis.image
    params = config.detection
    n = params.psf_stamp_px
    xmin, xmax, ymin, ymax = img.window
    positions = []
    half = n // 2
    for iy in range(-2, 3):
        for ix in range(-2, 3):
            if ix == 0 and iy == 0:
                continue
            x, y = forced.x + n * ix, forced.y + n * iy
            entry = {"ix": ix, "iy": iy}
            positions.append(entry)
            if not (
                xmin + half <= math.floor(x + 0.5) < xmax - half
                and ymin + half <= math.floor(y + 0.5) < ymax - half
            ):
                entry["excluded"] = "EDGE"
                continue
            wave, width, _ = img.wavelength_at(x, y)
            if not all(
                v and math.isfinite(v) and v > 0
                for v in (wave, width, forced.wavelength_um, forced.bandwidth_um)
            ) or (
                abs(wave - forced.wavelength_um)
                > config.temporal.wavelength_tolerance_fraction * min(width, forced.bandwidth_um)
            ):
                entry["excluded"] = "PASSBAND"
                continue
            fit = fit_psf(analysis, x, y, params, fixed=True)
            if fit.status == "FAILED" or fit.masked_fraction > params.max_masked_fraction:
                entry["excluded"] = "MASKED"
                continue
            names = img.vocabulary.names_in(fit.footprint_flags)
            if set(saturation_flags).intersection(names):
                entry["excluded"] = "FLAGS"
                continue
            sigma = _amp_sigma(analysis, fit)
            if not (math.isfinite(sigma) and sigma > 0 and math.isfinite(fit.amp / sigma)):
                entry["excluded"] = "NO_ERROR"
                continue
            entry.update(snr=fit.amp / sigma, wavelength_um=wave)
    sample = [row["snr"] for row in positions if "snr" in row]
    summary = {"positions": positions, "n": len(sample), "step_px": n}
    if len(sample) >= 12:
        centre = float(np.median(sample))
        scatter = float(1.4826 * np.median(np.abs(np.asarray(sample) - centre)))
        summary.update(
            median_snr=centre,
            scatter_snr=scatter,
            n_above=sum(x >= forced.snr for x in sample),
            n_below=sum(x <= forced.snr for x in sample),
        )
    return summary


def scene_check(analysis, forced, neighbours, config, *, saturated=False, saturation_flags=()):
    """Test a fixed list of Gaia positions at the exposure epoch using the original PSF/variance."""
    meta = {"method": METHOD, "n_neighbours": len(neighbours)}
    if saturated or forced.status != "MEASURED":
        return {
            **meta,
            "status": "EXCLUDED",
            "reason": "Saturation or an unusable target fit prevents a local comparison.",
        }
    if len(neighbours) > MAX_NEIGHBOURS:
        return {
            **meta,
            "status": "CROWDED",
            "reason": "More than eight neighbours fall in this stamp. A larger joint fit is needed.",
        }
    img = analysis.image
    n = config.detection.psf_stamp_px
    x0, y0 = forced.x, forced.y
    left = math.floor(x0 + 0.5) - n // 2
    bottom = math.floor(y0 + 0.5) - n // 2
    data, weights, flags = _cut(analysis, left, bottom, n)
    positions = [(x0, y0)]
    sources = []
    try:
        for star in neighbours:
            x, y = map(float, img.world_to_pixel(star["ra_deg"], star["dec_deg"]))
            if not math.isfinite(x + y):
                raise UnresolvedScene("A neighbour cannot be projected into this exposure.")
            positions.append((x, y))
            sources.append(
                {
                    "gaia_source_id": star["gaia_source_id"],
                    "x": x,
                    "y": y,
                    "separation_arcsec": star["separation_arcsec"],
                }
            )
        profiles = [img.psf.render(x, y, left, bottom, n, n) for x, y in positions]
        with np.errstate(divide="raise", invalid="raise", over="raise"):
            result = solve_scene(data, weights, profiles)
            target_only = solve_scene(data, weights, profiles[:1]) if neighbours else result
            omega, _ = img.pixel_solid_angle_sr(x0, y0)
            factor = float(omega * MJY_TO_UJY)
            flux = float(result["values"][0] * factor)
            sigma = float(result["sigma"][0] * factor)
            if not (math.isfinite(flux) and math.isfinite(sigma) and sigma > 0 and forced.flux_sigma_ujy > 0):
                raise UnresolvedScene("The flux conversion has no finite positive uncertainty.")
            pixel_test = pixel_omissions(result, factor)

            def render(k, dx, dy):
                px, py = positions[k]
                return img.psf.render(px + dx, py + dy, left, bottom, n, n)

            probes = stress_test(data, weights, profiles, render, result, factor)
            shifted = move_neighbour(data, weights, profiles, render, result, factor)
    except UnresolvedScene as exc:
        return {**meta, "status": "UNRESOLVED", "reason": str(exc)}
    except (ArithmeticError, np.linalg.LinAlgError, ValueError):
        return {
            **meta,
            "status": "UNRESOLVED",
            "reason": "The local matrix or pixel projection is numerically unstable.",
        }
    for i, source in enumerate(sources, 1):
        source.update(
            target_correlation=float(result["target_correlations"][i]),
            amplitude_mjy_sr=float(result["values"][i]),
            sigma_mjy_sr=float(result["sigma"][i]),
        )
    valid = result["valid"]
    target_correlation = float(np.max(np.abs(result["target_correlations"][1:]), initial=0.0))
    # Both estimates use the same pixels. This ratio is a sensitivity check, not a significance.
    change = abs(flux - forced.flux_ujy) / max(sigma, forced.flux_sigma_ujy)
    flagged = []
    if shifted and (shifted.get("change", 0) >= 3 or shifted["status"] == "UNRESOLVED"):
        flagged.append("NEIGHBOUR_SENSITIVE")
    shape = result["shape"]
    if shape is not None:
        shape = {
            "pull": shape["pull"],
            "flux_ujy": shape["flux"] * factor,
            "sigma_ujy": shape["sigma"] * factor,
        }
        if abs(shape["pull"]) >= 3.0:
            flagged.append("PSF_RESIDUAL")
    if any(t.get("change", 0) >= 3 or t.get("unresolved") for t in probes):
        flagged.append("TEMPLATE_SENSITIVE")
    if target_correlation >= MAX_CORRELATION:
        flagged.append("UNRESOLVED_NEIGHBOUR")
    if result["chi2_red"] >= 5.0:
        flagged.append("EXCESS_RESIDUALS")
    if change >= 3.0:
        flagged.append("MODEL_SENSITIVE")
    if result["max_change_sigma"] >= 3.0 and abs(result["discrepancy"]) >= 4.0:
        flagged.append("PIXEL_SENSITIVE")
    if min(forced.snr, flux / sigma) <= -5:
        flagged.append("STRONG_NEGATIVE")
    grid = control_grid(analysis, forced, config, saturation_flags)
    if abs(grid.get("median_snr", 0)) >= 2.0:
        flagged.append("FIELD_OFFSET")
    if grid.get("scatter_snr", 0) >= 2.0:
        flagged.append("FIELD_SCATTER")
    return {
        **meta,
        "status": "REVIEW" if flagged else "MEASURED",
        "flags": flagged,
        "off_position": grid,
        "sky_controls": sky_controls(analysis, forced, config, saturation_flags),
        "psf": img.psf.describe(),
        "perturbations": probes,
        "neighbour_fit": shifted,
        "shape_fit": shape,
        "flux_ujy": flux,
        "formal_sigma_ujy": sigma,
        "snr": flux / sigma,
        "change_in_error_units": change,
        "plane_only_flux_ujy": float(target_only["values"][0] * factor),
        "plane_only_sigma_ujy": float(target_only["sigma"][0] * factor),
        "plane_only_chi2_red": target_only["chi2_red"],
        "chi2_red": result["chi2_red"],
        "dof": result["dof"],
        "condition": result["condition"],
        "target_max_correlation": target_correlation,
        "neighbours": sources,
        "sky_plane_mjy_sr": result["values"][-3:].tolist(),
        "pixel_omissions": pixel_test,
        "most_influential_pixel": {
            "index": result["worst_pixel"],
            "max_change_sigma": result["max_change_sigma"],
            "flux_without_ujy": result["omitted_flux"] * factor,
            "sigma_without_ujy": result["omitted_sigma"] * factor,
            "prediction_residual_sigma": result["discrepancy"],
        },
        "stamp": {
            "size": n,
            "left": left,
            "bottom": bottom,
            "x": x0,
            "y": y0,
            "data_mjy_sr": _stamp(data[valid], valid),
            "fitted_mjy_sr": _stamp(result["fitted"], valid),
            "residual_sigma": _stamp(result["residual"], valid),
            "pixel_flags": [int(x) for x in flags.ravel()],
        },
    }
