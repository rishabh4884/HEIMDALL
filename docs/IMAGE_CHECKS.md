# Image fits and limits

The primary SPHEREx reading is still the signed fixed-position flux. New investigations save a second fit in `measurements[].local_scene`. Every reported variant uses the **same image**. None is a new visit or an independent vote. A recheck of an older record can screen its stored readings, but cannot reconstruct missing pixels from the numbers. Run the image investigation to fit those pixels.

## What the image tests measure

The default 11 × 11 stamp uses native detector coordinates and the original masking, per-pixel variance and PSF. Data shown are surface brightness after the main background subtraction, in MJy/sr. The lower left is the first stored pixel. The inspector flips rows for display. Excluded pixels are null. Pixel values in the display arrays are rounded to six decimals after the calculations. The image geometry, source coordinates, bit masks and full-precision estimates remain in the record.

The local model includes the requested position, the Gaia sources inside the recorded stamp radius and a plane (level and two slopes). It fits signed amplitudes with weighted least squares via a scaled singular value decomposition. The sky plane absorbs a residual common background. A comparison fit includes only the target and plane. A Gaia position supplies a spatial template and no prior on infrared flux. Objects absent from Gaia, extended structure, proper-motion errors and PSF mismatch can still bias the answer. A missing catalogue must be read as unknown coverage. The method is a HEIMDALL diagnostic. The [SPHEREx Explanatory Supplement](https://irsa.ipac.caltech.edu/data/SPHEREx/docs/SPHEREx_Expsupp.pdf#page=44) describes the mission's photometry, quality flags and model assumptions.

The fit requires at least 12 residual degrees of freedom. More than eight neighbours, a scaled condition number of at least 100,000 or a component constrained by only one pixel prevents a solution. A fitted target–neighbour amplitude correlation of magnitude ≥ 0.95 is treated as degeneracy. All uncertainties are conditional on the templates, positions and independent variance estimates.

Additional tests have distinct purposes.

* **Pixel influence** uses the leverage of every unmasked pixel to predict the change from removing it. The inspector shows the largest absolute change, flux and uncertainty after removal, and the residual against the prediction without that pixel. Selection of the largest change makes it unsuitable for a single-trial probability.
* **Shape** adds the difference between the PSF and a slightly broader template as a nuisance parameter. The broad template transfers 5% of each pixel to each axial neighbour, with zero outside the stamp. The residual projection is orthogonal to fitted source and sky columns. The alternate flux includes the added covariance. The shape term can absorb structure unrelated to the PSF.
* **Sensitivity** compares the broader templates and four 0.25-pixel pointing offsets. For a field with neighbours it also shifts the neighbours alone. This gives five or nine perturbations. The range has no confidence level.
* **Neighbour alignment** lets one bright neighbour move while the target stays fixed. The strongest neighbour must reach S/N 10 both before and after allowing motion. The solver refits all amplitudes and sky terms for each trial position. A solution outside 0.75 pixels, a poorly determined source or failed convergence gives no flux. The local covariance includes two position derivatives. Catalogue identity and target astrometry are unchanged.
* **Surrounding sky** uses up to 24 non-overlapping stamps on a 5 × 5 grid centred on the target. Every test uses its original subpixel phase and the same signal estimator as the primary reading. Edges, masks, saturation and band mismatches have explicit exclusions. With at least 12 matches, HEIMDALL reports the median signed S/N and 1.4826 times its median absolute deviation. Real sources may occupy the grid. These values are background diagnostics, with no calibrated false-alarm rate.

## How an unstable fit is handled

The signed primary reading stays in the measurement table. The alternative never replaces it. The following are provisional quality screens for this instrument.

* Withhold a brightness reading from both ordinary limits and variability tests for S/N ≤ −5 in either primary or local fit, an unresolved blend, or a model shift of at least three times the larger formal error and at least 20% of the larger absolute flux. A neighbour fit that moves a reading from ≥ 3σ to below 3σ by at least one error also triggers review.
* A pixel correction must move the estimate by at least three formal errors and have an absolute prediction residual of at least four errors to trigger a warning. Withhold when the reading was below 3σ or the deletion puts it below that threshold.
* For a reading below 3σ, withhold a limit if either fit has reduced χ² ≥ 5, the local sky cannot be separated, the surrounding median S/N has magnitude ≥ 2 or the surrounding scatter reaches 2. A surviving upper limit is max(0, signed flux) + 3 × formal error. It does not measure source recovery or completeness.
* Other warnings, including shape and pointing sensitivity, remain visible. Bright sources can show large departures in formal-error units for small fractional differences. Each test can overreact to crowded or correlated pixels. Check the residuals and independent visits before interpreting a trend.

## Numerical evaluation

Run `PYTHONPATH=. python3 scripts/validate_scene.py --trials 1000 --seed 509753`. These are generated stars with Gaussian PSFs, random pixel phases, 6% missing pixels, white noise unless specified, and a range of target and neighbour strengths. The comparison uses a single fixed template on the same pixels, without a local plane. Units are simulated amplitudes. No mission calibration is implied.

| 1,000 trials each | Median absolute error, single / local | Local errors beyond 3 formal σ | With free shape term | With fitted neighbour position |
| --- | ---: | ---: | ---: | ---: |
| Isolated | 2.04 / 1.99 | 4 | 3 | — |
| Sky gradient | 11.78 / 2.09 | 2 | 4 | — |
| Bright neighbour at the right location | 44.68 / 2.18 | 2 | 4 | 1 of 1,000 |
| Neighbour position perturbed | 42.16 / 8.66 | 485 | 654 | 2 of 987, 13 withheld |
| PSF width underestimated by 15% | 9.52 / 5.52 | 310 | 8 | — |
| Correlated noise | 10.40 / 2.64 | 17 | 22 | — |

The shape and position fits fail in different ways. Low reduced χ² alone missed large width-induced errors. Under correlated noise the standard deviation of the local flux error in formal σ was 1.27. The controls cannot certify a measurement. Independent calibration across survey images is still needed.

## Workbench

Open **Investigation → Image checks**. Select an exposure to compare **Observed**, **Local model** and **Residual**. The first two panels share a signed asinh stretch. The third shows the pixel residual divided by its supplied standard deviation and clips the colour at ±5. Purple means negative, pale blue means positive and crossed pixels were excluded. The dashed circle marks the requested position. Point, tap or use arrow keys on an image to move the shared crosshair. The readout retains the numeric value even outside the colour range. **Most influential pixel** selects the pixel with the largest estimated impact when removed.

**Open linked window** keeps all three panels beside the sky. Selecting another exposure there sets the main time and spectral plane. The window follows selection, filters, playback and target changes. If the browser blocks the window the same tools remain docked. Observations without a saved fit show the reason when available. Older saved records remain unchanged.

## Native sky layer

`GET /api/v1/evidence/sky-image?sha256=…` reopens a local science product after checking its SHA-256. Optional zero-based FITS pixel coordinates `x` and `y` centre a bounded cutout. At most 256 × 256 native pixels are returned. The display uses a row-major little-endian float32 surface brightness array in MJy/sr and a separate byte mask for usable, masked and missing values. Both are Base64 encoded. Row zero is the bottom detector row of the cutout. Values in missing pixels must be ignored. A crop retains its start pixel within the ingested image.

A 17 × 17 mesh of WCS positions covers the detector edges. The canvas fits the mapping into the current sky projection and back-projects all 289 sampled coordinates. If a sample departs by more than 0.08 native pixel, a projection is singular, or a position is non-finite, the overlay is withheld. These checks bound the sampled display error only. They cannot verify the underlying astrometry or exclude a distortion between mesh points.

Selecting an observation or a visit shows the verified exposure at its sky position over the survey background. A dashed outline marks its edge. **Frame** centres the image. **Mask** shows flagged pixels in violet. Missing pixels stay opaque and never borrow values from the background. A pointer over the exposure gives native pixel coordinates, the brightness in MJy/sr and mask state. Moving the crosshair in any of the three pixel panels outlines that detector pixel on the sky.

**Hold range** keeps the current display stretch when changing visits in a record. Read its limits in the control's tooltip. The detector, wavelength, UTC instant and observation ID belong to the displayed image. **Mosaic λ** refers to the separate background. **Mosaic** or a change of survey plane returns to that view. Use **FITS** to bring the recorded image back. **Time** preloads one local visit ahead. The position, wavelength and data quality can all change between exposures. A visual difference alone cannot establish a change in the source.

A local display check at a 0.1° field of view covered 116 measured SPHEREx cutouts in eight directions including RA wrap and high declination. The worst sampled departure was under 0.009 native pixel. The test covered these cutouts and this projection only.

## Trace a finding on the sky

Open **Deep Dive** with a saved target or coordinate investigation. Select a row under **Across visits** or **Flagged for review**, or drag it out onto the sky. You can also open an inspection with reference stars. A marker identifies the recorded position. **Trace evidence** appears when the record supports at least one additional step.

- **Position** uses the stored prediction or requested coordinate. Only the camera interpolates. There are no simulated intermediate observations.
- **Observed** and **Model** use the same brightness range. Inside the outline, the first shows background-subtracted fit samples and the second shows the local model on that exact detector grid. The surrounding FITS image has its own display stretch. Hatching excludes invalid samples.
- **Residual** places observed minus fitted brightness on the same grid. Blue is positive and violet negative, clipped visually at ±5 formal pixel errors. A marker identifies the pixel with the greatest absolute effect on fitted flux when removed. The size of that effect in original flux errors is different from the pixel residual. A large change alone does not establish a detector fault.
- **Star** steps locate available Gaia comparison stars. **Repeats** opens the band with its original visits. **Gap** points to the predicted endpoint and offers an explicit two-image comparison. A marker over another position does not change the date or passband of the displayed exposure.

**Pause** or move the sky to take control. Choose a named step for a static view, **Open pixel fits** to inspect individual samples in a linked window, or **Return** to restore the previous camera. Escape pauses playback and a second press returns. With reduced motion, steps start paused and realign immediately. Choosing **Mosaic**, **Frame** or a new observation clears the fitted overlay. If the product is absent, mismatched, outside the cutout or fails alignment, read the saved values without a projected stamp. Tracing replays saved evidence locally and never submits a new analysis.
