# Compare two exposures

A difference can come from a moving object, a change of wavelength, a different
point response, a shift in registration, or a genuine change in flux. Use the
views below to separate these possibilities before inspecting the signed
measurements. No pixel in Compare creates or strengthens a scientific claim.

## Working with the viewer

1. Open **Compare images** or choose a matched pair in **Measurements → Repeated bands**.
   A stays pinned. B follows the time ribbon on A's detector unless you
   uncheck **B follows time**. The acquisition-based ranking uses passbands,
   processing, quality, same-series membership and time. The two numerical
   planes are checked independently on the server.
2. Drag the **Wipe** divider, step **Blink** or zoom either image. Use
   arrow keys on a focused image to move the shared probe. Shift moves
   five grid points. Home resets the view. Zoom around the pointer with
   a focused scroll wheel. Drag to pan after zooming. A common stretch is
   the default. Each exposure retains its own wavelength, coordinates and
   uncertainty. Check **Predictions** to see the saved positions.
3. **Difference** requires an explicit acknowledgement for each new pair.
   Compare **Direct** with **Cross-convolve PSFs**. When the centre is masked,
   **Find clear centre** checks up to eight local alternatives, preferring
   to keep A. Only the central mask, frame availability and metadata are
   used. It reports the attempted pairs. The first clear pair opens with an
   option to restore the original. No match leaves the selection untouched.
4. **Open window** detaches the same comparison. Locate either image on
   the sky or change the active record in the main window. **Dock** returns
   the comparison to the map. Expand **Alignment, masks & uncertainty** to
   inspect processing versions and export all numerical planes and masks.

## Reproducible local inputs

`GET /api/v1/evidence/pair` requires distinct `a` and `b` SHA-256 values,
`ra` and `dec` in degrees. Optional parameters are `investigation`, `frame`,
`size_arcsec` (20 to 900) and `npix` (16 to 128). Both original FITS files
are hashed and ingested using the normal origin, flag, WCS and quality checks.
A missing file yields HTTP 404. The endpoint never downloads data. A saved
version must list the exact files. If an observation ID refers to a different
cutout, HEIMDALL withholds that version's alignment, time-series information
for the pair and difference. Synthetic inputs retain their label.

### Coordinate choices

The projection is north up, east left on a common ICRS tangent plane. Offsets
are in arcseconds east and north. The reference centre stays fixed. Each
frame reports its own WCS sampling centre. Readouts refer to the original
detector WCS locations, even when the sky is transformed.

| Frame | What stays aligned | What can create a residual |
| --- | --- | --- |
| `sky` | Header sky coordinates | Pointing error or motion |
| `registered` | Local field after the saved Gaia translation | Rotation, scale, distortion, blends, control motion |
| `track` | The two positions predicted before looking at the target centroid | Relative motion of field sources and prediction error |
| `registered_track` | Predicted positions after the local pointing correction | Both sources of uncertainty above |

The measured target centroid is never used to register the pair. Each
translation is the observed minus catalogue position of control stars, added
to the detector sampling location. Both fits must be estimated, use at least
three controls, have a positive semidefinite covariance, a shift no larger
than one detector pixel and a root trace no larger than half a pixel.
These are conservative viewer restrictions. Track mode needs two distinct
predictions. If a requested frame is unavailable the response specifies the
reason and an explicit return to header coordinates.

## Brightness, mask and formal error

The 8-bit stretches are independent of the numerical values. Aligned
surface brightness, its formal error, central wavelength and bandwidth
are supplied in row-major base64 little-endian float32 planes. Brightness
and uncertainty are in MJy/sr, wavelength and bandwidth in µm. Unavailable
values are NaN inside the binary planes. A finite flagged brightness can
remain visible, with a mask and no usable error.

The bilinear reprojection matrix R maps native samples onto the sky.
Only samples with positive weight participate. With independent native
variances v, the diagonal variance on the sky is `(R ⊙ R) v`, with ⊙
denoting elementwise multiplication. Interpolating v like brightness would
give the wrong variance. Adjacent samples share noise.

