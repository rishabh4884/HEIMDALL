# Independent optical checks with ZTF DR24

A periodic pattern can be convincing in one telescope's observations and fail when measured from the ground. This tool gives the proposed period a separate test. It also works at any fixed position without a Gaia record. Results are kept apart from SPHEREx detections, motion fits, validation counts and target claims.

## Run a check

Open **Survey history** on the sky and choose **ZTF DR24 · Ground** for the active position. For a second telescope's test of a Gaia period, open **Gaia DR3 · Optical**, select a source, load its transits and choose **Check this star in ZTF**. Opening the companion reads local results. **Collect ZTF measurements** requests missing public data. Changing the sky investigation clears the previous record and sky marker.

Pick a filter and object from the menu. Select a dot, scrub the night slider, type a date or jump to the brightest and faintest retained nights. **Locate on sky** frames the actual exposure (ring) and expected position (+). A nightly median can combine multiple exposures. The default marker is the exposure closest to that median. Use the exposure selector for the others. Changing the phase display only refolds the same nights.

Select a year to compare measured deviations with predictions from the other years. Inspect phase coverage and the ZTF sampling window before interpreting agreement. The position plot points east to the left. Select a hollow point or a rejection reason to examine excluded rows. **Find selection** returns the table to the active exposure. **Record ↓** exports the entire JSON, including rows outside the current filter.

For a position in degrees, use `python3 -m heimdall ground-history --ra 150.1 --dec 2.2`. For a saved field use `--version tinv:…` or `--target` with a saved target ID. All three history commands use the same field options. To test a particular Gaia source, select its exact ID from the [Gaia history](OPTICAL_HISTORY.md) and keep the same field and search radius throughout.

```sh
python3 -m heimdall optical-history --target NASA-05 --radius 3
python3 -m heimdall optical-history --target NASA-05 --radius 3 --source-id 1648328016354496384
python3 -m heimdall ground-history --target NASA-05 --radius 3 --source-id 1648328016354496384 --json
```

The example requires a saved R Dra investigation. Bright objects can saturate. The user can always inspect why measurements were excluded. For a busy archive, `--long-wait` allows one light curve read with a 420-second socket timeout. This option is also available after an interrupted download in the workbench or via `"long_wait": true` in the POST body. It leaves other surveys and the result identity unchanged. `HEIMDALL_OFFLINE=1` uses saved records and locally verified tables only.

The API uses `/api/v1/ground-history`. GET reads local state. POST starts a bounded background collection. Supply either `version` or `ra` and `dec`. Optional `source_id` is the **string** ID of a locally saved Gaia series in that field. The optional `radius` of 3 or 12 arcmin identifies the Gaia field. It does not set the ZTF match radius. Poll with the same GET parameters. Each completed JSON record includes the original selection, query URLs, archive checksums, source and Gaia record hashes where available, raw measurement columns, exclusions, nights and diagnostics.

## What is being compared

