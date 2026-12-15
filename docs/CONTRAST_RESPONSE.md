# Signal test on saved detector images

A field can be too crowded to place an **isolated** test star. The useful next step is to keep the neighbours in the image, insert one simulated point source at a known position and inspect the response. This measures sensitivity to *forming a peak*. The independent blind search still determines whether the fit survived centroiding, deblending and quality controls.

## How to repeat a test

1. Open **Objects → Saved fields**, choose **Trace on sky** and select an exposure. Alternatively choose **Investigation → Blind peaks** on the original version. If no search exists, use **Search saved images** first.
2. Select **Signal test ↗** on the sky or in the linked table. The resizable window follows the current image. Browsers that block new windows show the same controls in the workbench.
3. Move **Added flux** through the recorded sky and seven simulated levels. **Zero** compares the unmodified score grids. **Sweep flux** plays once. Select a recovery-plot column to jump to a level. Select a filter row to change the score displayed.
4. Use **Position** to move between the target and the 24 offset paths. An occupied site cannot count a second time. **Test an offset** picks a position that started free of qualifying peaks. Hover either grid, or focus it and use the arrow keys. Home returns to the middle cell. A box on the aligned FITS layer marks the same pixel and reports its original surface brightness.
5. The cross marks the subpixel input and the dashed circle shows the match radius. A solid ring marks the strongest qualifying peak. The filter score grids have detector orientation. The celestial map retains its own rotation. Use **Exposure table** for the corresponding real fits, **Repeated bands** for comparable wavelengths or **Survey history** to check independent data.
6. Changing exposure cancels the flux sweep. During sky playback, pause on a frame to run the experiment. **JSON** exports the results and grids for all positions, including reasons for omissions.

Run a [saved-image search](BLIND_SEARCH.md). Use the run identifier and one observation identifier in that search.

```sh
python3 -m heimdall target contrast RUN_ID --obs-id OBS_ID --json
PYTHONPATH=. python3 scripts/validate_contrast.py RUN_ID [ANOTHER_RUN_ID ...]
```

The first command and `GET /api/v1/runs/{run_id}/contrast?obs_id={obs_id}` check the search, version, image list, configuration, exact window, PSF kind and SHA-256 of the original exposure and calibration. Both work offline. Nothing is added to the original FITS file, saved search, measured flux or follow-up jobs. The compact CLI view omits site details and map grids. The response hash covers the returned experiment before any CLI display filtering.

The second command compares full searches with distinct directions and non-overlapping products. It uses only local real data. Keep one full run per independent sky field. The script can reject duplicate field IDs or identical products but does not infer physical independence from sky separation.

## Reading the experiment

- **Field** applies the scan PSF to the residual after the original background estimate.
- **Local plane** fits a local constant and two slopes together with a point source. A slope can imitate a source. Fitting the slope can also cost real signal.
- **Both** requires a field maximum that also clears the plane threshold at that exact cell. A nearby maximum cannot substitute. The plane need not peak there.
- **Field scatter** divides the plane score by the larger of one or 1.4826 times its median absolute deviation over supported cells. It is unavailable below 100 cells. Structure as well as errors can inflate this scale.

Scores have a sign. Each arm uses identical valid cells. Inverse variances and mask weights come from the saved exposure. For PSF vector P, plane columns X and weights W, the local template is `q = P − X (Xᵀ W X)⁻¹ Xᵀ W P`. Its score on pixel values d is `qᵀ W d / √(qᵀ W q)`. The field arm substitutes P and the residual. The centre must have positive weight. At least 20 cells, half the footprint window, the configured PSF core fraction and edge margin, a well-conditioned plane and at least 1% residual template power are required. Saturation, inadequate coverage or an unsupported centre can withhold the entire test.

