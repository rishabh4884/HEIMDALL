"""Within-object nightly summaries and a fixed-frequency Gaia transfer test.

In the transfer test every decision about the period precedes use of the
ground-based measurements. The exploratory ZTF peaks never enter this test.
"""

from __future__ import annotations

import math
from collections import Counter, defaultdict
from statistics import median

import numpy as np

from .optical_time import _basis, _powers

YEAR = 365.25
MIN_NIGHTS = 36
MIN_BLOCK = 6
MIN_BLOCKS = 4
DRAWS = 9999
SEED = 132083


def nights(rows):
    groups = defaultdict(list)
    for r in rows:
        if not r["reasons"]:
            groups[math.floor(r["mjd"] - 0.8)].append(r)
    result = []
    for k in sorted(groups):
        group = groups[k]
        mid = median(r["mag"] for r in group)
        mad = 1.4826 * median(abs(r["mag"] - mid) for r in group)
        result.append(
            {
                "night": k,
                "mjd": median(r["mjd"] for r in group),
                "hjd": median(r["hjd"] for r in group),
                "mag": mid,
                "n": len(group),
                "start": min(r["mjd"] for r in group),
                "end": max(r["mjd"] for r in group),
                "sigma": max(0.03, mad, median(r["magerr"] for r in group)),
                "depth": median(r["limitmag"] for r in group),
                "airmass": median(r["airmass"] for r in group),
                "exposures": [r["expid"] for r in group],
                "representative": min(group, key=lambda r: (abs(r["mag"] - mid), r["expid"]))["expid"],
            }
        )
    return result


def periodogram(t, y):
    """Descriptive, equal-night floating-mean fit. No significance estimate."""
    span = t[-1] - t[0] if len(t) > 1 else 0.0
    if len(y) < MIN_NIGHTS or span < 120 or np.ptp(y) < 1.0e-8:
        return None
    freq = np.linspace(3 / span, 1 / 20, math.ceil(12 * (span / 20 - 3)) + 1)
    # Restrict temporary allocations even when the archive returns thousands of nights.
    values = []
    for section in np.array_split(freq, math.ceil(len(freq) / 128)):
        u, v, w = _basis(t, section)
        values.append(np.stack([_powers(y, u, v), w]))
    power, window = np.concatenate(values, axis=1)
    if power.max() <= 1.0e-9:
        return None
    ix = []
    for i in np.argsort(-power, kind="stable"):
        if power[i] < power[max(0, i - 1) : i + 2].max() or any(
            abs(freq[i] - freq[j]) < 1 / span for j in ix
        ):
            continue
        ix.append(int(i))
        if len(ix) == 3:
            break
    return {
        "frequency_per_day": freq.tolist(),
        "power": power.tolist(),
        "window": window.tolist(),
        "peaks": [
            {
                "period_days": float(1 / freq[i]),
                "power": float(power[i]),
                "window": float(window[i]),
                "boundary": i in (0, len(freq) - 1),
            }
            for i in ix
        ],
    }


def _blocks(t, y, days):
    bins = np.floor((t - t[0]) / YEAR).astype(int)
    phase = 2 * np.pi * (t - t[0]) / days
    columns = np.stack([np.cos(phase), np.sin(phase)], axis=1)
    groups = []
    for k in np.unique(bins):
        ix = np.flatnonzero(bins == k)
        if len(ix) < MIN_BLOCK or np.ptp(t[ix]) < max(15, 0.25 * days):
            continue
        # Allow arbitrary zero point and trend for every observing year.
        nuisance = np.stack([np.ones(len(ix)), (t[ix] - t[ix].mean()) / YEAR], axis=1)
        q = np.linalg.qr(nuisance, mode="reduced")[0]
        raw = np.column_stack([columns[ix], y[ix] - y[ix].mean()])
        design = raw - q @ (q.T @ raw)
        x, z = design[:, :2], design[:, 2]
        groups.append((int(k), ix, x, z))
    return groups


