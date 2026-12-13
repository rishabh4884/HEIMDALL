"""Exploratory long-period tests on a *single* Gaia DR3 source.

Equal-weight visit medians keep a single scanning burst from dominating. The
null randomises visits, preserves sampling times and repeats the whole search.
Additional Gaussian correlated-noise trials probe smooth, non-periodic variability.
"""

from __future__ import annotations

from collections import Counter
from statistics import median

import numpy as np
from scipy.linalg import solve_triangular

from .gaia_epochs import BANDS

MIN_VISITS = 16
MIN_SPAN = 120
MIN_PERIOD = 20.
MIN_CYCLES = 2.
GRID_DENSITY = 16
DRAWS = 999
SEED = 482901


def visits_for(rows, band):
    samples = sorted((r["bands"][band]["time"], r["transit_id"], r["bands"][band])
                     for r in rows if r["bands"][band]["accepted"])
    groups = []
    for t, ident, data in samples:
        if not groups or t - groups[-1][-1][0] > 1:
            groups.append([])
        groups[-1].append((t, ident, data))
    visits = []
    for group in groups:
        m = median(x["mag"] for _, _, x in group)
        visits.append({"time": median(t for t, _, _ in group), "start": group[0][0], "end": group[-1][0], "median_mag": m,
                       "median_sigma_mag": median(x["sigma_mag"] for _, _, x in group),
                       "representative": min(group, key=lambda v: (abs(v[2]["mag"] - m), v[1]))[1],
                       "transit_ids": [ident for _, ident, _ in group]})
    return visits


def _basis(t, frequencies, root=None):
    """Orthonormalised sine and cosine after projecting out the fitted mean.

    The summed squared projections divided by the constant model RSS are the
    standard floating-mean Lomb–Scargle power with equal visit weights.
    """
    angle = (2*np.pi*frequencies[:, None]) * (t - t[0])
    u, v = np.cos(angle), np.sin(angle)
    window = u.mean(axis=1)**2 + v.mean(axis=1)**2
    if root is None:
        u -= u.mean(axis=1, keepdims=True)
        v -= v.mean(axis=1, keepdims=True)
    else:
        # GLS under the stated covariance. Remove the transformed constant,
        # which is no longer a vector of ones after whitening.
        constant = solve_triangular(root, np.ones(len(t)), lower=True)
        constant /= np.linalg.norm(constant)
        u = solve_triangular(root, u.T, lower=True).T
        v = solve_triangular(root, v.T, lower=True).T
        u -= (u @ constant[:, None]) * constant
        v -= (v @ constant[:, None]) * constant
    nu = np.linalg.norm(u, axis=1, keepdims=True)
    u /= np.maximum(nu, 1e-10)
    v -= (u * v).sum(axis=1, keepdims=True) * u
    nv = np.linalg.norm(v, axis=1, keepdims=True)
    v /= np.maximum(nv, 1e-10)
    invalid = (nu[:, 0] < 1e-8) | (nv[:, 0] < 1e-8)
    u[invalid] = v[invalid] = 0
    return u, v, window


def _powers(y, u, v):
    delta = y - np.mean(y)
    total = float(delta @ delta)
    if total <= 1e-20:
        return np.zeros(len(u))
    return np.clip(((u @ delta)**2 + (v @ delta)**2) / total, 0, 1)


def _trial_count(y, u, v, observed):
    rng = np.random.default_rng(SEED)
    delta = y - np.mean(y)
    total = float(delta @ delta)
    exceed = 0
    for start in range(0, DRAWS, 64):
        simulated = np.stack([rng.permutation(delta) for _ in range(min(64, DRAWS - start))])
        peak = ((simulated @ u.T)**2 + (simulated @ v.T)**2).max(axis=1) / total
        exceed += int(np.count_nonzero(peak >= observed - 1e-12))
    return exceed


def _stable_deletions(y, u, v, power, f, best, span):
    """Rank-one deletions of the regression and intercept-only residual sums of squares."""
    d = y-y.mean()
    total = d @ d
    n = len(d)
    null = total - d**2/(1 - 1/n)
    residual = d - (u @ d)[:, None]*u - (v @ d)[:, None]*v
    weight = 1 - 1/n - u*u - v*v
    rss = total*(1-power[:, None]) - residual**2 / np.maximum(1e-12, weight)
    score = 1 - rss / np.maximum(1e-20, null)
    score[:, null <= total * 1e-12] = 0
    score[weight < 1e-10] = 0
    return int(np.count_nonzero((score.max(axis=0) > 1e-12) & (np.abs(f[score.argmax(axis=0)] - f[best]) <= .5 / span)))


