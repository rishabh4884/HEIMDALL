# NASA target investigations (NASA-01 … NASA-05)

Module: `heimdall/targets/`. Entry points: `python3 -m heimdall target {list|resolve|run|show|matrix}` and
`Engine.targets / resolve_target / investigate_target / target_result`. Result schema: `heimdall.target_investigation/1.0`
(saved at `<state_dir>/targets/<target_id>/latest.json`). The measured outcomes live in the generated
`docs/NASA_TARGET_MATRIX.md` (`python3 -m heimdall target matrix --write docs/NASA_TARGET_MATRIX.md`); this file describes the method.

The five targets are configuration (`targets/registry.py`), not code paths: a coordinate (`--ra --dec --category`) runs the same engine.

## Pipeline

1. **Resolve** (`astrometry.resolve`): a seed position (arcminute accuracy, never used as truth) plus a selection rule picks the catalogue
   entry: Gaia DR3 (IRSA TAP, fallback ESA Gaia archive) for NASA-01/02/04/05, CatWISE2020 (IRSA) for NASA-03. The rule is applied
   server-side (parallax window, G range, total proper motion). No match, a failed service or an offline cache miss gives
   `UNRESOLVED` / `SERVICE_FAILED` and the investigation is `BLOCKED`; it never falls back to the seed. Several rule-satisfying entries give
   `AMBIGUOUS` with the alternatives listed.
2. **Expected position** (`ReferenceAstrometry.at_mjd`): catalogue position at its reference epoch, proper motion (astropy space-motion with
   distance when the parallax is ≥ 1 mas), annual parallax from the Earth's barycentric position, and position/proper-motion covariance.
   Radial velocity is assumed 0 (stated). NASA's WISE 0855 coordinate is *not* assumed current: `seed_position_epoch_check` infers which epoch
   it corresponds to from the CatWISE proper motion and says so as an inference.
3. **Discovery** (via the data service, `docs/DATA_SERVICE.md`: the analysis reads the verified local store; workers use IRSA SIA2 for current DR1/QR3, bounded fallback to IRSA TAP `spherex.plane`; the route used is saved in `discovery.route`), **selection** (`select_observations`): deterministic, epoch-balanced, per-detector, bounded by
   `--max-observations`. The first two slots cover the earliest and latest available epochs. Additional slots cover the largest
   remaining gaps between epoch midpoints, then balance visits across detector groups and spread repeats over time.
   Each dated exposure ID gets one turn at most. For a fixed discovery list, every larger budget keeps the smaller sample
   and fills all available slots. The cutout centre can move when the sample changes. The evidence inspector shows the
   selection order, unused rows and per-epoch allocation separately from measured exposures. Wavelength, target flux and
   image quality are unknown at selection time. More visits can still sample different wavelengths or miss the source.
4. **Retrieval**: IRSA cutout service, cutout side `max(spec, 2 × motion span + 0.04°)` ≤ 0.3°, cache-first, resumable, time-budgeted
   (`--max-seconds`; PARTIAL if exceeded). The cache key includes the cutout centre/size and the archive path (release/version).
5. **Per-image measurement** (`measure.py`): ePSF forced photometry at the expected position; free-position PSF centroid with sky covariance;
   translation registration from isolated Gaia control stars (3σ-clipped, scale-inflated, ≥ 3 controls else `UNCONSTRAINED`); Gaia
   neighbours inside the PSF stamp; saturation/non-linearity flags; wavelength/bandwidth at the pixel.
6. **Motion** (`motion.py`) for moving targets: catalogue χ², stationary and constant-velocity fits on registered centroids, fitted vs catalogue
   angular velocity, measurability (expected displacement / its uncertainty), and a leave-one-out control-star null test whose pull scatter inflates
   the target's errors. [Motion checks](#motion-checks) distinguish a position offset, drift, excess scatter and dependence
   on the detector or a visit. Unidentified positions use the same measured track and robustness checks without a catalogue prediction.
