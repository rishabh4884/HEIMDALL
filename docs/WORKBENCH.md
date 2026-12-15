# Running the HEIMDALL workbench

Traceability for F01–F32, design decisions and verification evidence: `docs/FRONTEND_LEDGER.md`. To verify in a real browser, run
`node scripts/browser_check.mjs --base http://127.0.0.1:8765`. It drives headless Chrome through instrument workflows and fails on any
console error. Run `node --test tests/test_frontend_modules.mjs` for the pure modules.

## Using the instrument

### Local field controls

Choose **Region & run → Run a blind field investigation → Run field controls**. Adjust the detector selection, date limits (MJD), cutout width or observation cap before submitting. The worker runs the extra procedures only on request. The API equivalent is a boolean `run_validation` on `POST /api/v1/runs` (default false). Runs with and without controls are separate jobs.

Open **Objects → Saved fields** and look for the position and control count. Select **Field controls** on the result. Read the S/N plot from left to right within each row. The dot shows the fraction recovered and the line spans its pointwise 95% Wilson interval. Empty bins have no estimate. The inverted-image table shows negative peaks and a Poisson interval per usable image. An exposure opens its observation record. The moving-object test reports coverage separately from successful linking. Procedure records include the sample, thresholds, scope, and limitations.

**Try a wider field** opens an editable request with the radius and cutout increased where possible. Extra area may supply more isolated test positions. It changes the experiment. Compare manifests, calibration and masks before drawing conclusions across fields. Browsing and setting up a new request do not submit work.

### From a limited result to a test

**Investigation → Quick answer** starts with the gated interpretation. The next check uses the saved flags, reference status, available visits, comparison stars and blind search. A flagged-image link selects that observation. A source-identity link opens candidate coordinates and catalogue metadata. Cadence tests simulate whether a proposed change could be recovered at these visit times. **Other checks** exposes the remaining branches. No check upgrades the original conclusion.

**Plan a follow-up** works on registered objects and coordinate investigations. It pins the exact version you are reading, including the unrounded input coordinates. Depending on the recorded limits it offers unused detectors, more samples, a wider comparison field, lifting a date restriction or a broader coverage search. Read the competing predictions and changed settings before choosing **Queue this test**. A low-value request remains available when it could still help. A new sample can contain different exposures without adding an epoch.

The cutout budget starts at 32 per parent version. Adjust it and choose **Update** to re-evaluate eligibility. This only replans. The estimate reserves the entire new cap because the field centre can move when visits change. It covers science cutouts. Catalogue and calibration requests are separate. Cached products may reduce transfer. The job link and result stay attached to this plan. Historical versions have separate reservations. The API is `GET /api/v1/investigations/{id}/followup` followed by an explicit `POST /api/v1/followup/{action_id}/run`. Both accept `budget_products` (0–256).

### Navigation

- **Sky workspace.** The map fills the viewport. Open Objects for targets and saved fields, or open Investigation, Measurements, Compare images, or Layers & filters along the edge. Each panel scrolls independently. Close it with its × button or Escape. Wavelength, Time and Navigation expand from the bottom edge. Workbench contains jobs, data status, the instrument manual, view sharing and citations.
- **Links and history.** Every deliberate change becomes a stable link:
  - record, camera, wavelength plane, layers, filters and selection;
  - epoch, tab, comparison pair, twin-view pair and Separate state.

  Back and Forward restore it. Credentials are never part of a link.
- **Search box.** Accepts registered target names, `tinv:` versions, run ids, observation ids, SHA-256 checksums, manifest and job
  ids, and RA/Dec in decimal or h:m:s d:m:s.
- **Pointer modes.** *Pan*, *Box* and *Lasso*. Coincident points open a chooser. *Select visible* and *Region & run → select
  within radius* are the keyboard alternatives.
- **Wavelength strip.** Shows all 102 DR1 planes, laid out per the IRSA metadata (planes 51 and 52 are intentionally blank).
  Violet ticks are this record's measurements at their calibrated wavelengths. *Separate* splits the strip into six detector lanes;
  the arrangement is illustrative.
