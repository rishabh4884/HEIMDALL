// Ratios, star membership, flags and model choices all come from the saved review.
import { action, details, facts, finite, group, h, list, number, para, table } from "./records.js";
import { fitMethods, comparisonWarning } from "./deep-dive.js";
import { formatEpoch, mjdToDate } from "./timeline.js";

const modelName = { USE_TREND: "Local S/N trend", USE_MEDIAN: "All matched stars", KEEP_BASELINE: "Three nearest", INSUFFICIENT_SUPPORT: "Sparse controls" };
const mult = x => finite(x) ? (x < .01 || x > 999 ? x.toExponential(1) : x.toFixed(2)) + "×" : "—";

function scorecard(model) {
  const [trend, constant, nearest] = list(model.median_log_errors);
  const rows = [["Images tested", `${model.n_tested_images} of ${model.n_images}`], ["Stars tested", `${model.n_tested_stars} of ${model.n_stars}`],
    ["Predictions", model.n_predictions], ["Distinct star pairs", model.n_pairs], ["Log slope", number(model.slope, 3)]];
  const name=model.fallback && model.status==="KEEP_BASELINE"?"Within-image comparison":modelName[model.status];
  return details(`D${model.detector} · ${model.pipeline_version} · ${name || "Review"}`,
    para(model.release) + para(model.reason) + para(model.fallback) + facts(rows) + (!model.folds.length ? "" :
      para("Median absolute error in ln(reduced χ²). Lower is better. The same stars are scored for all three methods.") +
      table(["Trend", "All matched", "Nearest three"], [[trend, constant, nearest].map(v => number(v, 4))]) +
      details("Held-out stars", table(["Gaia DR3 source", "Images", "Training slope", "Trend", "All matched", "Nearest three"],
        model.folds.map(f => [h(f.star), number(f.n), number(f.training_slope, 3), ...f.errors.map(x => number(x, 4))])))));
}

export function peerStability(row) {
  const check=row.peer_check;
  if (!check) return "";
  const trials=new Map(list(check.trials).map(t=>[t.star,t]));
  const warning=comparisonWarning(row);
  const summary=warning || (check.n_eligible?`The flag holds across ${check.n_eligible} supported star omissions.`:
    "Too few stars remain for a two-sided comparison after a removal.");
  const peers=list(row.prediction_peers);
  const controls=peers.map(star=>{
    const trial=trials.get(star);
    const changed=list(check.changes).includes(star);
    const original=list(row.controls).findIndex(c=>c.gaia_source_id===star);
    const label=(original<0?"":String.fromCharCode(65+original)+" · ")+star;
    const link=`<button type="button" class="text-button" data-action="review-exposure" data-id="${h(row.obs_id)}"
      data-peer="${h(star)}" aria-label="Show Gaia DR3 ${h(star)} on the sky">${h(label)} ↗</button>`;
    return [link,trial?mult(trial.ratio):"—",!trial?"Insufficient support":`${trial.flagged?"Flagged":"Below criteria"}${changed?" · changed":""}`];
  });
  return para(summary) + details(`Remove a reference star · ${check.n_eligible} of ${peers.length} supported`,
    para("Each row omits one reference from this image and rechecks the closest three. The fitted slope stays fixed. Select a star to locate it on the exposure.")+
    table(["Gaia DR3 omitted","Ratio","Review"],controls));
}

export function predictionDetails(row) {
  const method = fitMethods[row.prediction_method] || fitMethods.NEAREST_THREE;
  const span = list(row.peer_snr_range).map(x => number(x)).join(" – ");
  return facts([["Prediction", method], ["Expected reduced χ²", number(row.predicted_chi2_red ?? row.control_median_chi2_red, 3)],
    ["Ratio to nearest three", mult(row.ratio)], ["Peer S/N range", span]]) +
    (row.bracketed === false ? para("All peers lie on one side of the target in S/N. This ratio cannot flag an image." +
      (row.baseline_flagged ? " The original threshold was crossed." : "")) : para(row.model_limit)) +
    (row.peer_check?peerStability(row):row.prediction_peers ? details("All peers used for prediction", para(row.prediction_peers.join(" · "))) : "");
}

