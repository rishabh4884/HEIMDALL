// Local control experiments belong to a particular set of images and calibration inputs.
import { action, details, facts, finite, group, h, json, label, list, number, obsAction, para, stack, table } from "./records.js";

const percent = n => finite(n) ? `${number(n * 100, 1)}%` : "—";
const interval = (ci, format = percent) => list(ci).length === 2 && ci.every(finite) ? `${format(ci[0])} – ${format(ci[1])}` : "—";
const controls = doc => list(doc.validation?.runs);
const procedure = (doc, name) => controls(doc).find(r => r.procedure === name);
const recovery = doc => procedure(doc, "injection_recovery")?.metrics;
const canRun = doc => doc.data_origin === "REAL" && doc.request?.source_id === "irsa-spherex";
const canWiden = doc => canRun(doc) && doc.request.radius_deg < .5 && doc.request.cutout_size_deg < .5;
function placement(m) {
  if (!m || !finite(m.n_injected)) return "";
  const bins = list(m.completeness_by_snr);
  const n = bins.length && bins.every(b => finite(b.recovered)) ? bins.reduce((s, b) => s + b.recovered, 0) : null;
  if (!m.n_injected) return "No artificial sources placed. Recovery could not be measured.";
  return `${n === null ? "" : number(n, 0) + " recovered · "}${number(m.n_injected, 0)} placed${finite(m.n_requested) ? " of " + number(m.n_requested, 0) + " requested" : ""}`;
}

export function controlLink(doc) {
  if (controls(doc).length) return stack([action("Field controls", "tab", "deeper",
    placement(recovery(doc)) || `${controls(doc).length} procedures recorded`)]);
  const message = doc.validation?.requested ? "Controls were requested but no results were recorded. Check exclusions and warnings before repeating." :
    "This run has no local recovery test. Faint or masked sources could have been missed.";
  return para(message) + (canRun(doc) ? stack([action("Set up field controls", "field-controls", "same",
    "Test source recovery, inverted images and track linking in a new run")]) : "");
}

function recoveryPlot(m) {
  const bins = list(m.completeness_by_snr);
  if (!bins.length) return "";
  return `<div class="recovery" role="group" aria-label="Artificial source recovery by signal to noise">
    <div class="recovery-row compact"><span>S/N</span><span>Found</span><span>0 – 100%</span><span>95% interval</span></div>${bins.map(b => {
      const usable = b.injected > 0 && finite(b.completeness);
      const ci = list(b.interval_95);
      const ciOK = usable && ci.length === 2 && ci.every(finite);
      const mark = usable ? `<svg aria-hidden="true" height="18" width="100%">
        ${ciOK ? `<line x1="${percent(ci[0])}" x2="${percent(ci[1])}" y1="9" y2="9"/>` : ""}
        <circle cx="${percent(b.completeness)}" cy="9" r="3.5"/></svg>` : "";
      return `<div class="recovery-row"><span>${number(b.snr)}</span><span>${usable ? number(b.recovered) + "/" + number(b.injected) : "—"}</span>
        <span class="ci-mark" title="${usable ? percent(b.completeness) : "No placements"}">${mark}<span class="visually-hidden">${usable ? percent(b.completeness) : ""}</span></span>
        <span>${usable ? interval(ci) : "Untested"}</span></div>`;
    }).join("")}</div>` + para("The dot marks the recovered fraction. Wider 95% Wilson intervals mean less precision. Untested bins have no estimate.");
}

function recoverySection(doc, m) {
  const c = m.completeness_crossing;
  const limit = !c ? "This earlier run lacks an interval-based threshold check." : c.status === "BRACKETED" && finite(c.snr)
    ? `${percent(c.target)} recovery at estimated S/N ${number(c.snr)}. Tested bracket ${interval(c.snr_bracket, number)}.`
    : c.status === "UNRESOLVED" ? `No reliable ${percent(c.target)} recovery level. The tests need well-measured bins on both sides of that fraction.`
    : `Recovery does not give a unique rising threshold (${label(c.status)}). Inspect the individual bins.`;
  const missed = m.n_injected < m.n_requested;
  return group("Point-source recovery", `<p>${h(placement(m))}</p>` +
    (missed ? para("Some images ran out of usable positions away from edges, masks and detected sources. Only placed sources count in the test.") : "") +
    recoveryPlot(m) + para(limit) + (missed && canWiden(doc) ? stack([action("Try a wider field", "field-controls", "wider",
      "Allow more isolated positions. This changes the sampled field and may need larger cutouts.")]) : ""));
}

