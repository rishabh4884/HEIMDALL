# Independent infrared survey history

A SPHEREx measurement, a catalogue entry and a simulated source answer different questions. This tool shows the available information from each survey without adding it to a SPHEREx detection score or altering the saved investigation.

## Use

Open **Survey history** from the sky or **Check other surveys** from an investigation. The linked window follows the active version or field. Use **Use map centre** to freeze an arbitrary direction, then **Return to selection** to resume. Browsing reads local records only. **Collect survey data** explicitly requests missing catalogues.

- **Frame positions** fits the observations across the field, including proper motion. A blue dot marks a real NEOWISE exposure chosen closest to the W2 visit median, falling back to W1. An open circle marks the first excluded exposure when neither band passed. When the expected and measured positions are visibly separated, a cross and dashed segment show the offset. A diamond marks the 2MASS entry. The underlying mosaic is still SPHEREx.
- Select a point, use arrow keys or drag the time slider. **Play** advances one observed visit per step. Horizontal spacing on the plot shows elapsed time. A hollow point on the *plot* means a sparse median. A cross on the plot means there is no retained magnitude for that visit and band. When neither band has any usable measurements the bars show matched frame counts instead.
- Open **Individual exposures and exclusions** to inspect the exact frame, date and flags. The comparison section links the endpoints of the largest scaled change in each band. **Export record** saves the full analysis as JSON.
- Numbered squares mark separate nearby locations. Pick one, then **Open selected position** to inspect its own history or **Investigate in SPHEREx** to open its coverage and analysis controls. Changing the selection starts no survey download.

## Command line and API

- Run `python3 -m heimdall survey-history --target NASA-02` for a saved target, or `python3 -m heimdall survey-history --ra 150.1 --dec 2.2` for an arbitrary fixed ICRS position. Add `--json` for matched exposures, quality flags, query URLs, hashes, dates and decisions.
- `GET /api/v1/survey-history?version=tinv:...` or `?ra=150.1&dec=2.2` reads local status only. Use a URL encoder for a version with a positive declination. Send the same fields as JSON to `POST /api/v1/survey-history` to collect. A 202 response means collection started. Poll GET until the terminal response. The API uses the same optional bearer token as the workbench.
- At most two positions collect at once, with one archive request per catalogue at a time. Each request has a 65-second maximum socket timeout, the configured timeout if lower, a 6 MiB response limit and a 16,000-row ceiling. An oversized or truncated table cannot become a partial scientific sample. An interrupted collection can be restarted. This background operation runs in the API process independently of the SPHEREx worker.
- Successful tables are cached as raw responses with SHA-256 checksums. The per-method result is stored in the local state directory under `survey-history`. Its identity includes the saved version or the exact coordinates and the propagation model. A partial result can be retried without re-fetching successful tables. Offline mode reads the same cache. A service failure and a completed search with no positional match are distinct states.

## Association and interpretation