def phase_coverage(rows, samples, test):
    """Explain holes in the tested phases, including exclusions and short seasons.

    A night is assigned to its median HJD. An individual exposure keeps its
    own phase and can be just inside a gap even at a retained boundary night.
    Never use a discarded magnitude as a replacement measurement.
    """
    if not test or not test.get("blocks"):
        return None
    t0, p = test["phase_origin_hjd"], test["period_days"]
    used = {i for b in test["blocks"] for i in b["indices"]}

    def phase(row):
        return ((row["hjd"] - t0) / p) % 1

    x = np.sort([phase(samples[i]) for i in used])
    gaps = np.diff(np.r_[x, x[0] + 1])
    largest = int(np.argmax(gaps))
    start, width = float(x[largest]), float(gaps[largest])
    bins = [
        {
            "from_phase": i / 16,
            "to_phase": (i + 1) / 16,
            "exposures": 0,
            "excluded": 0,
            "nights": 0,
            "used": 0,
        }
        for i in range(16)
    ]
    for i, n in enumerate(samples):
        slot = bins[int(phase(n) * 16) % 16]
        slot["nights"] += 1
        slot["used"] += int(i in used)
    ids = []
    nights_in_gap = set()
    counts = Counter()
    excluded = 0
    for r in rows:
        v = phase(r)
        slot = bins[int(v * 16) % 16]
        slot["exposures"] += 1
        slot["excluded"] += int(bool(r["reasons"]))
        delta = (v - start) % 1
        if 1e-10 < delta < width - 1e-10:
            ids.append(r["expid"])
            nights_in_gap.add(math.floor(r["mjd"] - 0.8))
            if r["reasons"]:
                excluded += 1
                counts.update(r["reasons"])
    in_short_years = sum(
        i not in used and 1e-10 < (phase(n) - start) % 1 < width - 1e-10 for i, n in enumerate(samples)
    )
    if not ids:
        reason = "There are no catalogue exposures in this interval. Check another survey or a later release."
    elif in_short_years:
        reason = f"{in_short_years} retained nights fall in years too sparsely sampled for this fit. Inspect the individual nights."
    elif counts["BRIGHT_LIMIT"] > len(ids) / 2:
        reason = f"{counts['BRIGHT_LIMIT']} of {len(ids)} exposures are brighter than the 13 mag cutoff. Compare with photometry that can handle brighter sources."
    elif counts["NEAR_LIMIT"] > len(ids) / 2:
        reason = f"{counts['NEAR_LIMIT']} of {len(ids)} exposures lack clearance above the depth limit. Check a deeper survey."
    elif counts["COMPETING_DETECTIONS"] or counts["POSITION"] > len(ids) / 2:
        reason = "Inspect the sky offsets and competing detections before assigning the gap to the star."
    elif len(ids) == excluded:
        reason = "No measurement inside this gap passed all cuts. Compare the flags and image quality."
    else:
        reason = "Individual exposure times can straddle the nightly median. Check the original timestamps."
    return {
        "bins": bins,
        "from_phase": start,
        "to_phase": (start + width) % 1,
        "width": width,
        "wraps": bool(start + width > 1),
        "gap_days": width * p,
        "exposures": ids,
        "n_archive_nights": len(nights_in_gap),
        "n_excluded": excluded,
        "n_short_year_nights": in_short_years,
        "reasons": dict(counts),
        "next_check": reason,
    }


def _score(gram, cross, total):
    """Leave a whole block out. Gram matrices include equal block weights.

    Optional leading batch dimension lets us rotate the sine-cosine basis in
    each block without refitting individual measurements for every trial.
    """
    train = gram.sum(axis=-3, keepdims=True) - gram
    rhs = cross.sum(axis=-2, keepdims=True) - cross
    det = train[..., 0, 0] * train[..., 1, 1] - train[..., 0, 1] ** 2
    trace = train[..., 0, 0] + train[..., 1, 1]
    ok = (trace > 1e-8) & (det > 1.0e-6 * trace**2)
    adj = np.stack(
        [train[..., 1, 1], -train[..., 0, 1], -train[..., 0, 1], train[..., 0, 0]], axis=-1
    ).reshape(train.shape)
    beta = np.einsum("...ij,...j->...i", adj, rhs) / np.where(ok, det, 1)[..., None]
    gains = 2 * (beta * cross).sum(axis=-1) - np.einsum("...i,...ij,...j->...", beta, gram, beta)
    scores = np.where(ok.all(axis=-1), gains.sum(axis=-1) / total, np.nan)
    return scores, gains, beta


def _trials(gram, cross, total, observed, draws):
    rng = np.random.default_rng(SEED)
    n = 0
    for j in range(0, draws, 512):
        # One common rotation per observing year preserves the measured
        # scatter, trend projection, cadence and correlations in that year.
        angle = rng.uniform(0, 2 * np.pi, (min(512, draws - j), len(cross)))
        c, s = np.cos(angle), np.sin(angle)
        rot = np.stack([c, -s, s, c], axis=-1).reshape(*angle.shape, 2, 2)
        x = rot.swapaxes(-1, -2)
        g = x @ gram @ rot
        b = (x @ cross[..., None])[..., 0]
        sim, _, _ = _score(g, b, total)
        # Singular draws count against the proposal, never in its favour.
        n += int(np.count_nonzero((sim >= observed - 1.0e-12) | ~np.isfinite(sim)))
    return n


