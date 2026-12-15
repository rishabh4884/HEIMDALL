# Machine learning decisions

Deep Dive uses field-specific regression for **exploratory image quality review**. See the nested holdouts below. The restrictions on astrophysical classification, variability ranking, detection claims and attention scores remain in force.

The [offset recovery experiment](RECOVERY_FORECAST.md) studies a separate question. It predicts the measured outcome of an added-source test on nearby pixels. The training and evaluation scripts use coordinate-selected fields and explicitly separate the prediction from the measurement.

## Original classification decision

Decision date: 2026-10-29. Status: **not justified with current evidence**.

## Questions where ML could help

1. Real/bogus classification of detections (artefact versus astrophysical source).
2. Anomaly ranking of light curves or spectra.
3. Moving-object linking.

## Why not now

| Requirement for a defensible model | Current state |
|---|---|
| Labelled training data from SPHEREx | None. No labelled artefact or real-source sample exists for SPHEREx L2 images; synthetic injections give positive examples only, so a classifier would learn the injection model rather than the instrument. |
| Enough independent samples for train/validation/test without leakage | The real-data verification used 16 cutouts of one field. Splits by sky region and epoch would leave a handful of fields. |
| A baseline to beat | The interpretable baselines (matched filter, PSF chi-square, flag rules, null-test-calibrated statistics) are implemented, but their real-data error rates are not yet measured, so an ML gain could not be shown. |
| Honest false-positive estimation | Requires a held-out labelled set; not available. |
| Interpretability for the evidence panel | Rule-based checks give per-candidate reasons; an ML score would need its own validation before it could enter the attention rules. |

An ML score would also conflict with the contract's rule that no anomaly score
exists in v1 (`Candidate.anomaly` must be `U/NOT_APPLICABLE`) unless its exact
meaning and validation are defined.

## Conditions to revisit

- At least several thousand real detections labelled by independent vetting
  (cross-match to an external catalogue for real sources, flags and visual
  vetting for artefacts), spanning many fields, detectors and epochs.
- Splits by field and epoch, never by detection, to prevent leakage.
- A comparison with the rule-based baseline on the same held-out set,
  reporting false-positive rate at fixed completeness, calibration and
  robustness to detector or release changes.
- Interpretable diagnostics (feature importance, failure examples), a defined
  meaning for any score, and a validation scope cell like any other statistic.

## Update 2026-11-14: a simulated evaluation of one candidate method (`heimdall/targets/ml_eval.py`)

Question: for ranking variable sources among a field's comparable series, does a robust multivariate outlier model (kNN distance in
median/MAD-standardised feature space: log reduced chi2, fractional peak-to-peak, max |pull|, lag-1 autocorrelation) beat the chi-square rule
the production analysis uses? Run: `python3 -c "from heimdall.targets.ml_eval import evaluate; import json; print(json.dumps(evaluate(), indent=1))"`.

Design (all SIMULATED, deterministic seed 20261114): six epochs; 400 constant control series to fit scales/neighbours, a disjoint set of 400 to set a 5%
false-positive threshold, a third disjoint set of 400 per stratum to evaluate; injected sinusoid and step signals of 2, 5, 10 and 30 percent; stated errors
underestimated by 1.3 (field systematics). No threshold was tuned toward an outcome.

Result (400 per stratum; recovered fraction at 5% held-out false-positive rate, chi2 rule / robust outlier): sine 2%: 0.13 / 0.10; 5%: 0.46 / 0.39;
10%: 0.85 / 0.81; 30%: 0.99 / 0.99. Step 2%: 0.10 / 0.09; 5%: 0.27 / 0.25; 10%: 0.66 / 0.61; 30%: 0.94 / 0.94. Held-out false-positive rate 0.050 (chi2) and
0.038 (robust outlier). The robust outlier was never significantly better and never significantly worse than the chi2 rule; the pre-stated adoption
rule (interval strictly above in at least one stratum, below in none) is **not met**. `chi2_formal` and `chi2_scaled` give identical rankings because the
error scale is a monotone rescaling; it matters for the *significance* the production analysis reports, not for ranking.

Decision: **not adopted into scoring.** It adds no measurable value over the interpretable statistic on this simulated problem, and no labelled real
sample exists to show otherwise. What was kept: the evaluation harness (reproducible), and the out-of-distribution check idea (fraction of new points beyond the
training 99th percentile: 0% for same-distribution controls versus 23% when systematics are doubled) as a candidate drift diagnostic. Scores are
uncalibrated ranks, not probabilities. The target investigations use the chi2 rule with the Gaia-control field error scale and false-alarm reference
instead. The conditions in the previous section still apply before any real-data model is trained.

## Paired recovery and noise-shift audit, December 2026