The [IRSA Gator interface](https://irsa.ipac.caltech.edu/docs/howto/gator_prog_interface.html) supplies the [2MASS Point Source Catalog](https://www.ipac.caltech.edu/2mass/releases/allsky/doc/ancillary/pscformat.html) and [NEOWISE single exposures](https://wise2.ipac.caltech.edu/docs/release/neowise/expsup/sec2_1a.html). Consult the [NEOWISE quality guidance](https://wise2.ipac.caltech.edu/docs/release/neowise/expsup/sec2_3.html) for image artefacts, source selection and reliability. Thresholds below are HEIMDALL screening choices.

- For a saved resolved target, propagate proper motion as a tangent vector on the unit sphere. Apply annual parallax when at least 1 mas is recorded, using the built-in Earth ephemeris. The calculation assumes zero radial velocity, neglects perspective acceleration and uses a geocentric observer. The positional tolerance is fixed. It is not a probability computed from the catalogue covariance. Large errors, orbital motion and unresolved companions can cause a missed or wrong counterpart. An ambiguous association remains explicitly labelled. A coordinate without measured motion uses a fixed direction.
- Centre each cone on the midpoint of the search epoch envelope. Allow for proper motion and parallax over MJD 50500–52700 for 2MASS and 56600–60600 for NEOWISE plus a 10″ margin. Reject a required radius above 90″. Fixed positions use a 30″ NEOWISE cone to find surrounding sources. These limits control the query only. Per-frame match radii are 1.5″ and 2.5″ respectively. Additional candidates inside 3″ or 5.5″ of the predicted position veto photometry for the matching catalogue entry or frameset.
- Retain quality flags as strings. Accept only A/B photometry with finite magnitudes and positive uncertainties. Reject upper limits, missing values, artefact and blend flags independently for each band. For 2MASS require read flag 1 or 2, blend flag 1, no extended-source contamination and no minor-planet association. Convert measurement JD to MJD by subtracting 2400000.5. J minus Ks is reported only for accepted measurements in the same entry. Its propagated uncertainty assumes independent errors.
- NEOWISE also requires positive frame quality, image quality and SAA separation, no Moon mask, one fitted component, no active deblend, S/N ≥ 5, zero saturated fraction and a positive reduced fit chi-square ≤ 3. A rejected frame remains inspectable. Counts by reason can overlap. Archive selection is biased towards detected states. A missing measurement cannot constrain the lowest possible flux.
- Separately list up to eight other compact positions outside the target path. Group quality-screened NEOWISE entries within 1.2″ of a local median centre. Require at least eight distinct frames over at least three visits. Suppress overlapping centres. These are locations for a new investigation. They are neither assigned to the selected source nor assumed to be stable calibration stars. Motion can smear these groups and the screen can miss faint, crowded or moving objects.

## Visit screen

Group matched frames into visits when consecutive times are at most five days apart. Retain empty and sparse visits. For each band separately, require at least three accepted frames in a visit and three eligible visits. Rank within-band pairs by the absolute difference in median Vega magnitude divided by the quadrature sum of the two visit scales.

The scale is the larger of 0.03 mag and `1.2533 × max(1.4826 × MAD, median quoted error) / √N`. The floor guards against overinterpreting very small formal errors. It is a heuristic. Review pairs with at least 0.10 mag difference, a score ≥ 5 and a two-sided Gaussian reference tail times all tested pairs ≤ 0.01. Withhold screening above 12,000 pairs. A two-band flag requires the same two visits and the same direction of change. Common calibration, source confusion and scan direction can affect both channels. No claim of physical variability follows from this ranking.

## Live verification on 13 December 2026

Counts below are from public IRSA catalogue responses, with the same screening parameters on all eight positions. W1 and W2 share exposures. Counts must not be added to estimate the number of independent frames. This exercise checks operation and failure handling. It cannot estimate population accuracy.

| Saved object or fixed RA, Dec (°) | 2MASS result | NEOWISE positional frames | W1 / W2 accepted | W1 / W2 eligible visits | Nearby positions |
|---|---|---:|---:|---:|---:|
| Barnard’s Star | usable | 285 | 0 / 0 | 0 / 0 | 2 |
| Epsilon Indi B | usable | 334 | 67 / 223 | 10 / 21 | 1 |
| WISE 0855−0714, ambiguous reference | no match | 250 | 1 / 182 | 0 / 20 | 3 |
| RW Aurigae | usable | 235 | 0 / 0 | 0 / 0 | 0 |
| R Draconis | quality limited | 647 | 0 / 0 | 0 / 0 | 0 |
| 150.1, 2.2 | no match | 8 | 1 / 0 | 0 / 0 | 4 |
| 359.98, 28.4 | no match | 1 | 0 / 0 | 0 / 0 | 1 |
| 71.733, −71.862 | no match | 2 | 0 / 0 | 0 / 0 | 6 |

Neither screenable trajectory crossed the change threshold. The others had insufficient usable visits. A first request for Barnard’s Star failed at the archive. A retry completed it and reused the other responses. Tests cover empty and malformed tables, missing uncertainties, artefacts, saturation, competing counterparts, the RA seam and near-pole geometry, injected changes and individual outliers, offline cache integrity and concurrent requests.