def transfer(samples, proposal, series_count, association, *, draws=DRAWS):
    if not proposal:
        return None
    p = proposal["period_days"]
    if not math.isfinite(p) or not 20 <= p <= 2000 or not 1 <= series_count <= 64 or not 1 <= draws <= DRAWS:
        raise ValueError("Invalid fixed-frequency test inputs")
    base = {
        "period_days": p,
        "source_id": proposal["source_id"],
        "gaia_band": proposal["band"],
        "gaia_status": proposal["status"],
        "status": "LIMITED",
        "n_nights": len(samples),
        "family": series_count,
        "n_blocks": 0,
    }
    if len(samples) < MIN_NIGHTS:
        return base | {
            "reason": f"Only {len(samples)} usable nights. At least {MIN_NIGHTS} are needed for a separate period check."
        }
    t = np.array([r["hjd"] for r in samples], float)
    y = np.array([r["mag"] for r in samples], float)
    span = t[-1] - t[0]
    blocks = _blocks(t, y, p)
    base.update(n_blocks=len(blocks), cycles=float(span / p))
    if len(blocks) < MIN_BLOCKS or span < 3 * p:
        return base | {
            "reason": "Need three cycles and four sufficiently sampled years. Inspect the individual nights."
        }
    support = np.concatenate([b[1] for b in blocks])
    if len(support) < MIN_NIGHTS or np.ptp(t[support]) < 3 * p:
        return base | {"reason": "Too few nights or cycles remain in the usable observing years."}
    gram = np.array([x.T @ x / len(x) for _, _, x, z in blocks])
    cross = np.array([x.T @ z / len(x) for _, _, x, z in blocks])
    energy = np.array([z @ z / len(z) for _, _, x, z in blocks])
    total = float(energy.sum())
    if total <= 1.0e-12:
        return base | {"reason": "No resolved variation after removing the yearly trends."}
    observed, gains, beta = _score(gram, cross, total)
    if not np.isfinite(observed):
        return base | {"reason": "The observing cadence cannot separate the two phase components."}
    records = []
    for j, (k, ix, x, z) in enumerate(blocks):
        records.append(
            {
                "interval": k,
                "indices": ix.tolist(),
                "baseline_mse": float(energy[j]),
                "gain_mag2": float(gains[j]),
                "observed_mag": z.tolist(),
                "predicted_mag": (x @ beta[j]).tolist(),
            }
        )
    exceed = _trials(gram, cross, total, float(observed), draws)
    adjusted = min(1.0, series_count * (1 + exceed) / (1 + draws))
    phases = np.sort(np.mod((t[support] - t[0]) / p, 1))
    gap = float(np.diff(np.r_[phases, phases[0] + 1]).max())
    wins = int((gains > 0).sum())
    caution = []
    if proposal["status"] != "REVIEW":
        caution.append("The original Gaia peak has unresolved checks.")
    if association != "POSITION_ONLY":
        caution.append("Resolve the positional ambiguity before relating the surveys.")
    if observed <= 0:
        caution.append("At this period the predictions do not improve on separate yearly trends.")
    if wins < math.ceil(0.75 * len(blocks)):
        caution.append("The improvement does not repeat in enough observing years.")
    if gap > 0.25:
        caution.append("More than a quarter of the phase cycle is missing.")
    if abs(YEAR / p - round(YEAR / p)) <= YEAR / span:
        caution.append("This period is close to a harmonic of the observing year.")
    if energy.max() > 0.6 * total:
        caution.append("One observing year contains most of the variation.")
    if np.sqrt(total / len(blocks)) <= 1.5 * median(samples[i]["sigma"] for i in support):
        caution.append("Nightly variations are small relative to the error scale.")
    if adjusted > 0.05:
        caution.append("Independent yearly phase shifts can give similar agreement.")
    return base | {
        "status": "CHECK_AGREEMENT" if not caution else "INCONCLUSIVE",
        "reason": caution[0]
        if caution
        else "The fixed Gaia period also predicts ZTF changes. Check identity, sampling and competing periods.",
        "cautions": caution,
        "blocks": records,
        "n_used": len(support),
        "improved_blocks": wins,
        "relative_gain": float(observed),
        "largest_phase_gap": gap,
        "draws": draws,
        "seed": SEED,
        "exceedances": exceed,
        "adjusted_tail": adjusted,
        "phase_origin_hjd": float(t[0]),
    }


def analyse(groups, proposal):
    for g in groups:
        ns = nights(g["rows"])
        t = np.array([n["hjd"] for n in ns])
        y = np.array([n["mag"] for n in ns])
        # Freeze the external check before even computing ZTF-only alternatives.
        test = transfer(ns, proposal, len(groups), g["status"])
        if test and test.get("blocks"):
            test["phase_coverage"] = phase_coverage(g["rows"], ns, test)
        g.update(
            nights=ns,
            n_nights=len(ns),
            span_days=float(np.ptp(t)) if len(ns) else 0.0,
            median_mag=float(np.median(y)) if len(ns) else None,
            range_90_10_mag=float(np.quantile(y, 0.9) - np.quantile(y, 0.1)) if len(ns) >= 5 else None,
            transfer=test,
            scan=periodogram(t, y),
        )
    # Default based on useable time coverage, independent of period agreement.
    groups = sorted(groups, key=lambda g: (-g["n_nights"], -g["n_accepted"], g["median_arcsec"], g["oid"]))
    return {
        "series": groups,
        "n_series": len(groups),
        "n_rows": sum(g["n_rows"] for g in groups),
        "n_accepted": sum(g["n_accepted"] for g in groups),
        "default_oid": groups[0]["oid"] if groups else None,
        "time_system": "ZTF HJD for phase, MJD for sky position and night grouping",
        "magnitude_system": "ZTF native AB (g − r = 0 calibration), no inter-band conversion",
        "scope": "Each object and filter stands alone. Positional agreement cannot prove identity. Missing catalogue measurements are not upper limits. The ZTF-only period scan is descriptive.",
    }