**Workbench → Data status → Variability ranking benchmark** evaluates both methods on the same simulated injections and shows the cases recovered by only one method. The fixed-seed experiment and original adoption rule remain available in the full result. The reference API is `GET /api/v1/benchmarks/variability-ranking`.

For each signal shape and amplitude, the benchmark applies a two-sided exact binomial test to the counts of injections recovered by only one method. Holm correction covers all eight settings. At 5% sinusoidal amplitude, ML alone recovered 15 injections and scaled chi-square alone recovered 44 of the 400 injections (adjusted p = 0.0016). The scaled chi-square method also recovered more at 10% amplitude for both signal shapes after adjustment. These results apply to the specified simulated population.

The drift diagnostic excludes each training point from its own fifth-neighbour distance. The stress case now doubles the configured noise factor from 1.3 to 2.6. In the reference run, 0 of 200 baseline controls and 92 of 200 shifted controls exceeded the training 99th percentile. The earlier 23% figure used a shift to 2.0. Training scales still use all training controls. Each test sample is independent of the training set.

## Local fit-quality prediction, December 2026

A high reduced χ² can mean that a source is hard to describe with the point-spread function. Bright objects also show small modelling errors very clearly. Deep Dive uses the other stars on each exposure to check whether a target looks unusual at its signal-to-noise. The result changes review order only. It never alters photometry, detection significance, hypotheses, alert priority or source identity.

### Review method 2

* Require distinct Gaia IDs, an independent exposure, positive fit statistics, S/N ≥ 3 and no recorded saturation or nonlinear flags. Keep the target and its own Gaia identity out of training. Exclude points rejected by the saved light curve from target ranking. Match stars on the same exposure within half the narrower band width and a factor of three in S/N.
* The reference prediction uses the median reduced χ² of the three closest stars in log S/N. Two alternatives use the median log reduced χ² of all eligible peers, either directly or after transporting each value to the target log S/N with a common slope. One fit per detector, release and pipeline version uses the median of within-exposure slopes between same-band stars separated by at least a factor of 1.2 in S/N. Each pair contributes its median over exposures once. The slope spans zero to two. At least six distinct pairs are required for a fitted slope.
* Hold one star out of every image in a group, refit, and predict its log reduced χ² from the remaining peers. Compare median absolute errors within each held star, then take their median across stars. Alternative predictions need at least two scored images, six scored stars and twelve predictions. Adopt the slope only with at least 10% lower error than both baselines and wins over both for a strict majority of stars. Otherwise the all-peer median needs the same margin and majority over the three nearest. Retain the nearest comparison when support or gains fall short. Scores shown in the interface serve model selection.
* Require peers spanning the target S/N before applying either alternative or flagging a fit. A one-sided comparison retains its raw ratio and threshold result. A flag needs at least twice the selected prediction and a fit above all three nearest stars. These cuts are exploratory.
* An independent check compares each star's fit to its own median log fit on at least two other images of the same detector, release and pipeline version within a factor of two in S/N. Require five such stars to display a result. Highlight a median ratio ≥ 2 with at least 75% of the stars higher. Wavelength, stellar colours, spatially varying backgrounds and crowding can contribute. Inspect the actual frames before interpreting a shared change. A poorly measured target can still have useful surrounding stars.
* Automatic links preserve `exposure-review/1` and `exposure-review/2` via the `method` query parameter. New automatic and requested reviews use `exposure-review/3`. Requested snapshots retain their original inputs and scope.

### Independent check of the selection procedure

Reproduce the synthetic part with `PYTHONPATH=. python3 scripts/validate_fit_model.py --trials 100 --seed 903843`. Add `--directory PATH` for a directory of investigation JSON files, one record per field. Each outer fold removes a star before all inner model selection and scoring for its group. Repeated observations of that star stay together. The result estimates transfer to another local star in the same exposures. It cannot establish transfer to new fields or performance on astrophysical classes.

| Synthetic field, 100 trials each | Profiles | No comparison | Median per-star absolute log error, nearest → selected | Review flags, old → new |
| --- | ---: | ---: | ---: | ---: |
| Flat relation | 7,000 | 40 | 0.118 → 0.111 | 0 → 0 |
| Shared slope | 7,000 | 33 | 0.205 → 0.120 | 152 → 6 |
| Changing slopes | 7,000 | 13 | 0.161 → 0.155 | 83 → 13 |
| Sparse | 1,500 | 626 | 0.112 → 0.112 | 0 → 0 |

