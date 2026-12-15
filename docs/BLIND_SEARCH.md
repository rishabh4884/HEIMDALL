# Finding peaks independently of a target fit

A fit at a predicted location asks how much light the image allows there. A blind search asks where the detector would have reported a peak if the prediction had never been supplied. The two procedures share the same images and some of the same instrumental errors. They provide a consistency check, never a second independent observation.

## In the workbench

1. Open **Investigation** or **Deep Dive** on a saved image study and choose **Search saved images**. To restrict the comparison, open **Measurements → Repeated bands**, select the passband, then choose **Find peaks**. The preview verifies the files without launching a job. **Include field controls** adds injection and inverted-image tests.
2. Start the search. It runs on the worker. **Jobs** reconnects after reload and can open the result on the same images. **Objects → Saved fields** groups the immutable study with all its blind searches. Choose the name for the original measurements, **Trace on sky** for the full search, or expand the search count for the individual run IDs. A band-only result carries its band ID.
3. A dashed circle surrounds the expected position. A filled marker indicates an accepted peak. A cross marks a rejected fit. Use the slider, arrows or **Play** to step through real exposures. The date, detector, wavelength, grade, separation and relevant quality cut follow the active image. Esc pauses playback and a second Esc leaves the overlay. **Inspect** opens the exposure record.
4. **Offsets** widens the map. Select a nearby path on the sky or its paired bars in **Table**. The bars compare the fractions of shared epochs with peaks. The readout identifies the offset and the two denominators. **Centre** returns to the prediction.
5. **Table** opens a separate resizable browser window with the timeline, individual fits and offset comparison. A blocked pop-up opens the same data in the workbench. Selecting a row updates the map. Row filters never recalculate the experiment. The exposure detail shows both peak and fitted S/N, angular offsets, signed flux and uncertainty, masks, controls and the underlying record. Expand the recovery summary for the Wilson intervals and negative-image counts.
6. Use **Repeated bands**, **Test recovery**, **Survey history** or **Follow-up tests** as offered by the evidence. Inspect each test's coverage and assumptions. **JSON** exports the compact map. **Copy link** includes the run, original version, camera, selected image and offset. The same saved files are required on the receiving server.

## Repeating the experiment

Use an immutable investigation ID from the target history. Replace the example ID with one on your machine.

```sh
python3 -m heimdall target search-images tinv:COORD-150.10000+2.20000:ae6f8759 --dry-run
python3 -m heimdall target search-images tinv:COORD-150.10000+2.20000:ae6f8759 --band-id RPT:D1:001 --validate
```

- The default uses every successfully saved product. A band ID restricts the search to the exposures in that saved repeated band. Membership already depends on the earlier analysis. The cutout and its central area are selected in advance, so this is not a survey of randomly sampled sky.
- The preview checks bytes locally. It lists missing or changed products, missing calibration records and any matching search already saved. A detector with no separate calibration record may still have a profile embedded in the FITS file. Read the recorded profile source per image.
- Execution verifies the original files and any recorded calibration checksums in a private staging area. It checks exposure IDs and detector numbers against the FITS headers and rejects synthetic/real origin conflicts. A missing image aborts the request. The pipeline can exclude a verified image for scientific reasons. Those exclusions remain visible.
- The pipeline sees the field, images, calibration and available cached context. It never receives the predicted track, forced fluxes or target identity. Only after extraction, association, controls and ranking do we compare peaks to positions.
- Use `--validate` for the blind pipeline's field controls, including artificial-source recovery and inverted images. The experiment may have too few eligible positions for a useful completeness estimate. Add `--json` to retain all measurements and rejection records.
- Each execution saves a separate run. The parent, its latest pointer, and its verdict stay intact. Use `python3 -m heimdall reproduce RUN_ID` for a fresh comparison of scientific results. Keep the parent, image cache, calibration files and catalogue cache together. Catalogue updates can affect context and ranking.

The workbench uses `POST /api/v1/investigations/{version}/blind-search`. Set `preview` to true for verification only. Optional inputs are `band_id` and `run_validation`. Send the returned `request.source_hash` as `source_hash` on submission to reject changed selections. The server returns a saved run or a durable job. Poll `GET /api/v1/jobs/{job_id}` for progress and use `GET /api/v1/runs/{run_id}` for the complete record. The job works offline with a running worker. Inputs cannot name a file, set the threshold or override the track.

### Compact review data

`GET /api/v1/runs/{run_id}/peak-map` verifies the saved search and returns the predicted positions, gate sizes, accepted and rejected peaks, shared offset paths, image checksums, checks of Solar System objects, and any injection and inversion measurements. Each displacement is east and north on the local tangent plane in arcseconds. The map keeps the nearest peak per offset and every peak inside the target gate. Use the full run for other positions. Opening a saved map needs no retrieval or detector job.

`pinned_blind_search/2` includes an additional digest of the image detection records, rejected fits, origin, Solar System matches and relevant control measurements. It excludes changing validation registry dates. Replaying a v1 search preserves its earlier fingerprint. Its rejection and recovery details lack the additional integrity check. A new search uses v2. The map's own hash covers the returned projection before adding `map_hash`. These local consistency checks cannot authenticate a file from an untrusted publisher.

## Reading a coincidence