7. **Variability** (`variability.py`) groups forced flux by detector, release and wavelength within half of the narrowest
   bandwidth. Each series has its own constant-flux χ², matched-star scatter check, 3σ censoring and straight-line trend
   (≥ 3 epochs). Spectral comparisons require matched wavelengths. The record includes amplitude, saturation, neighbours
   and calibration caveats. The SPHEREx analysis reports sampling limits for periods. The separate
   [Gaia optical history](OPTICAL_HISTORY.md) can test for longer cycles in eligible optical data.
8. **Blind pipeline**: the ordinary HEIMDALL pipeline (`InvestigationRequest.obs_ids` — new field) runs on the *same exposures* without knowing the
   target; the result reports whether it independently detected something at the expected position (one pixel + 3σ), with its run id.
9. **Context**: CatWISE2020 neighbour (cross-catalogue astrometry and W1/W2 → implied AB flux → implied SNR near the band; order-of-magnitude only),
   Gaia neighbours, and for NASA-02 a component/resolution assessment. JPL small-body identification runs inside the blind pipeline for real
   data (these targets are stars/brown dwarfs, not minor planets).
10. **Hypotheses and evidence** (`hypotheses.py`): known/catalogued motion or intrinsic variability, stationary/constant, registration or calibration
    artefact, blend/confusion, uncatalogued mover (disfavoured *because* a catalogue match exists; a missing match would not be evidence),
    insufficient evidence. Each has status, supporting/contradicting evidence IDs, tests run, tests unavailable with reasons, assumptions,
    limitations and a discriminating next step. Evidence items carry a `dependency_group` so correlated results are not counted as independent.
11. **Test status** — `PASSED`: analysis completed with a reported verdict (a non-detection is a valid verdict); `LIMITED_BY_DATA`: observations
    cannot support the test; `FAILED`: could not run (unresolved target, no archive coverage handled separately).

## Stated limits