def _correlated_trials(t, y, f, k, u, v, observed):
    """Test the *same* peak search against smooth aperiodic Gaussian processes.

    This envelope covers three time scales fixed relative to the observed
    baseline. A stationary exponential covariance is a stress test, not a
    fitted physical model. All samples are centred before projection.
    """
    rng = np.random.default_rng(SEED + 1)
    trials = []
    for fraction in (.025, .1, 1/3):
        tau = float(np.ptp(t) * fraction)
        covariance = np.exp(-np.abs(t[:, None] - t)/tau)
        root = np.linalg.cholesky(covariance)
        # The secondary diagnostic uses a correlated process plus a 10% white variance component.
        # Evaluate only the original peak against the largest simulated power anywhere on the grid.
        mixed = np.linalg.cholesky(.9 * covariance + .1 * np.eye(len(t)))
        a, b, _ = _basis(t, f, mixed)
        intercept = solve_triangular(mixed, np.ones(len(t)), lower=True)
        intercept /= np.linalg.norm(intercept)
        dy = solve_triangular(mixed, y - y.mean(), lower=True)
        dy -= intercept * (dy @ intercept)
        gls = float(((a[k] @ dy)**2 + (b[k] @ dy)**2) / (dy @ dy))
        exceed = exceed_mixed = 0
        for start in range(0, DRAWS, 64):
            z = rng.normal(size=(min(64, DRAWS-start), len(t)))
            noise = z @ root.T
            noise -= np.mean(noise, axis=1, keepdims=True)
            peak = ((noise @ u.T)**2 + (noise @ v.T)**2).max(axis=1) / (noise**2).sum(axis=1)
            exceed += int(np.count_nonzero(peak >= observed - 1e-12))
            z -= (z @ intercept[:, None]) * intercept
            peak_mixed = ((z @ a.T)**2 + (z @ b.T)**2).max(axis=1) / (z**2).sum(axis=1)
            exceed_mixed += int(np.count_nonzero(peak_mixed >= gls - 1e-12))
        trials.append({"decay_days": tau, "exceedances": exceed, "gls_power": gls,
                       "mixed_exceedances": exceed_mixed, "mixed_adjusted_tail": min(1., len(BANDS) * (1 + exceed_mixed) / (1 + DRAWS)),
                       "adjusted_tail": min(1., len(BANDS) * (1 + exceed) / (1 + DRAWS))})
    return trials


