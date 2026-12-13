# Repeated bands and the surrounding sky

A weak reading still has a sign. Keeping only positive excursions can make a faint position look brighter than it is. HEIMDALL saves an exploratory constant-flux estimate in `analyses.variability.signed_repeats` alongside the single-visit limits and variability tests. These calculations apply to fixed coordinates and propagated targets alike. No repeat estimate changes a detection, variability, motion or identity claim.

## Which exposures go together

Each observation needs a unique ID, finite time, detector, release and positive local wavelength and bandwidth. Times use the analysis epochs defined by gaps greater than five days by default. A band stays inside a single detector, release, processing version and wavelength method. Its full span must fit inside half the narrowest bandwidth by default. The test uses the recorded wavelength at the requested position. The embedded WCS-WAVE lookup and a per-pixel calibration are distinct methods. A wavelength match is approximate. A steep spectrum or line can still change the flux. See the [SPHEREx Explanatory Supplement](https://irsa.ipac.caltech.edu/data/SPHEREx/docs/SPHEREx_Expsupp.pdf).

A dynamic program on wavelength-ordered inputs chooses disjoint, contiguous groups with at least two epochs, including non-adjacent epochs. It maximizes the number of observations covered, then distinct epoch pairs within groups, then minimizes the sum of fractional spans. This leaves some otherwise possible overlapping pairs out. Ties use a stable ordering. Flux, sign, brightness rank and the target name never select groups. The comparison pair has the closest normalized central wavelengths across distinct epochs. A tie goes to the longest time span.

Where an exposure is flagged for saturation, has an invalid fit or [failed image checks](IMAGE_CHECKS.md), has an unknown calibration method or version, or repeats a product checksum, the whole group remains visible without a combined value. The ordinary positive-signal threshold is removed for this calculation only. An individual limit contributes its original signed flux and uncertainty. The table records unmatched, unidentified and undated inputs separately.

## Estimator and tests

1. Multiply each formal error by the larger of one and the measured scatter on the native off-position grid when at least 12 samples are valid. Missing grids force review.
2. Within each epoch use inverse-variance weights normalized to sum to one. Add the weighted errors linearly. This permits perfectly correlated noise within an epoch. Inverse-variance combine the epoch means, using the sum of squared weighted epoch errors for the variance. This assumes distinct epochs have independent noise apart from the configured common fractional floor.
3. Multiply the standard error by the largest of one, the matched field-star scale and the square root of the reduced χ² of the epoch means. Add the common fractional floor times the absolute mean in quadrature. The field-star scale requires at least ten same-image comparison series with two or more degrees of freedom. It can be unavailable or unrepresentative of a faint source. The default common fractional floor is zero.
4. Repeat the calculation with the local source and tilted-sky model. Reuse the primary weights. Remove each whole epoch in turn from both fits. These are sensitivity tests on the same pixels. The alternative is never counted as an extra observation.
5. Measure 24 locations at a tangent-plane radius of 112 arcsec, spaced by 15° east of north from the predicted position on each visit. The offset follows the target track. For a fixed coordinate the test returns to the same sky locations as the detector rotates. Reject overlap with the target stamp, incomplete stamps, unsuitable masks, saturation and incompatible filters. Check the stored offset to 0.01 arcsec. Require every input exposure at the same offset and a matching local passband across the set. Use the target's observation weights at every retained location.
6. Report the median, 1.4826 × median absolute deviation, and count of comparison positions at least as bright. Contrast is the excess above the median divided by the larger of target uncertainty and local scatter. Control stamps may overlap one another, include real stars and share backgrounds. Contrast and position counts are descriptive. Neither supplies a false-alarm probability.

A group needs review when the fits disagree on crossing 3σ or differ by at least twice their larger uncertainty, either fit is at or below −3σ, the epoch scatter exceeds twice the field-adjusted error scale, a model or image warning remains, or fewer than eight comparison positions survive. A median sky offset at least as large as the larger of target error and sky scatter, scatter twice the target error, or a positive 3σ mean below three local scatter units also trigger review. The SOURCE bit marks a catalogue footprint and remains visible in the exposure record.

For a clean group below 3σ the conditional upper bound takes the largest of three values. Each fit contributes its positive part plus three times its uncertainty. The third uses the positive part of the primary flux less the sky median plus three times the larger of local scatter and primary uncertainty. This is a conservative diagnostic under constant flux and the stated error assumptions. It has no guaranteed confidence coverage. A positive mean that survives each deletion in both fits is a reason to examine the scene and independent data. Persistent contamination at the target position remains possible.

## Stress tests

Run `PYTHONPATH=. python3 scripts/validate_repeats.py --trials 1000 --seed 991153`. Each case generates four epochs with Gaussian noise in units of one image's standard error. The two fits deliberately share the same error. The sky test uses 24 simulated positions. These diagnostics exercise flux-level logic and do not simulate a complete optical system or selection function.

| Input, 1,000 trials each | Naive mean ≥ 3σ | Mean ≥ 3σ after error checks | Positive after both fits, sky and omissions |
| --- | ---: | ---: | ---: |
| Noise | 2 | 0 | 0 |
| Identical readings repeated four times in each epoch | 75 | 1 | 0 |
| One +9σ excursion | 926 | 0 | 0 |
| +2.5σ added across the field | 978 | 900 | 0 |
| +2.5σ bias affecting only the tested position | 985 | 916 | 650 |
| Constant source at +2σ per exposure | 853 | 732 | 374 |
| Constant source at +4σ per exposure | 1,000 | 999 | 970 |

The +2σ source had a mean signed estimate of 2.019. Averaging only individual measurements above 3σ gave 3.548 where such measurements existed. The fixed-position bias is especially important. Repetition cannot distinguish that bias from steady emission. Looking at many bands introduces additional opportunities for coincidences. No detection threshold is calibrated by these trials.

## Real cutout check

An initial 16-observation search at ICRS (150.1°, +2.2°) produced three repeat groups. In D1 near 0.792 µm, two visits gave 125.0 ± 28.1 µJy under the stated model. Removing the first epoch left S/N 3.14 in the primary fit and 2.81 in the local fit. The pair was marked for visit inspection. One of 23 nearby stacks reached at least that brightness. D4 and D5 yielded conditional limits of 127.5 and 167.4 µJy. For WISE 0855, three D6 visits near 4.97 µm gave a conditional bound of 548.5 µJy. The fixed fields at (359.98°, +28.4°) and (71.733°, −71.862°) had no compatible repeats at that budget. The estimates depend on the selected exposures, calibration and method version. The workbench recalculates them in a new analysis and keeps earlier records intact.

## Using the workbench

In **Investigation**, select **Repeated bands**, or choose **Measurements → Repeated bands**. A band opens with both sets of signed fluxes and per-visit error bars, including readings below the individual threshold. The dashed line and shaded interval show the primary mean and its guarded uncertainty. The shaded region vanishes if display filters hide an input. Clear filters to restore the saved estimate. In the table, inspect the visit IDs, weights and calibration in **Observations, weights and processing**. The band selection follows view links and the linked Measurements window.

**Play matched visits** advances only through this band's recorded exposures. Time direction, speed and the FITS range lock apply. **Compare pair** opens the closest matched wavelengths on the common sky grid. Any restrictions on difference imaging still apply. **Remove one epoch** shows what remains after omitting each complete epoch. Select its date to inspect the first omitted exposure.

**Show sky checks** places the retained comparison locations on the current image. The plot's ring is north up, east left. The sky map follows the current sky projection. Choose a ring point to locate the corresponding sightline. The readout gives its weighted mean and its individual flux on this visit. Blue indicates values above the local median, violet below. A hollow circle in the plot lacks a complete set of inputs. The same offset stays selected on previous and next visits. Choose **Band plot** to return, **Inspect image** for the local pixel fits or press Escape to leave this inspection.

## What happens if a pixel is left out

In `local_scene/3` each valid native pixel has its own joint leave-one-out flux and formal uncertainty. Omit one row of the whitened linear design. For a row with leverage h, whitened residual r and target row of the design pseudoinverse a, the flux correction is −a r / (1 − h) and the variance increment is a² / (1 − h). Direct refits with a background gradient, a neighbouring star, nonuniform weights and two excluded pixels check both expressions. The fraction of formal flux information lost is 1 − (σ / σ_without)². It measures precision and is independent of whether the pixel is an outlier. These diagnostics assume the same positions, templates, masks and independent input variances as the original fit.

In `signed_repeats/1.1-provisional` the saved alternate fit still uses the primary weights. A separate reference fit weights the local measurements by their own errors. For each usable pixel, replace just that exposure with its joint refit, recalculate weights within its epoch and between epochs, then recalculate disagreement and the common fractional error floor. The off-position and field scales stay fixed. No other exposure loses a pixel in the same test. The stored array `estimate.pixel_stress.exposures[].snr_by_pixel` matches the native stamp row order. The omission trials reuse nearly all their input pixels and must never be counted as independent experiments.

**Check pixels** identifies a crossing of the positive 3σ screen, a strongly negative excursion, a change of at least three original errors and 20% of the larger absolute flux, or a change of side under local weights alone. Existing model, field and whole-visit warnings retain priority. A two-epoch fit which loses one individual visit's precision while keeping combined support gets a note. Deleting a pixel can never manufacture an accepted source or a stronger limit. Missing tests are labelled unavailable. Older images with only the largest-change fit yield partial coverage when reanalysed. Rechecking stored numbers cannot recover unrecorded detector information.

### Checks on real and simulated images

The 48-exposure investigation at ICRS (150.1°, +2.2°) included two visits near 0.8105 µm. The local self-weighted mean was 128.54 ± 22.92 µJy (S/N 5.61). Omitting native zero-based pixel (29, 29) of `2025W17_4B_0043_2D1` increased the mean to 164.04 ± 56.04 µJy (S/N 2.93). The scatter factor rose from 1.00 to 2.01. This was the only one of 235 trials to cross below three. Inspect the second visit and independent images before attributing the light to an object. Across 288 measured exposures in eight directions there were 225 fitted stamps with 26,565 usable pixel tests and 6,787 one-at-a-time tests in 27 combined bands.

Run `PYTHONPATH=. python3 scripts/validate_pixel_stress.py --trials 500 --seed 120344`. These generated pairs share detector phases and noise between scenarios. Each pair has two independent images and a known Gaussian PSF. The test isolates the deletion screen by using the same nominal and local fits. The source brightness is fixed using the average formal error of the two renderings. A spike adds nine detector errors at the centre.

| Scenario | Passed visit omissions | Combined support lost | Large brightness shift only | Single visit precision note | No pixel warning |
|---|---:|---:|---:|---:|---:|
| Empty | 0 | 0 | 0 | 0 | 0 |
| 4σ per visit, PSF σ 0.80 px | 354 | 20 | 0 | 219 | 115 |
| 7σ per visit, PSF σ 0.80 px | 498 | 4 | 0 | 2 | 492 |
| 7σ per visit, PSF σ 0.46 px | 499 | 5 | 44 | 123 | 327 |
| 4σ plus one spike | 162 | 126 | 36 | 0 | 0 |
| No source, spike in both images | 480 | 480 | 0 | 0 | 0 |
| Unrelated 7σ light at the same position | 498 | 4 | 0 | 2 | 492 |

The 219 marginal precision cases motivated the advisory treatment. Even a real steady source can trigger a warning, especially with undersampling. Unrelated light with the exact same profile and position is indistinguishable in this test. These counts describe this simulation only.

### Inspecting a pixel and its visits

1. In **Investigation → Quick answer** use **Trace the pixel on the sky** for a flagged band. Alternatively open **Measurements → Repeated bands**, choose the wavelength and use **Trace pixel**. The same action works in the linked Measurements window. A filter hiding an input suppresses the combined plot until cleared.
2. The distribution counts one fit per omission. Height uses log(1 + count) so a single unusual outcome remains visible beside many similar results. The blue line marks the reference and the violet dot marks the inspected omission. The table gives the flux, uncertainty, χ², degrees of freedom and error scale on both sides of that operation.
3. The trace opens paused on **Pixel test**. Each cell shows the signed change of combined S/N when that native sample is removed. Hover for the actual S/N before and after. The marked pixel is the one behind the review reason. Compare **Observed**, **Model** and **Residual** without changing the image. The greatest flux shift and the largest change in combined S/N need not occur at the same location.
4. **Open pixel fits** shows the same pixel in the linked inspector. Point or use arrow keys to inspect another pixel. The fourth grid displays the change in the repeated band if a matching complete grid is available. Otherwise it displays the single local fit's response when recorded. Diamonds show threshold crossings. The readout includes the refitted uncertainty and the fraction of local flux information lost. The original measurements and masks are unchanged.
5. **Repeats → Open matched visits** returns to the observed epochs. Inspect the other visits and compare independent survey data. Do not remove a sample solely because doing so favours a preferred interpretation.
