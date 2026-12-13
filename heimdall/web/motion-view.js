// Read the recorded fit and its conditional checks, including checks which could not run.
import { action, details, facts, finite, group, h, list, number, para, stack, table } from "./records.js";

const sigma = s => finite(s) ? `${number(s,2)}σ` : "—";
const vector = (pair, unit) => list(pair).length === 2 ? `${number(pair[0],3)}, ${number(pair[1],3)} ${unit}` : null;
const source = id => `<button class="text-button" type="button" data-action="observation" data-id="${h(id)}">${h(id)}</button>`;

function visitReview(check, threshold) {
  if (!list(check?.visits).length || !finite(threshold)) return "";
  if (!check.n_tested) return para("Omitting any whole epoch leaves too little time coverage for a separate fit.");
  const visits = check.visits;
  const thresholdLabel = sigma(threshold);
  const top = Math.max(threshold, ...visits.map(v => v.motion_sigma || 0),1);
  const bars = visits.map((v,i) => {
    const title = `Omit epoch ${i+1}, MJD ${number(v.mjd_start,3)} · ${finite(v.motion_sigma) ? sigma(v.motion_sigma) : "insufficient remaining coverage"}`;
    const height = finite(v.motion_sigma) ? 42*v.motion_sigma/top : 0;
    const flagged = list(check.flagged_epochs).includes(v.epoch_index);
    const id = list(v.obs_ids)[0];
    return `<button type="button" class="omission-bar" title="${h(title)}" aria-label="${h(title)}. Open first exposure." ${id ? `data-action="observation" data-id="${h(id)}"` : "disabled"}>
      <svg viewBox="0 0 24 50" aria-hidden="true" preserveAspectRatio="none">
        <rect x="4" width="16" y="${46-height}" height="${height}" fill="${v.above_threshold ? "var(--track)" : "var(--accent)"}"/>
        <path stroke="var(--ink)" stroke-dasharray="3 2" d="M0 ${46-42*threshold/top}H24"/>
      </svg>${flagged ? "!" : finite(v.motion_sigma) ? i+1 : "–"}</button>`;
  }).join("");
  const rows = visits.map((v,i) => [`${i+1} · ${number(v.mjd_start,3)}`,number(v.speed_arcsec_yr,3),
    sigma(v.motion_sigma), sigma(v.adjusted_prediction_sigma), sigma(v.catalogue_sigma),
    list(v.obs_ids).map(source).join("<br>")]);
  return `<div class="visit-review"><h4>Omit one epoch</h4>
    ${para(`${check.n_retained} of ${check.n_tested} refits remain above ${thresholdLabel}. Speed ranges from ${number(check.speed_range_arcsec_yr?.[0],3)} to ${number(check.speed_range_arcsec_yr?.[1],3)}″/yr.`)}
    <div class="visit-bars">${bars}</div>
    ${para(`Bar height shows motion significance after each omission. The dashed line marks ${thresholdLabel}. Select a bar to inspect the omitted visit.${list(check.flagged_epochs).length ? " ! marks a visit outside its prediction." : ""}`)}
    ${details("Refit values and omitted exposures",para("Prediction errors include fit uncertainty and a correction for the number of visits tested. Dashes indicate unavailable tests.") +
      table(["Epoch · MJD","″/yr","Motion","Prediction error","Track mismatch","Omitted exposures"],rows) + para(check.note))}</div>`;
}

export function motionView(doc) {
  const m = doc.analyses?.motion;
  const fit = m?.fitted_velocity_arcsec_yr;
  if (m?.status !== "COMPLETED" || !finite(fit?.total)) return "";
  const predicted = doc.reference?.status !== "COORDINATE_ONLY" && m.catalogue_comparison_available !== false;
  const cat = predicted && m.catalogue_velocity_arcsec_yr;
  const comparison = predicted && m.catalogue_check;
  const control = m.control_null_test;
  const inst = m.instrument_check;
  const threshold = m.thresholds?.detect_sigma;
  const cells = [[`Fitted · ${number(fit.total,3)}″/yr`, `${number(m.n_usable,0)} positions · ${number(m.baseline_days,1)} d`]];
  if (finite(cat?.total)) cells.push([`Predicted · ${number(cat.total,3)}″/yr`, doc.reference?.catalogue || "Catalogue"]);
  const rates = `<div class="motion-rates">${cells.map(([title,sub]) => `<div><strong>${h(title)}</strong><small>${h(sub)}</small></div>`).join("")}</div>`;
  const residuals = list(m.track).some(t => list(predicted ? t.residual_arcsec : t.linear_residual_arcsec).length === 2);
  const reasons = [comparison?.reason || (!cat && "A catalogue proper-motion prediction is unavailable."),
    ...list(m.review_reasons)].filter(Boolean);
  const stats = facts([["East (″/yr)",`${number(fit.east,3)} ± ${number(fit.sigma_east,3)}`],["North (″/yr)",`${number(fit.north,3)} ± ${number(fit.sigma_north,3)}`],
    ["Stationary-versus-moving test",sigma(m.motion_detection_sigma)],["Motion threshold",sigma(threshold)],
    ["Control stars",control?.n_controls],["Error scale",m.error_scale_applied],["Linear fit residuals",sigma(m.chi2?.linear?.sigma_equivalent)],
    ["Catalogue track",predicted ? sigma(m.chi2?.catalogue?.sigma_equivalent) : null],
    ["East, north offset",vector(comparison?.offset_arcsec,"″")],["After constant shift",comparison ? sigma(comparison.after_offset?.sigma_equivalent) : null],
    ["East, north drift",vector(comparison?.drift_arcsec_yr,"″/yr")],["Drift test",comparison ? sigma(comparison.drift_test?.sigma_equivalent) : null]]) +
    para(comparison?.note) + para(control?.reason) + (list(inst?.groups).length ?
      table(["Detector","Release","Pipeline","Positions","Days"], inst.groups.map(g => [h(g.detector),h(g.release),h(g.pipeline_version),number(g.n,0),number(g.baseline_days,1)])) : "");
  return group("Motion fit",rates + reasons.map(para).join("") + (inst?.status === "RETAINED" ? para(inst.reason) : "") +
    details("Velocity components and fit checks",stats) +
    stack([action("Positions over time","chart","motion"),...(residuals ? [action("Track residuals","chart","residuals",
      predicted ? "Observed minus predicted" : "Observed minus fitted line")] : [])]) +
    visitReview(m.visit_check,threshold));
}