1. Use the selected direction or a propagated saved position. A Gaia selection moves the search to that exact source. A nearby source remains separate even if its light curve is interesting. Follow both proper-motion components on the sphere when available. Include annual parallax from a supplied propagated solution of at least 1 mas. The Gaia history list lacks parallaxes, so a selected Gaia star can reuse one only from the same resolved DR3 reference. The observer is approximated by the geocentre. There is no perspective acceleration correction.
2. Bound the search over MJD 58000–61000 with a 3″ margin and a 55″ cone cap. Retrieve the DR24 object list using IRSA TAP, then request the released IDs through the [light curve API](https://irsa.ipac.caltech.edu/docs/program_interface/ztf_lightcurve_api.html). Previously cached cone tables must pass the same checks. Compare all returned counts against **nobsrel**, including flagged rows. Verify detector, field, filter, coordinates, time columns, unique object and exposure pairs, table size and checksums. Limits are 64 objects, 24,000 measurements and 8 MiB per light curve response. The cap is a refusal to use a truncated sample. A timeout, failed verification or missing cache is distinct from an empty catalogue response. Missing catalogue data place no upper limit on brightness and say nothing definitive about image coverage.
3. Keep each ZTF object ID separate, even in the same passband. Reject rows farther than 1″ from the predicted position at observation time or with another returned object within 2″ of the prediction in that exposure. A series with a positional conflict or with under 80% of its rows close to the track cannot report agreement. These screens do not exclude unresolved blends or unreturned neighbours.
4. Use the native ZTF AB calibration at g − r = 0. No colour transformation is applied. Preserve all flags. Bit 15 of `catflags` marks a bad epoch. HEIMDALL also excludes any remaining set bit, missing magnitude, error outside (0, 0.2] mag, brightness above the conservative 13 mag threshold, less than 0.5 mag of clearance above the depth limit, missing limit, zeropoint scatter outside [0, 0.08], profile χ outside (0, 3], absolute sharpness over 1, airmass outside [0.98, 2] and nonpositive exposure time. Missing required diagnostic values fail their respective checks. These are local choices. See [DR24 release notes](https://irsa.ipac.caltech.edu/data/ZTF/docs/releases/dr24/ztf_release_notes_dr24.pdf) and [advisories](https://irsa.ipac.caltech.edu/data/ZTF/docs/ztf_extended_cautionary_notes.pdf). Quality selection itself can remove bright and faint phases.
5. Group by floor(MJD − 0.8) to avoid dividing a Palomar observing night at midnight UTC. Use median HJD and magnitude, with the larger of 0.03 mag, median quoted error and 1.4826 times the median absolute deviation as an uncertainty scale. This is a conservative diagnostic, with no claim to include all systematics. Default to the most sampled series. For the exploratory period spectrum require at least 36 nights over 120 days. Use an equal-night floating-mean Lomb–Scargle scan from three cycles across the baseline to a 20-day period. Show the sampling window and up to three distinct peaks at least one inverse span apart. A high peak alone has no statistical decision attached.

## The fixed-period test

The input period is the strongest peak of the default Gaia band selected by sampling before examining ZTF. Changing a displayed band or phase fold never changes this test. Only the frequency transfers. The phase and amplitude are learned within each ZTF series. A phase offset between telescopes is not interpreted.

Split the ZTF nights into 365.25-day intervals from the first night. Require at least six nights spanning 15 days and a quarter cycle per interval, four usable intervals and at least 36 usable nights spanning three cycles. Remove each interval's constant and linear trend from **both** the data and sine and cosine columns. Fit one pair of coefficients to the remaining intervals with equal weight per interval, omitting one entire interval at a time. Compare its predicted deviations to the measured deviations. Each omitted interval supplies its own local trend. This evaluates repeatability of the residual pattern, not an absolute prediction of future brightness.

Report 1 − (sum of held-out mean squared errors / sum of trend-only mean squared errors). Negative values mean that the proposed period made prediction worse. Rotate the two phase columns independently per year in 9,999 simulations (seed 132083), retaining sampling and within-year correlations. Count singular trials against agreement. Multiply (1 + exceedances) / 10,000 by the number of returned time series, capped at one. This tests random yearly phases under the stated model. It does not measure the probability of identity or astrophysical variability and makes no correction across user-selected fields.

Flag for review only with a Gaia review peak, clear positional screens, positive overall improvement and at least 75% of years improved. Require a largest phase gap of at most 0.25 cycles, no annual harmonic within one inverse span, no single year above 60% of residual energy, residual RMS over 1.5 times the median nightly uncertainty scale and an adjusted tail of at most 0.05. Other outcomes retain the individual reasons, alternative peaks and measurements. A wrong association, changing light-curve shape, extinction, instrumental drift or seasonal depth variation can still fool this test.

## Checks

For each tested Gaia period, method 1.1 uses the largest circular interval without a **night included in the prediction test**. Each original exposure is located separately by HJD, strictly between the endpoints with a tolerance of 10⁻¹⁰ cycles. The overlay follows this test only at the original fold. The histogram shows exposure counts by phase in 16 equal bins. Reasons may overlap. A night outside a sufficiently sampled year can still have valid photometry. A contributing exposure can straddle a boundary set by its night's median. The inventory only includes released catalogue detections. It cannot reconstruct the observing schedule or establish why an unpublished measurement is absent.

On R Dra, Gaia DR3 1648328016354496384, the 245.618-day RP proposal improved residual prediction by 81.3% in aggregate over four eligible intervals (77 of 104 usable nights). But a single gap spans 72.2% of the cycle. Of 828 released ZTF g measurements, 170 passed the local screening. All 353 exposures in that gap failed one or more cuts, including 352 brighter than 13 mag. This is a large selection effect. The model does not validate the cycle or infer the missing brightness. Check a data set with a suitable bright limit before interpreting the agreement.

`PYTHONPATH=. python3 scripts/validate_ztf.py --trials 250 --draws 9999 --seed 24319` generates ten irregularly sampled scenarios with seven years, four tested series for the correction, 0.04 mag noise and a 0.34 mag sinusoidal semi-amplitude where applicable. These simulations test the statistical calculation after nightly grouping. They do not simulate source selection or real survey systematics.

| Scenario | Flagged for review out of 250 |
| --- | ---: |
| Coherent 133.75-day signal | 250 |
| Independent phase every year | 4 |
| White noise, correlated noise, yearly offsets, isolated outlier, one active year, drift, annual cycle, wrong period | 0 in each scenario |

The annual signal improved prediction in all 250 trials. The sampling veto blocked all of them. The four phase-reset cases illustrate why this is a review tool. Unit tests also compare powers to Astropy and every omitted-year prediction to an independent least-squares implementation.

In a real example at Gaia DR3 156430955257551360, a separate star 114.6″ from the saved RW Aur direction, the five DR24 IDs contained 1,595 measurements. 1,146 passed the local checks. The 43.61-day Gaia proposal increased error by 0.85% for the best-sampled red series (444 nights) and 1.82% for green (392 nights). At Gaia DR3 4550445492801848704 there were 2,655 measurements and 2,258 retained. The 45.40-day proposal also increased error in all four eligible series. Neither proposal passed the original Gaia checks. No claim follows for either field's original target.
