import { action, badge, details, facts, h, json, label, list, number, para, stack, table } from "./records.js";

const archival = doc => doc.data_origin !== "SYNTHETIC" && doc.discovery?.source_id !== "local-fits" && doc.investigation_id;
const pathsFor = state => list(state.claims?.evidence_paths).filter(p => p.from_investigation === state.doc?.investigation_id);
export function nextChecks(state) {
  const doc = state.doc;
  const paths = pathsFor(state);
  if (!paths.length) return "";
  const item = p => `<article><h4>${h(p.title)}</h4><p>${h(p.finding)}</p>${para(p.test)}
    ${stack([...(p.problem === "cadence" ? [action("See wavelength by visit", "chart", "cadence")] : []),
      ...(p.problem === "systematics" && doc.analyses?.variability?.verdict_series_id ?
        [action("Compare scatter with field stars", "series", doc.analyses.variability.verdict_series_id)] : []),
      action(p.label, "inspect-path", p.problem)])}</article>`;
  return `<section class="next-checks" aria-label="Checks for this investigation">
    ${item(paths[0])}
    ${archival(doc) ? stack([action("Plan a follow-up", "followup", doc.investigation_id, "Review settings, alternatives and transfer before running"),
      action("Check other surveys", "surveys", "", "2MASS positions, NEOWISE infrared visits and Gaia optical time series")]) : ""}
    ${paths.length > 1 ? details(`Other checks (${paths.length - 1})`, paths.slice(1).map(item).join("")) : ""}
  </section>`;
}

export function inspectPath(state, id) { return pathsFor(state).find(p => p.problem === id); }

export function referenceView(doc) {
  const ref = doc.reference || {}, field = doc.field_catalogue || {};
  const candidates = list(ref.alternatives);
  return `<h3>Source identity</h3>${facts([["Catalogue", ref.catalogue], ["Match", label(ref.status)], ["Source ID", ref.source_id],
    ["RA, Dec (°)", ref.ra_deg == null ? null : `${number(ref.ra_deg, 9)}, ${number(ref.dec_deg, 9)}`],
    ["Reference epoch", ref.epoch_jyear], ["Proper motion (mas/yr)", ref.pmra_mas_yr == null ? null : `${number(ref.pmra_mas_yr, 3)}, ${number(ref.pmdec_mas_yr, 3)}`]])}
    ${para(ref.reason)}${typeof ref.selection_rule === "string" ? para(ref.selection_rule) : ""}
    ${candidates.length ? `<h4>Catalogue candidates</h4>${table(["Source", "RA (°)", "Dec (°)", "G / W2 (mag)", "Offset (″)"],
      candidates.map(x => [h(x.source_id), number(x.ra ?? x.ra_deg, 8), number(x.dec ?? x.dec_deg, 8),
        x.g_mag != null ? "G " + number(x.g_mag, 3) : x.W2_vega != null ? "W2 " + number(x.W2_vega, 3) : "—", number(x.separation_arcsec, 3)]))}` : ""}
    <h4>Field-star catalogue</h4>${facts([["Query status", field.status], ["Selected comparison stars", doc.controls_selected?.length]])}
    ${para(field.reason)}${details("Reference record", json(ref))}${details("Field query record", json(field))}`;
}

export function inputView(doc) {
  return `<h3>Analysis inputs</h3>${para(doc.status?.reason)}
    ${doc.blind_pipeline ? `<h4>Blind search · ${h(label(doc.blind_pipeline.status))}</h4>${para(doc.blind_pipeline.reason)}
      ${details("Blind pipeline record", json(doc.blind_pipeline))}` : ""}
    ${list(doc.failed_items).length ? details("Failed inputs", json(doc.failed_items)) : ""}
    ${details("Discovery", json(doc.discovery || {}))}${details("Selection", json(doc.selection || {}))}
    ${archival(doc) ? stack([action("Set up a field search", "run-dialog", "field", "Review the footprint and limits before running")]) : ""}`;
}

const setting = (key, value) => key === "detectors" ? list(value).map(d => "D" + d).join(", ") || "None available"
  : value == null ? "Unrestricted" : key === "cutout_size_deg" ? number(value, 6) + "°" : String(value);

export function followupView(data) {
  const budget = data.budget || {};
  const items = list(data.actions);
  const view = a => {
    const selected = a.action_id === data.next_action;
    const request = Object.entries(a.params || {}).map(([k, v]) => [label(k), setting(k, v)]);
    const buttons = [];
    if (a.state === "PROPOSED" && a.available && a.within_budget)
      buttons.push(action("Queue this test", "followup-run", a.action_id, "Uses this investigation’s original position and options with the changes above"));
    if (a.outcome?.investigation_id) buttons.push(action("Open result", "version", a.outcome.investigation_id));
    else if (a.job_id && a.state !== "SUBMITTING") buttons.push(action("Inspect job", "job", a.job_id, label(a.outcome?.job_state || a.state)));
    const cost = a.cost || {};
    return `<article class="followup">
      <header><h4>${h(a.title || label(a.kind))}</h4>${badge(selected ? "First choice" : label(a.outcome?.job_state || a.state),
        selected ? "good" : !a.available ? "warn" : "")}</header>
      ${para(a.rationale)}${para(a.unavailable_reason)}
      ${a.available ? facts([...request, ["Cutout cap", cost.new_products_max], ["Estimated transfer", cost.estimated_bytes ? `≈ ${number(cost.estimated_bytes / 1e6, 1)} MB before reuse` : "Unknown"],
        ["Expected value", label(a.expected_value)]]) : ""}
      ${a.state === "PROPOSED" && !a.within_budget ? para("Exceeds the remaining cutout budget.") : ""}
      ${details("How to tell the explanations apart", Object.entries(a.predictions || {}).map(([k, v]) => `<p class="compact"><strong>${h(label(k))}</strong> · ${h(v)}</p>`).join(""))}
      ${buttons.length ? stack(buttons) : ""}
    </article>`;
  };
  return `<h3>Follow-up plan</h3>
    ${para("Each test changes the settings shown. The budget reserves all requested cutouts because changing visits can shift the field centre. Cached files can reduce transfer.")}
    <form id="plan-budget" class="plan-budget"><label>Cutout budget <input name="budget" type="number" min="0" max="256" step="1" value="${h(budget.new_products)}" required></label>
    <span>${h(budget.committed)} committed</span><button class="quiet" type="submit">Update</button></form>
    ${para(data.stopping_reason)}
    ${items.map(view).join("")}
    ${details("Settings, predictions and identifiers", json(data))}`;
}