- **Time ribbon.** Use UTC date and time, MJD or an exposure ID to find a recorded visit. The time controls show the signed direction and size of the offset for a nearby visit. Choose nearest, at or before, or at or after the requested instant. Play the recorded epochs forward or backward, spaced by elapsed time or in equal steps. Playback pauses on inspection or when the
  page is hidden.
- **Measurements window.** In Measurements, choose *Open in separate window* to move the plot or table beside the sky. It follows the active record, filters and selection. Selecting an observation in that window opens its evidence on the sky. The browser controls placement. Closing the workbench closes its companion.
- **Compare images.** Aligns two exact cached products on one north-up grid. Modes: side by side (cameras linked or
  independent) and blink. A difference image is offered only when the server marks the pair comparable.
- **Jobs.** Reconnects to durable jobs after a reload and never resubmits.

From the repository root:

```sh
python3 -m heimdall serve
```

Open <http://127.0.0.1:8765/>. There is no separate frontend build. The app reads the state directory used by this server. For a fresh state, import your evidence bundle first using the evidence commands in the main README. For jobs that need live access, start the API with an existing separate worker, or start the API with `--with-worker` when there is no existing worker for that state.

The default view draws genuine [SPHEREx DR1 HiPS](https://caltech-ipac.github.io/irsa-tutorials/spherex-hipscube/) display pixels in a Galactic Hammer projection. The entire sky fits at full extent. Zooming and panning recenter the same spherical projection and request native-resolution tiles when useful. Drag to move between fields once zoomed in. **Focus** centers the current investigation, and **Select region** starts a coordinate query from a point on the map. Open **Layers & filters**, **Investigation** or **Measurements** at the edge of the sky. Plane numbers are one-based in the interface and correspond to the 102 official central wavelengths. Planes 51 and 52 are intentionally blank dichroic channels.

HiPS requests use IRSA's public imagery URL and do not use TAP, SIA or the investigation worker. The `spherex-dr1-hips` folder in the configured cache holds imagery already opened, with a bounded budget and overview-image preference. Open the desired planes and zoom levels online once before running `HEIMDALL_OFFLINE=1 python3 -m heimdall serve` for an offline demonstration. If detail tiles are unavailable, the viewport uses the cached lower-resolution overview of that same plane. If the selected plane is unavailable, the UI reports that state and keeps the overlays usable. No survey image is synthesized.

Open a saved target or field to compare its overview, analysis and evidence. Select an observation from the plot or table and follow it to source provenance or reverse lookup. History shows the immutable versions and supports backend-guarded comparisons. Copy view preserves the saved record and camera, and requires a server with access to the referenced data.

For a blind field investigation, open a candidate and expand **Pattern and evidence relationships**. Each recorded relationship links both evidence records. Each record links the observations and detections it depends on. Shared inputs and admissibility remain visible throughout.

From source provenance, **View cached FITS pixels** shows a bounded, per-image display stretch if the exact science product is still cached and matches its recorded SHA-256. Nothing is fetched from the archive for a preview. The preview is in image pixel coordinates and should not be used for photometry or cross-image intensity comparisons.

The sky map accepts ICRS RA / Dec for searches and evidence. Global DR1 imagery is a published mosaic. Locally indexed partitions are a separate layer. Lines show measured-position links or source membership. The plots retain the saved measurements, uncertainties and limitations. Select an exposure to place [verified native pixels](IMAGE_CHECKS.md#native-sky-layer) over the map. Use **Compare images** for registered pairs. The display stretches and PNGs are for inspection only.

The existing HTTP routes and auth still apply. The workbench connects to the same origin. When the API requires a token, the entered token lives only in the open tab's memory. The added reference routes are `GET /api/v1/runs`, `GET /api/v1/runs/{id}/skymap`, `GET /api/v1/inventory/domains`, and immutable `/api/v1/investigations/{id}/patterns` and `/report`. The configured bind address and access control are still the operator's responsibility.

DR1 Spectral All-Sky Cube: [10.26131/IRSA679](https://doi.org/10.26131/IRSA679). This workbench uses data products from SPHEREx, a joint project of JPL and Caltech funded by NASA. The DR1 spectral images are documented separately at [10.26131/IRSA678](https://doi.org/10.26131/IRSA678).

### Object directory

Open **Objects** to find registered targets, saved coordinate investigations (including attempts), saved field runs, or any of the 88 named IAU sky regions. Filter by name or identifier. Selecting a constellation frames its CDS VI/49 boundary on the map and retains a shareable link. Serpens includes both of its separate outlines. The names are available offline. Drawing the boundary requires the reference catalogue in the cache or a connection.

### Deep Dive on the sky

Open **Deep Dive** at the left edge of the map. The review list uses the active record's motion exclusions, rejected light-curve measurements, field reduction exclusions, and candidates ranked WATCH or ATTEND. Select a row with a pointer or keyboard, or drag it onto the sky. An exposure opens at its recorded epoch when one exists. Its readout names the analyses and their recorded reasons. **Inspect evidence** opens the underlying observation or candidate. **Inspect analysis and hypotheses** opens the broader analysis for the current record.

**Save view** pins the investigation version or field run, coordinates, zoom, enabled layers, filters, wavelength plane, time frame, selection, comparison pair and chart settings. Named views stay in this browser at this server address. Open one from any other record, or drag it onto the map. Browser Back returns to the previous context. Opening a view reads existing results and does not queue a new investigation.

In **Deep Dive → Inspect analysis and hypotheses → Spatial**, the Gaia field check reports how many image stamps have a result and whether nearby stars have measured G-band brightness ratios. A failed catalogue request leaves the assessment open. The 10% threshold refers to Gaia G-band flux. Unresolved or infrared-bright neighbours can still contribute to a SPHEREx measurement.

A flagged exposure with propagated astrometry gets a **Predicted target position** marker. The marker follows sky coordinates during pan and zoom and opens the exposure evidence. A field candidate uses its recorded candidate position. When the exposure wavelength matches a usable nominal channel on the same detector, the workbench selects that survey mosaic plane. The readout gives the calibrated exposure wavelength and the nominal display wavelength separately. Use **View exposure image** to inspect the original checksum-matched FITS pixels when cached. Restoring a named view preserves the plane you saved.

### Automatic inspection and requested reviews

Open **Deep Dive** on a saved target to inspect image fits and coverage. Choose or drag **Inspect on the sky** for the highest-ranked flagged target fit. The next priorities are a flagged shared shift, the later motion-gap endpoint, a target fit with peers on both sides in signal-to-noise, a one-sided measurement and the image with the most repeated stars. **Read review report** opens all comparisons and exclusions. A review with no mapped evidence opens its report.

**Image fits.** Compare against three Gaia stars closest in log signal-to-noise on the same image. All peers must have S/N ≥ 3, be within a factor of three of the target and be within half the narrower bandwidth. With enough independent tests the engine can choose the median of all matched peers or a local S/N trend. The [model decision and checks](ML_DECISION.md) describe the selection. A flag needs peers spanning the target S/N, reduced χ² at least twice the selected prediction and above all three nearest stars. A one-sided result retains the measured ratio. Expand any row to see the source IDs, predicted and measured fit and original comparison. **Local prediction tests** shows which method won and each held-out star's error. The threshold gives no probability of astrophysical variability.

**Repeated field stars.** Even if a target fit is missing, this plot can show whether other stars were hard to fit in the same exposure. Select a row to show the image location. If a target comparison is missing, A through C mark the three highest ratios among repeated stars, each compared with its own reference images. The plot includes every qualifying comparison star. Expand the row for the underlying ratios, wavelengths and reference IDs. **Compare with reference image** picks the exposure sharing the most same-band stars, then the most shared stars overall. Some pairs differ in wavelength. The usual difference-image checks still apply.
**Motion sampling.** The bracket in the timeline marks the longest interval between exposures used in the saved motion fit. Select the before or after exposure for its recorded time and wavelength, or **Compare endpoint images** to align the two specific products. Difference imaging uses the existing comparability checks. A gap describes sampling of the fitted track and can include visits excluded from that fit.

**Comparison stars on the sky.** Expand an image fit and choose **Show target and comparison stars**. A, B and C match the three rows in its table. Select a map marker or a star in the readout for the Gaia DR3 source ID, reduced χ², signal-to-noise, measured wavelength and coordinate origin. **Frame target and stars** fits the available positions in view. New measurements store the position used for forced photometry. For an older measurement, the workbench can propagate the same source ID to the exposure date using the cached response for that investigation’s recorded Gaia field query. Both are predicted positions. A missing coordinate leaves the star’s measurements accessible in the readout.

**Requested reviews.** Pick image fits, motion sampling, or both, and choose **Run review**. The server saves the result with its investigation version, scope and method. Repeating the same request retrieves that result. Select or drag its row from any target to restore the evidence. A copied link or named view retains the review identity and the selected comparison star. Automatic inspection reads the saved measurements without adding a server record.

### Cadence sensitivity

Choose **Deep Dive → Cadence sensitivity** on a saved target. Enter a trial period in days and a sinusoidal semi-amplitude as a percentage of the series mean flux. Each passband uses its own exposure times and saved flux errors. The table shows the modelled probability that a constant-flux test would reject at a 1% per-series false-alarm level. The mean and range summarize 128 evenly spaced starting phases. Expand a series to see its source exposures or the reason it could not be assessed.

The calculation projects the trial signal off the fitted weighted constant, then evaluates a noncentral chi-square survival probability with one fewer degree of freedom than exposures. It assumes independent Gaussian noise at the recorded precision. The output describes sensitivity to a hypothetical signal. It does not measure a period, account for correlated systematics, or give a probability that the target is variable. The version-specific API is `GET /api/v1/investigations/{id}/sensitivity?period_days=30&amplitude_pct=5`.

### Investigating an unnamed position

In **Region & run**, enter ICRS coordinates and choose motion or variability. The choice sets the headline. Both tests use the same selected exposures and record their own hypotheses, quality exclusions and evidence. **Run a blind field investigation** searches across an area. The coordinate test measures a particular position and, by default, also records what the blind pipeline found in the cutouts.

For a coordinate target, HEIMDALL compares Gaia sources at the input seed epoch (currently J2000) and accepts a positional association only when exactly one returned candidate lies within one arcsecond. Otherwise the measurement stays at the entered position. The radius is a conservative association rule. Epoch uncertainty, crowded catalogues, imprecise coordinates and fast motion can prevent a match. A nearby infrared catalogue entry remains available as context. Its brightness is not assigned to an unidentified target.

The motion chart retains measured positions and their uncertainties even when a catalogue prediction is unavailable. A model comparison tests motion against a fixed position. Registration, blending and time coverage still constrain the interpretation. An empty exposure search reports the collection and filters as the limit. A failed search leaves coverage unknown.

**Prepare a new run of this target** on a saved archive investigation reuses its request coordinates at their original precision, selected detectors, observing window and other supported options. Older saved coordinate fits may contain a comparison against their own fixed input position. Their current claim explains how to rerun them. Local FITS investigations can be repeated with the command in **Evidence → Reproduce** and the original directory configured in `HEIMDALL_LOCAL_FITS_DIR`.

## Recheck saved measurements

Choose **Recheck saved measurements** on an investigation or in its version history. This runs locally against
the selected version. The original acquisition, the latest usable result and the latest attempt stay in place.
A rechecked version has its own permanent link. Expand **Local recheck** to see both methods and verdicts,
original and current settings, a fingerprint of the saved measurements, and a direct version comparison.

The operation repeats the motion and brightness analyses, neighbour summary, hypotheses, evidence and conclusion.
The original image fits, star selections, catalogue, flags and blind search are reused. This cannot fill missing
exposures, rerun a failed source search or add comparison stars. The survey tool uses the original version's
coordinates and linked survey snapshots. To repeat measurements themselves, prepare a new investigation.

From the command line run `python3 -m heimdall target recheck <investigation-id> --dry-run` for a preview.
Omit `--dry-run` to store the separate version. The corresponding local API is
`POST /api/v1/investigations/{investigation-id}/recheck` with an empty JSON object. Repeated submissions with
the same inputs, settings and analysis return the existing version. The parent must be the original pinned version.

### Signal test

Choose a saved [blind search](BLIND_SEARCH.md) and select **Signal test ↗** on the exposure controls. Probe real and simulated point-source filter scores, vary the added flux in µJy, try nearby sky paths and compare the same cells while fitting a sloping background. The [Signal test instructions](CONTRAST_RESPONSE.md) describe what a simulated peak can establish and how to export the experiment.