def screen(visits):
    n = len(visits)
    t = np.array([r["time"] for r in visits], dtype=float)
    y = np.array([r["median_mag"] for r in visits], dtype=float)
    span = float(t[-1] - t[0]) if n > 1 else 0
    base = {"n_visits": n, "span_days": span, "status": "INSUFFICIENT_SAMPLING", "best": None}
    if n < MIN_VISITS or span < MIN_SPAN:
        return base | {"reason": f"Use the individual visits. A period scan needs {MIN_VISITS} visits over at least {MIN_SPAN} days."}
    if np.ptp(y) <= 1e-8:
        return base | {"status": "NO_CONTRAST", "reason": "No measurable contrast among the visit medians."}
    # The archive time cut bounds this grid. Continue only over full-rank sinusoidal fits.
    steps = int(np.ceil((span / MIN_PERIOD - MIN_CYCLES) * GRID_DENSITY))
    f = np.linspace(MIN_CYCLES / span, 1 / MIN_PERIOD, steps+1)
    u, v, window = _basis(t, f)
    power = _powers(y, u, v)
    k = int(np.argmax(power))
    if power[k] <= 1e-12:
        return base | {"status": "NO_CONTRAST", "reason": "The sampling cannot resolve a sinusoidal component."}
    def peak(i):
        return {"period_days": float(1/f[i]), "power": float(power[i]), "window_power": float(window[i])}
    contenders = []
    for i in np.argsort(-power, kind="stable"):
        if all(abs(f[i] - f[j]) >= 1/span for j in [k, *contenders]) and power[i] >= max(power[max(0,i-1):i+2]):
            contenders.append(int(i))
            if len(contenders) >= 3:
                break
    alternative = [peak(i) for i in contenders]
    phases = np.sort(np.remainder((t-t[0]) * f[k], 1))
    gaps = np.diff(np.r_[phases, phases[0]+1])
    gap = float(gaps.max())
    # Keep the same grid for every deletion. This asks whether one visit alone determines the peak.
    consistent = _stable_deletions(y, u, v, power, f, k, span)
    exceed = _trial_count(y, u, v, power[k])
    corrected = min(1., len(BANDS) * (1 + exceed) / (1 + DRAWS))
    correlated = _correlated_trials(t, y, f, k, u, v, power[k])
    contrast = float(np.quantile(y, .90) - np.quantile(y, .10))
    caveats = []
    if corrected > .01:
        caveats.append("Other visit orderings yield comparable peaks after the frequency and band search.")
    if contrast < 4 * median(r["median_sigma_mag"] for r in visits):
        caveats.append("The brightness range is small compared with the individual measurement errors.")
    if gap > .35:
        caveats.append("More than 35% of a cycle is unsampled.")
    if consistent / n < .8:
        caveats.append("Dropping one visit often shifts the preferred period.")
    if alternative and alternative[0]["power"] >= .9 * power[k]:
        caveats.append("A competing frequency fits almost as well.")
    if window[k] > .4:
        caveats.append("The observing cadence has a strong peak here.")
    if k in (0, len(f)-1):
        caveats.append("The strongest peak lies at the search boundary.")
    if max(v["end"]-v["start"] for v in visits) > .15 / f[k]:
        caveats.append("A single observing group spans a substantial part of the fitted cycle.")
    robust = max(z["adjusted_tail"] for z in correlated) <= .05
    mixed = max(z["mixed_adjusted_tail"] for z in correlated) <= .05
    sensitive = not caveats and robust != mixed
    if not robust:
        caveats.append("Smooth, non-periodic variations can produce a similar peak at this cadence.")
    if not mixed:
        caveats.append("This peak weakens under a mix of correlated and independent noise.")
    return base | {"status": "REVIEW" if not caveats else "MODEL_SENSITIVE" if sensitive else "INCONCLUSIVE",
                   "reason": "Inspect the folded visits and check an independent observing season." if not caveats else caveats[0],
                   "cautions": caveats, "best": peak(k) | {"cycles": float(span*f[k]), "phase_origin": float(t[0])},
                   "alternatives": alternative, "largest_phase_gap": gap, "gap_from_phase": float(phases[np.argmax(gaps)]),
                   "stable_deletions": consistent, "contrast_mag": contrast,
                   "trial_exceedances": exceed, "adjusted_tail": corrected, "correlated_trials": correlated, "n_grid": len(f),
                   "spectrum": {"frequency_per_day": f.tolist(), "power": power.tolist(), "window_power": window.tolist()}}


def analyse(rows):
    bands = {}
    for b in BANDS:
        visits = visits_for(rows, b)
        count = sum(len(v["transit_ids"]) for v in visits)
        reasons = Counter(why for r in rows for why in r["bands"][b]["reasons"])
        bands[b] = {"accepted": count, "excluded": len(rows)-count, "reasons": dict(reasons), "visits": visits, "screen": screen(visits)}
    # Pick the most densely sampled band for the opening view regardless of the strength of its result.
    default = max(BANDS, key=lambda b: (len(bands[b]["visits"]), bands[b]["accepted"]))
    return {"bands": bands, "default_band": default,
            "time_system": "BJD (TCB) − 2455197.5, days", "magnitude_system": "Gaia DR3 Vega",
            "method": {"gap_days": 1, "min_period_days": MIN_PERIOD, "min_cycles": MIN_CYCLES, "min_visits": MIN_VISITS,
                       "min_span_days": MIN_SPAN, "grid_per_resolution": GRID_DENSITY, "shuffles": DRAWS, "seed": SEED,
                       "bands_tested": len(BANDS)},
            "scope": "Within-band screening. Shuffles assume exchangeable visits. Three smooth-noise models test a limited range of time correlations. Other trends and cadence aliases can mimic a period. A candidate needs independent data."}
