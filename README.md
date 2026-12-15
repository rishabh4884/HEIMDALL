# HEIMDALL

An astronomical workbench for SPHEREx images and independent observations from Gaia, ZTF, NEOWISE and 2MASS.

HEIMDALL reports what was measured and what the evidence supports. It never
claims to have detected Planet X or identified a new object. Its best possible
statement about a distant-body candidate is "consistent with the stated
scenario; independent confirmation required".

## Status

Run `python3 -m heimdall serve --with-worker` and open the local URL it prints. The sky is the main workspace. Pick a saved field in **Objects**, inspect a reading, or use **Survey history** at the map centre. The same engine also runs from the command line.

- **Data access.** The public NASA/IPAC IRSA SPHEREx archive (TAP discovery,
  cutout retrieval, the ePSF, spectral-WCS and solid-angle calibration
  products) and local FITS directories, with typed failures, retries,
  `Retry-After` handling, release de-duplication, a verified cache, offline
  reruns from cached answers and a per-run input manifest.
- **Ingestion and quality control.** SPHEREx Level 2 files (QR2 and QR3 layouts):
  units, WCS, per-pixel wavelengths, flags (both
  header conventions), time, PSF and per-analysis suitability.
- **External context.** Gaia DR3 stars (IRSA TAP) and known small bodies (JPL
  SB Identification, with the spacecraft's own position), with explicit query
  states so that a failed query never looks like "no match".
- **Measurement.** Matched-filter detection, PSF-fit photometry and
  astrometry with deblending, and forced photometry.
- **Analysis.** Association with explicit ambiguity, spectra, epochs,
  comparable series, variability, stationarity and parallax-motion fits,
  transient tests and moving-object linking.
- **Interpretation.** Versioned reasoning rules (checks, competing
  explanations, known-object and catalogue evidence, single-image
  independence, attention levels, follow-up ranking) and the Planet X
  hypothesis evaluation.
- **Validation.** Injection-recovery, null tests (with Gaia stationary
  controls), moving-object injection and linking completeness, PSF-mismatch
  sensitivity, noise calibration, robustness, reproducibility, performance
  bounds and independent numerical checks, plus a validation registry that
  controls validity states.
- **Outputs.** A sky-map data contract with a spatial index and a minimal SVG
  view, time-ordered playback sequences, and a CLI and Python API.

What has and has not been checked against real data is recorded in
`docs/VERIFICATION_REAL_DATA.md` and `docs/COMPLETENESS_MATRIX.md`. Passing
software tests are not scientific validation.

## Named and coordinate-addressable targets (2026-11-14)

`python3 -m heimdall target {list|resolve|run|show|matrix}` investigates the five NASA test targets (NASA-01 Barnard's Star, NASA-02 Epsilon Indi B,
NASA-03 WISE 0855, NASA-04 RW Aurigae, NASA-05 R Dra) or any coordinate through one engine: catalogue resolution (Gaia DR3 with ESA fallback, CatWISE2020), epoch-adjusted
expected positions, bounded epoch-balanced retrieval, forced photometry and registered centroids against Gaia controls, motion and variability tests with control-star
null references, a blind pipeline run on the same exposures, and competing hypotheses with evidence. Method, limits and reproduction: `docs/NASA_TARGETS.md`;
measured outcomes: `docs/NASA_TARGET_MATRIX.md`; requirements: `docs/REQUIREMENTS_LEDGER.md`; acceptance scenarios: `docs/NASA_ACCEPTANCE.md`.

## Checking the images

Inspect [native pixel fits](docs/IMAGE_CHECKS.md), [matched visits](docs/REPEATED_BANDS.md) and [registered image differences](docs/IMAGE_COMPARISON.md). A [blind search of saved images](docs/BLIND_SEARCH.md) tests which peaks the detector found before looking at the predicted position. Run it across the saved exposures or limit it to one repeated band.

For crowded images, [test how an added source would appear](docs/CONTRAST_RESPONSE.md) at the target and nearby sky positions. Compare matched filters on the same pixels without modifying the saved search.

Open **Blind peaks → Table ↗** to preview simulated-source recovery for each eligible exposure. Select **Measure 7×** to compare the model with the actual filter response in a linked window. The [forecast evaluation](docs/RECOVERY_FORECAST.md) covers 12 fresh sky directions, simpler baselines and both in-range and full-sample errors. This experiment leaves real source detections unchanged.

## Other survey observations

Open **Measurements → Wavelength by visit** to see which wavelengths overlap in time. In **Flux over time** choose a single passband to see its repeated visits and [matched-star check](docs/NASA_TARGETS.md#how-the-field-check-works). Open triangles show upper limits and hollow circles show excluded readings. Move over a plot or focus a point and press the arrow keys to read exact values. Select the readout to open its observation. The linked measurements window shares the selected band and observation.

Open **Survey history** on the sky to play NEOWISE visits, inspect frames and exclusions, mark an earlier 2MASS position or investigate a separate nearby source. Its linked window follows the active record. The command line also accepts `python3 -m heimdall survey-history --target NASA-02` or a position with `--ra` and `--dec`. See [Survey history](docs/SURVEY_HISTORY.md) for quality checks and limits.

Find published [Gaia DR3 time series](docs/OPTICAL_HISTORY.md) with `python3 -m heimdall optical-history --target NASA-05` or supply `--ra` and `--dec`. Append `--source-id` with an exact listed identifier to inspect G, BP and RP observations and test for long periods.

Inspect [ZTF DR24 light curves](docs/GROUND_HISTORY.md) with `python3 -m heimdall ground-history --ra 150.1 --dec 2.2`. For a saved Gaia source, supply the same field, radius and `--source-id` to test whether its period predicts changes in independent ground-based data. All three survey commands also accept an exact `--version`.

## Web workbench

```bash
python3 -m heimdall serve --with-worker     # HTTP JSON API on http://127.0.0.1:8765/api/v1 plus the data worker
python3 -m heimdall data worker             # or run the worker separately (one worker per state directory)
scripts/demo_submission.sh [--live] [--tests]   # offline/cached demo of saved targets, provenance, data service and API
```

Open [the workbench](http://127.0.0.1:8765/) from the running server. The sky viewer uses IRSA's SPHEREx DR1 display imagery and stores tiles locally as you browse. To demonstrate saved data and cached tiles without contacting the archive, use `HEIMDALL_OFFLINE=1 python3 -m heimdall serve`. See [the workbench guide](docs/WORKBENCH.md) for map controls, evidence tracing and reports.

Requests are readiness-first: they return a stored result, a local-index answer or a durable job id, and never surface an archive
outage as an error or a scientific result. Contracts: `docs/FRONTEND_HANDOFF.md`; data service: `docs/DATA_SERVICE.md`; progress
record: `docs/EXECUTION_LEDGER.md`.

## Requirements

- Python 3.11 or later
- numpy, scipy and astropy
- certifi (recommended) for TLS certificate verification

## Quick start

```bash
cd HEIMDALL
python3 -m heimdall version
python3 -m heimdall validate --self-check          # independent numerical checks
python3 -m heimdall demo                           # SYNTHETIC end-to-end demonstration (~90 s)
python3 -m heimdall coverage --source irsa-spherex --ra 150.7817877 --dec 3.3502204 --radius 0.05 --detectors 2   # local index or a durable job; --live queries IRSA
python3 -m heimdall investigate --source irsa-spherex --ra 150.7817877 --dec 3.3502204 --radius 0.05 \
    --detectors 2 --max-observations 16 --validate
```

The demo uses synthetic products that are labelled synthetic everywhere
(files, records, sky map watermark). The `investigate` example downloads real
public cutouts (about 5 MB each) into the git-ignored `.heimdall/` cache.

See `docs/USAGE.md` for every command, configuration and a walkthrough.

## Tests

```bash
python3 -m unittest discover -s tests -t .
```

249 tests (the 5 live tests against IRSA and JPL are skipped unless
`HEIMDALL_REAL_DATA_TESTS=1`). They cover:
- numerical reference checks (including Gaia epoch propagation against astropy);
- ingestion and QC (both flag conventions), and detection;
- association, temporal and spectral analysis;
- reasoning, Planet X, context and astrometric-error rules, and validation logic;
- adapters and external services (fake transports, no network), offline mode;
- end-to-end pipeline runs on synthetic products, reproducibility and the CLI;
- performance and memory bounds.

## Documentation

| File | Contents |
|---|---|
| `docs/ARCHITECTURE.md` | modules, dependency rules, pipeline, design decisions |
| `docs/SCIENCE_METHODS.md` | every method explained, with formulas, assumptions and failure conditions |
| `docs/USAGE.md` | setup, CLI reference, configuration, walkthrough |
| `docs/NASA_TARGETS.md`, `docs/NASA_TARGET_MATRIX.md`, `docs/NASA_ACCEPTANCE.md`, `docs/REQUIREMENTS_LEDGER.md` | target investigations: method, results, acceptance scenarios, traceability |
| `docs/DATA_SERVICE.md` | readiness-first SPHEREx data service: inventory, verified store, durable jobs/retries, worker, freshness, retention, operator workflow |
| `docs/ACCEPTANCE_DEMONSTRATIONS.md` | the 15 acceptance demonstrations with routes, inputs, results, evidence and limitations |
| `docs/FRONTEND_HANDOFF.md` | HTTP JSON API (`python3 -m heimdall serve`), submission/polling flow, result fields to display |
| `docs/EXECUTION_LEDGER.md`, `docs/RESUME_BACKEND.md`, `docs/BACKEND_MASTER_SPEC.md`, `docs/DECISIONS.md` | progress record, resume procedure, scope/deferrals, decisions |
| `docs/OUTPUT_SCHEMA.md` | investigation, sky-map, playback and validation record schemas (the UI contract) |

## Credits and citations

HEIMDALL is an independent NASA Space Apps Challenge project. It is not endorsed by or affiliated with NASA, JPL, Caltech/IPAC, ESA or CDS. It uses data products from SPHEREx (a joint project of JPL and Caltech, funded by NASA) through the NASA/IPAC Infrared Science Archive. It also uses ESA Gaia DR3, CatWISE2020, JPL Solar System Dynamics, CDS SIMBAD/Sesame and VizieR, and Astropy, NumPy and SciPy. [`CREDITS.md`](CREDITS.md) gives the required acknowledgement texts, dataset DOIs and literature citations; the workbench footer repeats them. The MIT license covers HEIMDALL's own code only; third-party data stay under their providers' terms and none are committed here.

## Secrets

- Credentials live only in environment variables or a local `.env`, which is
  git-ignored. `.env.example` holds placeholders only. The public IRSA archive
  needs no credential.
- Secrets are wrapped in `Secret`, which never prints its value, cannot be
  serialized or pickled, and is redacted from logs.
- Downloaded products, runs and validation records live in `.heimdall/`
  (git-ignored). Never commit data without checking licensing.