The local SPHEREx trial used 16 requested observations per field for NASA-01 through NASA-05 and three independent ICRS positions in degrees, (150.1, 2.2), (359.98, 28.4) and (71.733, −71.862). One requested NASA-02 product returned HTTP 422. These data are local and may differ on a later archive query. Of 827 control profiles, 163 lacked three peers. The other 664 represented 58 stars. The procedure kept 554 nearest predictions, selected 94 all-peer medians and 16 trend predictions. Only 526 had peers spanning the tested S/N. Flags fell from 95 to 84, with unknown astrophysical truth. The median error across stars was unchanged at 0.576. The mean per-star error was 0.915 for nearest, 0.879 for all peers and 0.898 for the selected method. **No overall real-data advantage over both baselines is established.** None of the six eligible actual target fits needed an alternative prediction. Local selection remains advisory. Changing the support rule also changes the flag count, so the difference cannot be credited to regression alone.

## Independent field check for the image-fit model

The larger development set uses eight directions, five known targets and three coordinate selections. The median across matched peers was stronger on average there. We chose the following candidate and criteria before examining the results of an independent set.

1. Generate eight Galactic longitudes in order with `numpy.random.default_rng(77293861).uniform(0,360)`. Pair with latitudes +5, −5, +12, −12, +24, −24, +52 and −52 degrees and transform to ICRS. Request up to 12 SPHEREx observations per field with Gaia context. Keep every direction including fields with no eligible profiles.
2. Hold out a complete Gaia star in each detector and processing group. The inner loop selects the existing trend or median on the remaining stars. The candidate retains those selections. Where neither is selected and at least five eligible stars in the same exposure bracket the query in S/N, use their median log reduced χ². Otherwise keep the existing three-star comparison. All methods must respect the same passband, quality and S/N gates. Never flag an extrapolated prediction.
3. Compare the new rule with the existing selection, nearest three and unconditional all-peer median. Compute absolute log prediction error, median per distinct star, then mean over scored stars. Also report equal-field averages, counts of scored directions and stars, and paired field resampling intervals. A field without a usable comparison contributes no error estimate.
4. Adopt the candidate only if its mean star error falls against the existing selection and nearest three, its equal-field error also falls against the existing selection, and at least four independent fields have scored stars. Otherwise retain the existing selection. A small sample or a paired interval spanning zero precludes a claim of general improvement. This test concerns ranking unusual fits. It cannot validate a physical interpretation or a source detection.

### Result of the eight-direction check

The protocol and scorer were frozen in `53d64d6` before inspecting the held-out scores. All 96 exposures were measured. Of 711 valid Gaia profiles, 61 distinct stars in seven directions had at least one comparison. The eighth field had 22 profiles and no eligible prediction. The new fallback applied to 344 held-out profiles.

| Mean absolute error of log reduced χ² | Three nearest | All matched | Previous selection | New rule |
|---|---:|---:|---:|---:|
| Development, 60 stars | 0.95071 | 0.86184 | 0.92969 | 0.90407 |
| Independent, 61 stars | 0.85535 | 0.79118 | 0.84975 | 0.79169 |
| Independent, equal weight per direction | 0.73494 | 0.68695 | 0.73140 | 0.68679 |

Averaging stars, the reduction against the previous method was 6.83%. Four directions improved, one worsened and two tied. The paired field change was −0.04462. The descriptive 95% resampling interval from 20,000 draws with seed 77293861 was [−0.09509, +0.00013]. The direction of the effect is uncertain. The unconditional all-peer median was slightly better on the star average. It can extrapolate beyond the range of the comparison stars. The new rule met the stated conditions, so `field_fit/2` uses it for **review priority**. The number of review flags on the independent profiles went from 74 to 76. The physical cause of any of these flags is unknown.

Run `PYTHONPATH=. python3 scripts/validate_fit_model.py --directory PATH --trials 125 --seed 903843` on a directory containing one saved investigation per direction. Use separate directories for development and test data. The script compares the production calculation with the specified candidate for every scored profile. With a synthetic stable trend the previous method flagged 6 profiles and the new rule flagged 15. With unstable trends the counts were 16 and 52. The approach is sensitive to changing image quality. Neither configuration supports an astrophysical classifier.

### Inspecting reference dependence

**Deep Dive → Automatic inspection → Read review report** shows the reduction in fit quality relative to local expectations. A Δ marks disagreement with the original three nearest stars or a flag changing under at least one supported peer omission. Expand a row, then **Remove a reference star**. The test freezes the selected model and its slope, omits one star in the current exposure, recomputes the predicted level and nearest-three gate, and lists losses of S/N support separately. This diagnoses dependence on local references. It does not refit the cross-image training slope. The flag threshold remains twice the prediction with a fit worse than all three nearest stars.

Select a Gaia ID to reveal the relevant exposure. A–C identify the three nearest stars in signal-to-noise. A selected additional peer appears as D. Use the selector to switch D or remove it. **Frame target and stars** fits the selected references into the usable sky area. The link retains the pinned investigation, method, observation and star. A missing catalogue position remains unplotted.