A difference needs distinct epochs, the same processing release and
pipeline, detector, wavelength source, acceptable QC, and centre wavelengths
within the temporal tolerance times the narrower bandwidth. The same gate
applies on the grid to the weighted local passband centres and widths. This
approximates the filter match. It cannot account for an unknown source
spectrum within the band. The in-product WCS-WAVE has visualization precision.
Two valid images can still be visually compared when the time series lacks
enough independent samples for a change claim. The saved significance gate
stays closed.

The difference starts with the same unmasked, spectrally compatible area
in both images. Each image has its own median removed after three rounds of
3 MAD-scaled σ clipping. The sign is B minus A. The display saturates at
±5 formal σ. The numerical difference and its conditional uncertainty are
unclipped. Mask bits may be combined.

| Bit value | Withheld because |
| --- | --- |
| 1 | Image A is outside, excluded or invalid |
| 2 | Image B is outside, excluded or invalid |
| 4 | Local wavelength or width unavailable |
| 8 | Local passbands disagree |
| 16 | Too little support for a projected point response |

## Local response check

The second view cross-convolves A with B's projected effective PSF and B
with A's. It uses the central detector phase, orientation and local response
of each exact product. Header Gaussian and legacy approximations are refused.
The displayed model assumes the central response throughout the field.
A phase change even one pixel away can matter. No sharpening is attempted.

Kernels extend five native pixels in each axis, rounded up on the comparison
grid, with a 24-sample cap and at least one grid sample per native pixel.
They retain at least 99.5% of the sampled stamp mass. If the selected
support reaches the kernel edge, the comparison is withheld. Each output
needs valid central data and at least 99.5% retained weight in **each**
kernel, with small missing tails renormalized. For convolution C the
operator is `T = C R`. Squaring the combined weights *after* summing each
native sample's contributions gives `(T ⊙ T) v`. Propagated A and B variances
are added, assuming distinct exposures. The fitted sky, calibration,
astrometry and kernel are held fixed. Correlation already present in
detector pixels is outside this error model.

The field check samples a grid at least one detector pixel apart beyond
four native pixels from the view centre. With 16 or more usable positions it
reports the median residual in formal σ and half the 16th to 84th percentile
span. A span above 1.5 or absolute median above 0.5 prompts inspection.
These descriptive warnings do not rescale the data or assign a false-alarm
rate. Nearby sources and the moving frame can inflate the scatter.

## Stress test

Run `PYTHONPATH=. python3 scripts/validate_pair.py --trials 500 --seed 728349`.
Each row uses 500 paired, randomly rotated and subpixel-shifted images. The
input star is an independently integrated Gaussian with a total of 300
intensity units, detector noise near one unit and widths from 0.43 to 0.95
pixel σ. The comparison uses sampled effective PSFs. Trials share noise
across scenarios. Counts are large *central display residuals*, not
detections or an estimate of survey completeness.

| Scenario | Direct absolute residual > 3σ | Cross-convolution > 3σ |
| --- | ---: | ---: |
| White noise | 0 | 0 |
| Steady star, correct responses | 456 | 0 |
| B brighter by 30% | 475 | 500 |
| B response 15% wider than model | 468 | 478 |
| B pointing error 0.15 pixel | 460 | 8 |
| Spatially correlated noise | 7 | 50 |

In the brightening trial 339 direct and 500 cross-convolved residuals
exceeded +3σ. In correlated noise the latter's empirical standard deviation
was 1.87 formal σ. Mis-modelled widths produced large negative residuals
even after convolution. Always inspect the field, the other frame choices,
the individual fits and neighbouring epochs.

A real 240″, 97×97 WISE 0855 comparison of `2025W45_2A_0164_1D5` and
`2026W18_2A_0247_1D5` at the predicted position of the first exposure
passed the centre test while 2,770 grid
locations failed local passband agreement. Masking those locations prevents
a spatial wavelength gradient from appearing as a time difference.

For background see [Yuan and Akerlof on cross-convolution](https://arxiv.org/abs/0801.0336),
[Zackay, Ofek and Gal-Yam on subtraction and noise](https://arxiv.org/abs/1601.02655)
and the [SPHEREx Explanatory Supplement](https://irsa.ipac.caltech.edu/data/SPHEREx/docs/SPHEREx_Expsupp.pdf).
HEIMDALL implements a local display check with supplied kernels. It does
not fit the kernels in those papers or implement optimal transient detection.
