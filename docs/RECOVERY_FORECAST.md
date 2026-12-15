# Forecasting an injection experiment

## Decision to test

At a fixed exposure, add a simulated source with flux equal to seven times the **nominal target uncertainty**. What fraction of the shared, initially unoccupied positions will form a new field-filter peak? [Signal test](CONTRAST_RESPONSE.md) measures this directly. The proposed regression previews that experiment before opening the FITS files. This can help decide which exposure to inspect. It cannot establish source identity, classify detections, compare limiting fluxes between images, change a measured result or decide whether an observation should be discarded.

## Frozen specification

The training pool consists only of coordinate-selected SPHEREx images. No object names, sky coordinates, dates, target brightness, nearby recovery labels or fitted detections at a target position enter the design. All detections, including a potential target, contribute to the whole-image peak density. The uncertainty can depend on scene brightness. Hence this is an empirical prediction for a particular image, **not** an independent check of that image.

1. Use an intact pinned search with the original measurements, detection version 1.0.2 and pipeline 1.1.1. Restrict to embedded measured PSFs, SPHEREx DR1 or QR3, processing version 7.0.5, global clipped median background, threshold 5, the same engine configuration and cutout radius 0.04–0.06 degrees. Exclude saturation, unusable geometry and failed forced fits. Require eight or more shared positions for a training or evaluation label. An excluded image contributes to the accounting only.
2. Let N be the number of searchable pixels and A the PSF noise-equivalent area in pixels, the reciprocal sum of squared kernel weights. Recover N/A from the archived analytic Gaussian noise count divided by the one-sided Gaussian tail at 5. This undoes the recorded normalisation. The analytic count is never treated as an observed false-positive rate.
3. Let R be the forced amplitude error divided by the product of the background pixel RMS and √A, in consistent image units. Let D be the number of original candidate maxima divided by N/A. Use log R and log(1 + 100 D). Compute centring and scaling on the training fields only. Clip each standardised coordinate to ±3. Mark features outside the training range for separate reporting.
4. Fit a fractional logistic regression to recovered count divided by shared count using a mean cross-entropy loss and a penalty of 0.005 times half the squared slope norm. Give each direction equal total weight and every image in a direction equal weight. The intercept is unpenalised. Compare to an intercept alone, the noise predictor alone and the density predictor alone. Fit all four under identical splits. No monotonic relation between actual source brightness and success at this relative test level follows.
5. Primary metric is mean absolute error in the recovered fraction, averaged within directions then across directions. Report RMSE and signed bias as secondary checks. For each comparison resample *whole directions together with both methods' results*, 10,000 draws, seed 947251. Each paired difference is combined minus reference. Negative values favour the combined model. Observations, sites and repeated tests are not independent trials.

## Development fields

[Training records](recovery/training.json) carry the derived inputs, counts, exclusions, parent searches and image digests. The entire sample has digest `sha256:3728497371c99a101addfc9d41503e7a524a66012e5ccb176f8e9b2b80db8c3a`. It contains 240 exposures in 11 directions, including an RA wrap and a southern field. The model can use 231 images with 4,538 positions. Five had saturation risk, one was masked or at an edge and three lacked the required fit inputs.

| Training procedure | Absolute error, percentage points | RMS error, percentage points |
| --- | ---: | ---: |
| Constant | 20.72 | 25.16 |
| Noise term | 12.73 | 15.61 |
| Density term | 13.00 | 17.09 |
| Combined | 9.46 | 11.44 |

These are leave-one-direction-out predictions. Choosing features, brightness, loss and regularisation involved examining these data. This is development evidence only. The final intercept and slopes from this pool are 0.9066694, 0.6913284, −0.6106661. Rebuilding all derived records offline exactly reproduced the fitted report on the development machine.

## Independent evaluation protocol

Reserve 12 new directions. Draw Galactic longitude uniformly using `numpy.random.default_rng(184103)` in order for latitudes +2, −2, +8, −8, +16, −16, +27, −27, +45, −45, +70 and −70 degrees. Transform to ICRS with Astropy. Request at most 12 epoch-balanced observations per direction. Keep acquisition failures in the record and retry interrupted transfers for the same coordinates. Do not replace fields based on observation quality. The script rejects shared sky IDs, repeated observations, repeated image checksums and centres less than one degree apart. The split tests spatial transfer within the same instrument. Exposures may be from similar times and share instrument systematics.

Before inspecting the new recovery results, the criterion for showing a **review-only** preview is lower field-balanced absolute error than each of the three references across the fresh directions, a paired 95% bootstrap interval below zero against the constant, at least eight evaluable directions, and an improvement over the constant within the training feature ranges. Publish the full comparison and the in-range subset even if the model fails. A pass cannot confer any detection authority. Predicted values outside training support must be withheld. The direct experiment remains available without a forecast.

## Evaluation on the reserved sky directions