- Angular motion only; no distance, orbit or physical velocity. No Planet X statement is produced by this module.
- Registration is translation-only; control stars are assumed stationary after Gaia propagation.
- Centroids are not deblended from neighbours; a neighbour inside the stamp is a validity caveat, not a correction.
- SPHEREx samples different wavelengths per exposure; a flux-versus-time list is never treated as one light curve.
- Saturated bright targets (Barnard's Star, Epsilon Indi A, R Dra at maximum) can be unusable; that is reported, not repaired.
- The CatWISE reference epoch is taken as MJD 57170 (documented CatWISE2020 PM-fit epoch); the NASA WISE 0855 position check supports it.
- Epsilon Indi Ba/Bb: Gaia lists one entry, the PSF FWHM is several arcsec; resolution of both components is not claimed.

## Reproduce

```
python3 -m heimdall target resolve NASA-01          # catalogue identification only (no SPHEREx data)
python3 -m heimdall target run NASA-01              # full investigation (network; resumable from .heimdall/cache)
python3 -m heimdall target run --ra 150.78 --dec 3.35 --category VARIABLE_STAR   # any coordinate
python3 -m heimdall target matrix --write docs/NASA_TARGET_MATRIX.md
```

## How the field check works

From `target_variability@1.4.0-provisional` each completed band gets a separate field comparison.

1. Select up to 64 isolated Gaia stars, favouring stars inside the inscribed circle of the cutout. Exclude the target ID,
   neighbours within 20″ of the target at the catalogue or image epoch, duplicate IDs and close stellar pairs.
   The isolation test uses a spherical index and the same 30″ and three-magnitude cuts across the sky.
2. Require one usable measurement of each comparison star on **every exposure** in the target series. Require S/N ≥ 3,
   the same detector and release, and wavelengths within the tolerance at both locations in each frame.
   The comparison star must also stay in a single comparable band over the series. Each star contributes once.
3. With ten or more matched series of at least two degrees of freedom, estimate the scatter scale with
   `photometric_error_model`. Apply the same factor (floor 1) once to the target and controls, including any configured
   systematic term. Fit the straight-line trend with those same uncertainties. Otherwise use formal errors and record the limitation.
4. Let `n` count matched stars, `k` count those with reduced χ² at least as large as the target, and `m` count all bands tested.
   The descriptive rank is `(k + 1) / (n + 1)`. Multiply by `m` and cap at 1. This requires at least 19 stars for one band,
   39 for two, or 59 for three, even with no exceedances. Four or more tests exceed the current star limit.
   A formal ≥5σ departure also needs an adjusted rank ≤0.05 to pass. Missing controls leave the interpretation open.
   For older readers `empirical_false_alarm_fraction` retains the raw `k/n` when at least five stars are present.
5. The verdict, hypotheses, and claim use the same qualifying series. Provenance includes every tested band.
   An older positive result with only a pooled fraction is held for a new comparison when the claim is read.
   Existing saved versions remain immutable.

This rank is a conservative screening rule. Shared images, differences in colour and brightness, and measurement
selection can break exchangeability. No probability of intrinsic variability or calibrated false-positive rate is implied.
When the field is sparse, a wider image may bring additional comparisons into the sample. A separate visit history
from another survey can address a different part of the question, provided the source identity is secure.

## Motion checks

From `target_motion@1.1.0-provisional` the motion fit uses a whitened least-squares solution with each image's
two-coordinate covariance. Duplicate exposure IDs, invalid times, non-finite values and invalid covariance matrices
are excluded with reasons. The control-star null uses the accepted images and rejects repeated IDs and the target.
Reported uncertainties assume independent blocks. Shared calibration errors and correlations in propagated catalogue
astrometry can still bias the formal tests.

**Track and rate.** The linear fit to the catalogue track uses the same times and weights as the measured fit.
Its slope can differ from tabulated proper motion because the propagated model includes parallax. Subtract this
propagated prediction at each visit. Fit a fixed shift to the resulting offsets, then allow linear drift. The
absolute χ² separates into the improvement from a free shift (2 degrees of freedom), the additional improvement
from drift (2), and scatter left over (2N − 4). All tests use the same positions.

- A rejected track with a significant rate mismatch retains `MOTION_DETECTED_INCONSISTENT_WITH_CATALOGUE`.
- `MOTION_WITH_CATALOGUE_OFFSET` means a significant shift brings the positions into agreement with the prediction
  and there is no significant residual drift. `MOTION_WITH_TRACK_SCATTER` retains an unexplained mismatch.
- The overall catalogue comparison uses 3σ. The component tests diagnose a failed fit. Their significance values
  are descriptive and cannot independently confirm a physical cause.

**Omit one visit.** Remove all images in a time group together. Remaining measurements still need three points,
two epochs and a 20-day span. Keep the original field error scale. Predict all omitted positions jointly with
covariance `C_omitted + X_omitted Cov(fit) X_omittedᵀ`. The prediction test uses two coordinates per omitted image
and a Bonferroni correction over eligible omissions. Overlapping refits share measurements.

**Detector shifts.** In both the stationary and moving models, allow a separate position for every detector,
release and processing-version group. The moving model fits one common velocity. Without a 20-day within-group
baseline or residual degrees of freedom this comparison cannot separate detector changes from motion.

`MOTION_NEEDS_REVIEW` holds a nominal ≥5σ motion signal if it cannot clear the instrument test, the straight-line
model itself fails at ≥5σ, or the omission checks find a ≥3σ adjusted prediction error and loss of motion support.
A held result still exposes the fit. In **Measurements → Track residuals** the reference is the propagated
catalogue trajectory when available and the fitted line otherwise. The bars show the position uncertainties.
Select an omission bar for its first exposure or expand the table for every contributing image.