function ratioScale(checks) {
  // Symmetric log2 scale. Unity always stays at the centre. The raw number is available even for extreme values.
  const width = Math.max(2, Math.ceil(Math.max(...checks.map(c => Math.abs(Math.log2(c.ratio))))));
  return ratio => 50 + 46 * Math.log2(ratio) / width + "%";
}

function fieldRow(check, exposure, x) {
  const date = mjdToDate(exposure?.mjd)?.toISOString().slice(0,10) || check.obs_id;
  const label = `D${check.detector} · ${date} · ${mult(check.ratio)} · ${check.higher} of ${check.matched} stars higher${check.flagged ? " · review shift" : ""}`;
  const ref = check.reference_image;
  return `<div class="field-check"><button type="button" data-action="review-exposure" data-id="${h(check.obs_id)}"
      aria-label="Show ${h(label)} on sky" title="${h(formatEpoch(exposure?.mjd))} · ${h(check.obs_id)}">
      <span>D${h(check.detector)} · ${h(date)}</span><svg width="100%" height="20" aria-hidden="true">
      <line x1="4%" x2="96%" y1="10" y2="10"/>
      <line x1="50%" x2="50%" y1="2" y2="18"/><line class="twice" x1="${x(2)}" x2="${x(2)}" y1="1" y2="19"/>
      <line class="level" x1="50%" x2="${x(check.ratio)}" y1="10" y2="10"/>
      <circle cx="${x(check.ratio)}" cy="10" r="3.6"/></svg>
      <b>${check.flagged ? "↑ " : ""}${mult(check.ratio)}</b></button>
    ${details(`${check.higher}/${check.matched} fits higher · ${number(exposure?.wavelength_um, 4)} µm`,
      para(`${check.obs_id} · ${formatEpoch(exposure?.mjd)}`) +
      (ref ? action("Compare with reference image", "review-field-pair", check.obs_id,
        `${ref.obs_id} · ${ref.shared} stars shared · ${ref.matched_band} matched in wavelength`) : "") +
      table(["Gaia DR3 source", "ln(fit ratio)", "Reference images"], list(check.stars).map(s =>
        [h(s.star), number(s.log_ratio, 3), h(list(s.references).join(", "))])))} </div>`;
}

export function localFitView(fit, doc) {
  const learning = fit.learning;
  if (!learning) return "";
  const cases = list(learning.field_checks);
  const exposures = new Map(list(doc?.measurements).map(m => [m.obs_id, m]));
  const x = ratioScale(cases);
  const models = list(learning.models);
  const trend = learning.n_pooled ? `${learning.n_pooled} fits use a within-image median of at least five stars. Held-out tests selected a local alternative on ${learning.n_applied} fits.` :
    learning.n_applied ? `A local alternative was used on ${learning.n_applied} target fits.` :
    fit.ranked.length ? "The nearest three stars remain the reference for every target fit." :
    "No target fit passed the comparison cuts.";
  const flagged = cases.filter(c => c.flagged).length;
  const context = cases.length ? group("Repeated field stars",
    para(`${flagged ? flagged+" images show a shared rise in fit errors." : "No shared rise crossed the review threshold."} Compare the same stars across images. Select a row to locate the exposure.`) +
    `<div class="field-checks" aria-label="Median fit ratio by image" role="group">
      <div class="field-scale">Detector · UTC <span>1× centre · 2× dashed</span></div>
      ${cases.map(c => fieldRow(c, exposures.get(c.obs_id), x)).join("")}</div>` +
    details("How to read the field test", para(learning.field_scope) +
      para("The dot marks the median ratio of reduced χ² on a logarithmic scale. A shared rise needs at least five stars, a median ratio of 2× or greater and at least 75% of the stars higher. The reference image prioritises stars matched in wavelength."))) :
    para("A shared image check needs five stars with similar S/N in two other images on the same detector and processing version.");
  return context + (models.length ? details(`Local prediction tests · ${models.length} detector and processing groups`,
    para(trend) + para(learning.scope) + models.map(scorecard).join("")) : "");
}