function inversionSection(m, op) {
  if (!op) return "";
  const n = op.n_tested_images ?? m.n_images;
  const detail = !n || !finite(op.observed) ? "No usable inverted-image count at this threshold." :
    `${number(op.observed)} peaks in ${number(n)} inverted images at ${number(op.threshold_sigma)}σ.${op.observed === 0 ? " Zero observed peaks still allows a nonzero rate." : " Inspect images with peaks for noise or residual structure."}`;
  return group("Inverted images", `<p>${h(detail)}</p>` + para("The detector searches for negative features by reversing the image sign. This checks the noise background. It cannot assign a false-alarm probability to a candidate.") +
    table(["Cut (σ)", "Peaks", "Per image", "95% interval"], list(m.by_threshold).map(t => [
      number(t.threshold_sigma) + (t.operating ? " *" : ""), number(t.observed), number(t.per_image, 3),
      interval(t.per_image_interval_95, x => number(x, 3))])) + para("* Detection threshold used in this field. Intervals use a Poisson count model."));
}

function exposureControls(m, op) {
  const rows = new Map(list(m?.by_observation).map(b => [b.obs_id, { b }]));
  for (const i of list(op?.by_observation)) rows.set(i.obs_id, { ...rows.get(i.obs_id), i });
  if (!rows.size) return "";
  return group("Inspect exposures", stack(Array.from(rows, ([id, { b, i }]) => {
    const text = [b ? `${b.recovered}/${b.injected} recovered of ${b.requested} requested` : "",
      i ? `${number(i.searchable_pixels)} searchable pixels · ${finite(i.observed) ? number(i.observed) + " negative peaks" : "no inversion test"}` : "",
      b?.reason ? label(b.reason) : "", ...list(i?.reasons).map(label)].filter(Boolean).join(" · ");
    return obsAction(id, `D${b?.detector ?? i?.detector ?? "?"} · ${id}`, text);
  })));
}

// Reuse the same numerical checks in the linked window. The field chart
// covers all input images, even when the table has a row filter.
export function recoveryReview(doc,obsId) {
  if (!doc.validation?.requested) return "";
  const m=recovery(doc), inv=procedure(doc,"null_detection_inverted")?.metrics;
  const op=list(inv?.by_threshold).find(t=>t.operating);
  const b=list(m?.by_observation).find(r=>r.obs_id===obsId);
  const i=list(op?.by_observation).find(r=>r.obs_id===obsId);
  const readings=facts([
    ["This image · injected",b?`${b.injected} of ${b.requested} requested`:null],
    ["Recovered",b?.injected?`${b.recovered} of ${b.injected}`:null],
    ["Negative peaks",finite(i?.observed)?`${i.observed} at ${number(op.threshold_sigma)}σ`:null],
    ["Searchable pixels",i?.searchable_pixels],
  ]);
  const explanation=para([b?.reason,...list(i?.reasons)].filter(Boolean).map(label).join(" · "));
  const summary=placement(m)||"No injection results for this search";
  const bracket=m?.completeness_crossing?.status;
  return readings+explanation+details("Full search · "+summary+
    (bracket && bracket!=="BRACKETED"?" · sensitivity unresolved":""),
    (m?recoverySection(doc,m):"")+inversionSection(inv,op));
}

export function fieldControlView(doc) {
  if (!controls(doc).length) return group("Field controls", controlLink(doc));
  const m = recovery(doc);
  const inv = procedure(doc, "null_detection_inverted")?.metrics;
  const op = list(inv?.by_threshold).find(t => t.operating);
  const movers = procedure(doc, "moving_object_injection")?.metrics;
  return (doc.data_origin === "SYNTHETIC" ? '<p class="synthetic-flag">SYNTHETIC · NOT REAL DATA</p>' : "") +
    (m ? recoverySection(doc, m) : para("No point-source recovery experiment was recorded.")) +
    inversionSection(inv, op) + exposureControls(m, op) +
    (movers ? group("Moving-object trials", facts([["Injected bodies", movers.n_injected], ["Covered at ≥2 epochs", movers.n_covered_2_epochs],
      ["Recovered", movers.n_recovered], ["Recovery given coverage", percent(movers.completeness_given_coverage)],
      ["95% interval", interval(movers.completeness_interval_95)], ["Definite spurious tracks", movers.spurious_tracks_definite]]) +
      para("These trials use simulated paths and brightnesses. Recovery depends on where and when the field was observed.")) : "") +
    group("Procedure records", para("Results apply to the recorded inputs. Passing one procedure cannot validate other tests or fields.") +
      controls(doc).map(r => details(`${label(r.procedure)} · ${label(r.outcome)}`,
        facts([["Sample", r.sample_size], ["Reasons", list(r.reasons).map(label).join(" · ")], ["Version", r.procedure_version], ["ID", r.run_id]]) +
        para(r.establishes) + (r.does_not_establish ? para(`Outside this test · ${r.does_not_establish}`) : "") + (r.criteria ? json(r.criteria) : ""))).join("") +
      details("Field identity and inputs", json(doc.validation.scope || {})));
}