The flux scale is the target's nominal PSF-only uncertainty, using its actual pixel phase, local solid angle and weighted profile. For a given exposure every offset receives the **same added flux in µJy** at each of seven levels. An injection of 7 times that uncertainty need not have score 7. Each point source is rendered at the true subpixel site. The model, mask, variance, background estimate and field spread are held fixed. The grid includes a zero-addition view. Its per-µJy response is linear under these assumptions. The small grids use detector coordinates with x increasing right and y increasing up. Null cells lack support. The optional peak cell index is zero-based, flattened from the lower left, with a first entry for the recorded sky followed by the seven added fluxes.

A recovery needs a new local maximum within 1.5 native pixels, above or equal to the configured threshold in its 3 by 3 neighbourhood and with positive response to the added flux. Neighbouring pixels can occlude the injected star. Existing peaks cannot count again. The common denominator excludes positions already occupied under **any** tested filter. The target itself is kept separate. The experiment reuses the wavelength-compatible nearby sky positions from the saved search. No change in the sign of a local maximum implies an independently identified source.

## Real-image comparison

An offline replay used 384 unique SPHEREx exposures in 16 directions. Saturation risk excluded 62, a mask or edge excluded one, and four did not support both filters at the centre. The remaining 317 images in 13 fields contributed 6,313 shared offset positions. All 128 eligible images with zero isolated placements had at least one shared offset here. The other 31 images without isolated placements were ineligible for this comparison.

| Score or requirement | Positive maxima | Negative maxima | At 3× | 5× | 7× | 10× | 15× | 25× | 50× |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Field | 15,949 | 1,544 | 1,115 | 3,096 | 5,138 | 5,806 | 5,996 | 6,143 | 6,245 |
| Local plane | 12,122 | 5,267 | 888 | 2,319 | 4,534 | 5,653 | 5,984 | 6,148 | 6,241 |
| Both | 11,944 | 932 | 872 | 2,263 | 4,473 | 5,621 | 5,961 | 6,141 | 6,245 |
| Field scatter | 6,712 | 141 | 730 | 1,206 | 2,848 | 4,495 | 5,342 | 5,961 | 6,186 |

The first two counts use all supported detector cells of the real cutouts, once in each sign. Each flux column counts recovered simulated peaks out of 6,313. The denominators and processing differ from the pipeline's end-to-end inverted-image trials. Requiring both scores reduced negative peaks by 1.93 per image and reduced recovery by 10.53 percentage points at 7×. Resampling 13 whole fields 10,000 times with seed 184103 gave percentile ranges of −3.62 to −0.56 per image and −16.28 to −6.33 percentage points. These exploratory ranges describe the sampled fields. They do not establish population coverage.

### Independent repetition

On the [12 reserved directions](RECOVERY_FORECAST.md), the direct experiments covered 134 of 144 images with 2,569 shared placements. All 70 images without an isolated placement had usable nearby controls. The field filter recovered 1,838 placements at seven times the local target noise. Requiring the additional local-plane response recovered 1,411. The paired cut removed 58 of 989 negative peaks and cost 16.62 percentage points of recovery at this brightness. The field-resampled 95% interval for the recovery change ran from −20.78 to −12.75 points. These are negative-image diagnostics, not measured contamination rates. The original detection policy stays unchanged. The forecast benchmark imposes additional feature and support checks, which explains its smaller denominator.

### Boundaries

A missing response can indicate masking, a bright neighbour, background uncertainty, pixel phase or insufficient flux. Inspect the position in an independent exposure and inspect the exact passband before comparing epochs. A score is neither a calibrated detection probability nor a limiting magnitude. Peaks, levels and neighbouring positions share sky structure. Inverted maxima include artefacts from fitting the sky around bright neighbours. The experiment models no extra shot noise, detector nonlinearity, new saturation, PSF mismatch or feedback into the background model. The response alone cannot promote, veto or identify a candidate.

For context see [matched filters in astronomical images](https://arxiv.org/abs/1512.06872) and [DECaPS2 injection tests in crowded fields](https://arxiv.org/abs/2206.11909). The experiment above is a bounded local diagnostic. Its numbers come from the HEIMDALL replay.
