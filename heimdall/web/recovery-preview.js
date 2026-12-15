// The model estimates a field-filter response to a *simulated* source.
// Keep the prediction separate from the observed peak, grade and S/N.
import { details, facts, finite, h, label, number, para, table } from "./records.js";

const pc = x => number(100 * x, 1) + "%";
const points = x => (x > 0 ? "+" : "") + number(100 * x, 1) + " pp";
const rate = n => finite(n) && n >= 0 && n <= 1;
const reasons = {
  OUTSIDE_TRAINING_RANGE: "The background or peak density is outside the training range. Measure recovery directly.",
  SATURATED: "Saturation risk. Select an unsaturated exposure.",
  INSUFFICIENT_INPUTS: "The noise or field measurements are incomplete. Check the direct test.",
  INVALID_FOOTPRINT: "The filter area could not be verified. Check the image directly.",
  DIFFERENT_METHOD: "The model does not cover this processing method. Use the direct test.",
  CUTOUT_SCALE: "The crop size is outside the tested range. Use the direct test.",
  OVERLAPPING_FIELDS: "This search overlaps multiple training fields. Use the direct test.",
  UNVERIFIED_INPUTS: "The original measurements could not be verified. Check the saved field.",
  MISMATCH: "The forecast could not be linked to this exposure. Reopen the saved search.",
  MASK_OR_EDGE: "Masked pixels or a frame edge obstruct this position. Select another visit.",
};

export function previewFor(data, row) {
  const p = data?.forecast,
    r = p?.rows?.[row?.obs_id],
    v = p?.validation;
  if (!p || data.data_origin !== "REAL") return null;
  const blocked = { reason: "MISMATCH" };
  if (
    p.schema !== "heimdall.recovery_forecast/1" ||
    p.model !== "offset_recovery/1" ||
    p.authority !== "review_only" ||
    p.run_id !== data.run_id ||
    !p.results_hash ||
    p.results_hash !== data.results_hash ||
    !p.source_hash ||
    p.source_hash !== data.request?.source_hash ||
    p.multiple !== 7 ||
    p.min_sites !== 8
  )
    return blocked;
  if (p.status === "UNAVAILABLE") return { reason: p.reason };
  if (
    p.status !== "COMPLETED" ||
    !r ||
    r.obs_id !== row.obs_id ||
    !r.sha256 ||
    r.sha256 !== row.sha256 ||
    !Number.isInteger(r.detector) ||
    r.detector !== row.detector
  )
    return blocked;
  if (r.status === "WITHHELD") return { reason: r.reason };
  if (
    r.status !== "PREVIEW" ||
    row.excluded ||
    !rate(r.estimate) ||
    !rate(v?.all?.mae) ||
    !finite(v.all.bias) ||
    !(v.fields >= 8) ||
    !v.images ||
    !p.fit?.fields ||
    !r.inputs ||
    !r.log_odds_terms
  )
    return blocked;
  return r;
}

function explain(r) {
  return reasons[r.reason] || label(r.reason) + ". Review the visibility and mask at this position.";
}

export function previewLabel(data, row) {
  const r = previewFor(data, row);
  return r?.status === "PREVIEW"
    ? `Expected simulated recovery at 7× noise · ${pc(r.estimate)}. Use the signal test for a direct measurement.`
    : "";
}

export function previewCell(r) {
  if (!r) return "";
  if (r.status !== "PREVIEW")
    return `<span class="forecast-cell" title="${h(explain(r))}" aria-label="No forecast">—</span>`;
  const text = "Expected simulated recovery at 7× noise · " + pc(r.estimate);
  return `<span class="forecast-cell" title="${h(text)}" aria-label="${h(text)}">${pc(r.estimate)}
    <svg viewBox="0 0 100 4" aria-hidden="true" preserveAspectRatio="none">
      <rect width="${r.estimate * 100}" height="4"/></svg></span>`;
}

function method(p, r) {
  const v = p.validation,
    d = v.detectors?.["D" + r.detector];
  const terms = r.log_odds_terms,
    x = r.inputs;
  const bias = v.all.bias;
  const note = p.omitted_field
    ? "The fit left out the entire overlapping field " + p.omitted_field + "."
    : "The fit used independent fields. Sky coordinates and target identity were excluded from the model inputs.";
  return details(
    "Model inputs and validation",
    para(
      "A peak counts when the field filter gains a maximum near an added point source. Only nearby paths initially free of peaks and shared by the filters count. Each image uses its own flux scale. A higher fraction need not mean a deeper exposure."
    ) +
      facts([
        ["Noise ratio", number(x.noise_ratio, 5)],
        ["Peaks per filter footprint", number(x.peak_density, 6)],
        ["Filter area", number(x.area_px, 3) + " px"],
        ["Field peaks", x.n_peaks],
        ["Intercept", number(p.fit.beta?.[0], 4)],
        ["Noise term", number(terms.noise_ratio, 4)],
        ["Density term", number(terms.peak_density, 4)],
        ["Training fields", p.fit.fields],
        ["Model", p.model],
      ]) +
      para(
        "The intercept and two terms sum in log odds. These associations do not establish causes. " +
          note +
          (r.clipped ? " At least one input was limited to three standard deviations." : "")
      ) +
      table(
        ["Evaluation", "Images", "Mean absolute error", "Bias"],
        [
          [h(v.fields + " held-out fields"), h(v.images), number(100 * v.all.mae, 2) + " pp", points(bias)],
          ...(v.in_range && rate(v.in_range.mae) && finite(v.in_range.bias)
            ? [
                [
                  "Within training range",
                  h(v.in_range_images),
                  number(100 * v.in_range.mae, 2) + " pp",
                  points(v.in_range.bias),
                ],
              ]
            : []),
          ...(d && rate(d.mae) && finite(d.bias)
            ? [["D" + r.detector, h(d.images), number(100 * d.mae, 2) + " pp", points(d.bias)]]
            : []),
        ]
      ) +
      para(
        "pp means percentage points. Positive bias means overestimation. These averages across fields do not give an uncertainty interval for this image. Detector samples are small. The model cannot change the search, grade or flux."
      ) +
      facts([
        ["Calibration", p.calibration_hash],
        ["Training sample", p.training_hash],
        ["Test sample", p.test_hash],
        ["Forecast", p.forecast_hash],
      ])
  );
}