The release decision and code were fixed in [ad86d1a](https://github.com/rishabh4884/HEIMDALL/commit/ad86d1a) before inspecting these outcomes. [Derived records for all 12 directions](recovery/heldout.json) have digest `sha256:7bcabec049981e3a534ae5ce421c6bf575f701012b97ea1be33ceffcb6f0162e`. All 144 requested exposures were eventually acquired. The eighth direction initially had 11 of 12 and was retried at its original position. No direction was substituted. Each archived benchmark run contains all its pinned image inputs and the required detection products. The original runs used offline catalogue context, so their overall status is partial. The benchmark tests the image filter only. Subsequent Gaia and small-body lookups are independent of the frozen test.

The model had 132 evaluable images, each with at least eight eligible control sites, totalling 2,525 placements. Seven images had a saturation warning, one lacked support at the centre, two did not supply the required inputs and two used a different method. Two of the 132 evaluable images were outside the training feature ranges. The in-range calculation uses 130 images, 2,497 placements and all 12 directions.

| Method | Mean absolute error | RMS error | Signed bias | Mean absolute error in range |
| --- | ---: | ---: | ---: | ---: |
| Constant | 19.11 | 24.53 | +1.58 | 19.59 |
| Noise term | 12.60 | 16.45 | +2.89 | 12.27 |
| Density term | 12.99 | 17.06 | +3.51 | 13.14 |
| Combined | **10.38** | **13.72** | **+3.91** | **10.24** |

All values are percentage points. The combined estimate beat the constant on all 12 fields, noise alone on 9 and density alone on 11. The paired 95% intervals for the mean absolute error differences are [−13.18, −4.68], [−4.15, −0.34] and [−5.07, −0.41] percentage points, respectively. The in-range difference against the constant is −9.35 points [−14.53, −4.79]. The specified review criteria passed. Positive bias means the forecast tended to overestimate recovery. For detector 2 the average overestimate was 9.37 points (23 images), compared with an underestimate of 2.41 points for detector 5 (23 images). These small subgroup samples do not establish detector-specific corrections.

A typical error is not a per-image confidence interval. These twelve directions cover a limited instrument and processing population. The 7× noise levels are different physical fluxes in different exposures. A high expected recovery at that relative brightness does not imply greater sensitivity at the same flux. The actual signal test remains the way to measure the response. A forecast has no effect on the flux, detection thresholds, association, evidence grade or ranking of scientific hypotheses.

## Reviewing a saved search

In **Blind peaks → Table ↗**, the rightmost column gives the forecast for each exposure. **With forecast** filters the table. Selecting a row updates the sky, model inputs and detector bias. Choose **Measure 7×** to open the linked Signal test on the target. A blue line marks the forecast and a violet point marks the measured fraction. The signed difference is measured minus predicted. **Inspect 7×** returns the image grids to the field filter at the reference brightness after a sweep. A missing estimate leaves the measured counts available.

Use `python3 -m heimdall target forecast RUN_ID --json` or request `GET /api/v1/runs/RUN_ID/peak-map?forecast=1`. These paths read local measurements only. The ordinary peak map keeps its original representation. The extended map includes the preview and commits to it in a separate map hash. A preview has its own digest, run and parent hashes, training and evaluation digests, regression terms, clipping flag and validation errors. No stored run changes.

The runtime checks the saved comparison and the pinned parent, their image lists and processing configuration. Only real data from the tested instrument and reduction with a crop radius in [0.04°, 0.06°] qualify. A new direction uses the eleven-field fit. A matching target key, centre within one degree, observation ID or product digest selects a fit that omitted the entire overlapping field. Multiple overlaps disable the preview. Each of these ten-field fits also passed the published review criteria on the same reserved directions. This is a safeguard against self-prediction. It contributes no additional independent test fields.

The model withholds any estimate outside the training range of either feature. A clipped estimate **within** those ranges retains its flag. Missing inputs, masks, differing methods and saturation are reported separately. In the original 240 images, 225 had previews, six were out of range and nine were excluded. In the reserved 144 images, 130 had previews, two were out of range and twelve were excluded. Both sets reproduced the corresponding offline predictions.

For a measurement, use `python3 -m heimdall target contrast RUN_ID --obs-id OBSERVATION_ID --json`. This requires the actual cached files. Compare `summary.field.common_recovered` at the index of 7 in `levels` to the number of common placements. At least eight common placements were required for the evaluation. The model cannot establish this count in advance. Even full recovery in the experiment says nothing on its own about whether the target is present.

## Reproduction

From a repository checkout, these commands need no connection.

```sh
PYTHONPATH=. python3 scripts/validate_recovery_model.py audit docs/recovery/training.json
PYTHONPATH=. python3 scripts/validate_recovery_model.py audit docs/recovery/training.json docs/recovery/heldout.json
PYTHONPATH=. python3 scripts/export_recovery_forecast.py > /tmp/heimdall-recovery.json
```

The export re-fits from the development table and verifies all review criteria before returning weights. The distributed calibration has a pinned canonical digest. Small floating-point differences between fitting platforms are possible. The regression tests compare rebuilt weights and reference scores numerically.

To regenerate a sample from original cached files, pass the listed full run identifiers to `PYTHONPATH=. python3 scripts/validate_recovery_model.py collect RUN_ID ...` and save stdout as JSON. Each run must still have its matching parent version, original cutouts and calibration files. The repository carries derived experiment records only. The original products are available through [NASA/IPAC IRSA](https://irsa.ipac.caltech.edu/Missions/spherex.html).
