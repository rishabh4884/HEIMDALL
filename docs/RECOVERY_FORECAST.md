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

## Reproduction

From a repository checkout, these commands need no connection.

```sh
PYTHONPATH=. python3 scripts/validate_recovery_model.py audit docs/recovery/training.json
PYTHONPATH=. python3 scripts/validate_recovery_model.py audit docs/recovery/training.json heldout.json
```

To regenerate a sample from original cached files, pass the listed full run identifiers to `PYTHONPATH=. python3 scripts/validate_recovery_model.py collect RUN_ID ...` and save stdout as JSON. Each run must still have its matching parent version, original cutouts and calibration files. The repository carries derived experiment records only. The original products are available through [NASA/IPAC IRSA](https://irsa.ipac.caltech.edu/Missions/spherex.html).