export function measuredTrial(p, r, data) {
  if (
    !data ||
    data.status !== "COMPLETED" ||
    data.method !== "contrast_response/1" ||
    data.schema !== "heimdall.contrast_response/1" ||
    data.data_origin !== "REAL" ||
    data.run_id !== p.run_id ||
    data.source_hash !== p.source_hash ||
    data.results_hash !== p.results_hash ||
    data.obs_id !== r.obs_id ||
    data.sha256 !== r.sha256
  )
    return null;
  const i = data.levels?.indexOf(p.multiple) ?? -1;
  const hits = data.summary?.field?.common_recovered?.[i],
    n = data.common,
    flux = data.fluxes_ujy?.[i];
  if (
    i < 0 ||
    !Number.isInteger(hits) ||
    !Number.isInteger(n) ||
    n < 0 ||
    n > 24 ||
    hits < 0 ||
    hits > n ||
    !finite(flux) ||
    flux <= 0
  )
    return null;
  return { level: i + 1, hits, n, flux, fraction: n >= p.min_sites ? hits / n : null };
}

export function previewPanel(ctx, data = null) {
  const row = ctx.rows[ctx.index],
    p = ctx.data.forecast,
    r = previewFor(ctx.data, row);
  if (!r) return "";
  if (r.status !== "PREVIEW") {
    const test = r.reason === "MISMATCH" ? null : measuredTrial(p, row, data);
    if (!test) return `<p class="forecast-limit">No forecast · ${h(explain(r))}</p>`;
    const result = test.n ? `${test.hits} of ${test.n} paths recovered` : "No shared paths to test";
    return `<section class="forecast-review">
      <div class="forecast-actual"><b>${result}</b> · Field filter at 7× noise · +${number(test.flux, 3)} µJy
      <button type="button" data-signal="forecast" data-code="${test.level}">Inspect 7×</button></div>
      ${para("No forecast · " + explain(r).split(". ")[0] + ".")}</section>`;
  }
  const v = p.validation,
    d = v.detectors?.["D" + r.detector],
    test = measuredTrial(p, r, data);
  const actual = test?.fraction;
  const caption = test ? `Field filter · +${number(test.flux, 3)} µJy` : "Field filter · 7× nominal noise";
  const check = test
    ? `<button type="button" data-signal="forecast" data-code="${test.level}">Inspect 7×</button>`
    : !data
      ? '<button type="button" data-peak="trial">Measure 7× ↗</button>'
      : "";
  const observed = !test
    ? ""
    : finite(actual)
      ? `<b>${pc(actual)} measured</b> · ${test.hits}/${test.n} paths · ${points(actual - r.estimate)} vs forecast`
      : `${test.hits} of ${test.n} paths recovered. A comparison needs ${p.min_sites} usable paths.`;
  const detector = d && finite(d.bias) ? ` · D${r.detector} bias ${points(d.bias)}` : "";
  const over = finite(actual) ? `<circle cx="${100 * actual}" cy="5" r="2.6" fill="#b5a2ff"/>` : "";
  return `<section class="forecast-review" aria-label="Simulated source recovery at seven times the nominal noise">
    <div class="forecast-body">
     <div><strong>Simulated recovery · 7×</strong><small>${h(caption)}</small></div>
     <div class="forecast-ruler"><svg viewBox="-4 0 108 10" role="img" aria-label="${h(pc(r.estimate) + " forecast" + (finite(actual) ? " and " + pc(actual) + " measured" : ""))}">
       <path d="M0 5H100" stroke="#3b455a" stroke-width="1.7"/>
       <path d="M0 5H${100 * r.estimate}" stroke="#8fccff" stroke-width="1.7"/>
       <path d="M${100 * r.estimate} 1V9" stroke="#8fccff" stroke-width="1.3"/>${over}
      </svg><small>0%<span>100%</span></small></div>
     <div><strong>${pc(r.estimate)} forecast${r.clipped ? " · limited input" : ""}</strong>
      <small>Mean absolute error ${number(v.all.mae * 100, 1)} pp${h(detector)}</small></div>${check}
    </div>
    ${observed ? `<div class="forecast-actual">${observed}</div>` : ""}
    ${method(p, r)}</section>`;
}