The centre pixel must be in the exact search mask, the parent position measured and free of a saturation warning. The search radius is one local pixel plus three times the square root of the largest eigenvalue of the predicted position covariance in arcseconds squared. We omit unusable covariance and radii above 2.5 pixels or 28 arcseconds. This is a geometric gate, not a calibrated probability.

| Result | Interpretation | Next check |
|---|---|---|
| Nearby peak | One accepted peak inside the gate | Inspect the separation, fit quality and possible neighbours |
| Multiple | More than one accepted peak | Check the image and source associations separately |
| Rejected only | Peaks exist but failed the detector's quality rules | Inspect the flags before using their positions |
| No peak | The detector accepted none there | Review the signed flux, sensitivity and repeated visits |
| Excluded | The prediction could not be fairly tested | Inspect coverage, mask, saturation or position uncertainty |

A ring of 24 displaced paths follows the expected position at 112 arcseconds. Each path uses only the same images on which both centres are searchable and the local wavelength estimates meet the pipeline's passband tolerance with a common calibration type. For each path, count epochs containing an accepted peak on each side. Only comparisons spanning at least two shared epochs enter the repeated count. Multiple frames in the same epoch count once. The image sets may differ by offset. Source clustering, overlapping stamps, correlated noise and real sky objects invalidate an independent-trials interpretation. A tie at zero is uninformative.

## Real field exercise

The first pass used 384 archived SPHEREx images over five named directions, three other coordinates and eight independently drawn directions from the [held-out field evaluation](ML_DECISION.md). It tested 321 centre positions, excluding 62 with saturation risk and one masked or edge position. There were 62 images with an accepted nearby peak across 16 of 135 searchable field epochs. One more image contained only a rejected peak. These are counts for this particular selection. There are no truth labels for a sensitivity or false-alarm estimate. Cached Gaia context was available in all 16 fields. Some Solar System checks lacked cached replies.

| Direction | Accepted / searchable images | Epochs with peaks / tested | Interpretation |
|---|---:|---:|---|
| Epsilon Indi B | 41 / 42 | 9 / 9 | Six more images at saturation risk. One nearby fit failed the masked-fraction cut |
| WISE 0855 | 18 / 45 | 5 / 5 | Three at saturation risk. One of 24 offset paths reached its matched epoch count |
| 150.1°, +2.2° | 3 / 47 | 2 / 6 | Peaks at 1.1762, 1.1121 and 1.0455 µm |
| Ten remaining coordinate fields | 0 / 187 | 0 / 115 | No accepted nearby peaks in this sample |
| Three other named directions | 0 / 0 | 0 / 0 | All 48 positions excluded for saturation risk |

A separate check on the 0.8105 µm group at 150.1°, +2.2° found no accepted peak at either visit. Of 40 requested artificial sources only five could be placed using the isolation rules and three were recovered. There is no 90% completeness threshold. The three peaks elsewhere in wavelength cannot stand in for detections in this band. None of these searches changes the parent measurement or its single-pixel sensitivity warning.

## Solar System follow-up

Missing ephemerides are a separate question from missing peaks. The blind pipeline checks short-baseline movers, linked tracks and transient candidates. It does not submit every repeated source to JPL. A stationary association alone never rules out a Solar System origin. Check both the number of relevant queries and the number that completed.

The default image search runs offline. `--fill-solar` explicitly permits the command to request missing predictions from [NASA JPL SB Ident](https://ssd-api.jpl.nasa.gov/doc/sb_ident.html) for real images. From an existing search, `POST /api/v1/runs/{run_id}/ephemerides` with an empty object queues a separate run on the same image set. The worker derives the observation times, spacecraft state and sky geometry from the original FITS files. Only the small-body service can go online. It sends observation geometry to JPL and keeps images, target fits and user notes local. Please follow [JPL's single-request policy](https://ssd-api.jpl.nasa.gov/doc/index.php). The worker issues requests sequentially and uses saved replies when available.

The field radius encloses the half-diagonal of the cutout plus a 0.01° margin and each detection's positional tolerance. A circular radius `r` at declination `δ` needs a right-ascension half-width of `asin(sin(r)/cos(δ))`. Widths include the sky centre's wire-format rounding and round outwards. A field reaching a pole, an unusable observer position or a missing time leaves the check incomplete.

Only verified second-pass numerical predictions count. Malformed payloads, changed API versions, duplicate identifiers and count discrepancies cannot establish an empty field. A matching prediction in two detectors at the same time provides one exposure. An ambiguous assignment or a body that explains only part of a track stays unresolved. A negative result applies to the supplied visual magnitude limit (default V = 21) and excludes objects without magnitude parameters from the test. This can miss very red or optically faint bodies.

The saved search records a SHA-256 digest per reply and includes query parameters, completion states, catalogue stars and reply digests in the comparison fingerprint. A fresh online check can change the interpretation while leaving all image measurements intact. The original search remains available.

The local verification set covers 16 full searches plus one repeated-band subset. All 35 requested JPL checks completed after retrying three failed requests. None returned a matching predicted object within the stated limits. Searches with no eligible requests add no evidence about moving objects. All 17 saved runs reproduced offline from the original images, calibration and cached replies.

## Crowded fields

If isolated placements run out, use the [Signal test](CONTRAST_RESPONSE.md) to examine how a simulated point source responds in the field as recorded. Compare the original background with a local plane and inspect individual detector pixels. This cannot replace the end-to-end isolation and recovery checks.
