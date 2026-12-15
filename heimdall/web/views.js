// Inspector pages: Quick answer -> Evidence -> Deeper dive -> History. They render backend records verbatim
// (claim types, statuses, gates); nothing scientific is recomputed in the browser.
import { action, badge, details, empty, facts, finite, group, h, json, label, list, number, obsAction, para, stack, table } from "./records.js";
import { nextChecks } from "./evidence-paths.js";
import { formatEpoch } from "./timeline.js";
import { controlLink, fieldControlView } from "./field-controls.js";
import { seriesEvidence } from "./variability-view.js";
import { motionView } from "./motion-view.js";
import { localFitView, predictionDetails } from "./fit-review.js";
import { sceneIndex } from "./scene-view.js";
import { repeatSummary } from "./repeat-view.js";
import { peakEntry, peakRunSummary } from "./peak-view.js";

const OUTCOME_TEXT = {
  LIMITED_BY_DATA: "Limited by data: the available observations cannot support this test. This is a complete outcome, not \"nothing found\".",
  NOT_ASSESSABLE: "Not assessable with the recorded inputs. This is not a non-detection.",
  INCONCLUSIVE: "Inconclusive: the evidence does not separate the competing explanations.",
  CANDIDATE: "Candidate: detection-shaped result from a method that is not validated on real data.",
  CONSISTENT_WITH: "Consistent with: not contradicted by the evidence. It is not the same as supported or confirmed.",
  MEASUREMENT: "Measurement: a recorded value with uncertainty. A forced flux is a measurement, not necessarily a detection.",
  NON_DETECTION: "Non-detection under the stated sensitivity.",
  UPPER_LIMIT: "Upper limit: the quantity is below the stated value.",
  BLOCKED: "Blocked: the analysis could not run. Earlier usable results are unaffected.",
  DETECTION: "Detection by a method validated for this use.",
};

export function plainClaim(type) { return OUTCOME_TEXT[type] || ""; }

export function value(v) {
  const fmt = (x) => Array.isArray(x) ? x.map((y) => number(y, 4)).join(", ") : finite(x) ? number(x, 4) : x ?? "—";
  return `${fmt(v.value)}${v.uncertainty != null ? ` ± ${fmt(v.uncertainty)}` : ""}${v.unit ? ` ${v.unit}` : ""}`;
}

export function statusChips(doc, claim) {
  const test = doc?.status?.test_status;
  const method = claim?.method_validation === "UNVALIDATED_ON_REAL_DATA" ? "Needs validation on real data" :
    label(claim?.method_validation?.state || claim?.method_validation || claim?.strength || "Not recorded");
  return `<div class="status-grid" role="list">
    <div role="listitem"><span>Execution (software)</span>${badge(label(doc?.status?.execution || "—"), "good")}</div>
    <div role="listitem"><span>Scientific test status</span>${badge(test === "PASSED" ? "Test completed" : label(test || "—"), "warn")}</div>
    ${claim ? `<div role="listitem"><span>Claim</span>${badge(label(claim.claim_type), "claim")}</div>
    <div role="listitem"><span>Method validity</span>${badge(method, "warn")}</div>` : ""}
  </div>`;
}

export function recheckView(doc, versions, compact = false) {
  const id = doc.investigation_id, branch = doc.recheck;
  if (!id || doc.run_id) return "";
  if (branch?.parent) {
    const status = obj => `${h(label(obj?.verdict || "Not run"))}<br><small>${h(obj?.version)}</small>`;
    const rows = ["motion","variability"].map(k => [label(k),status(branch.before?.[k]),status(branch.after?.[k])]);
    const body = para(branch.scope) + table(["Test","Original","Rechecked"],rows) +
      facts([["Measurement version",branch.measurement_methods_version],["Analysis version",branch.analysis_methods_version],
        ["Measurement settings",branch.measurement_config_hash],["Analysis settings",branch.analysis_config_hash],
        ["Measurements hash",branch.input_measurements_hash]]) +
      stack([action("Open original measurements","version",branch.parent,branch.parent),
        action("Compare versions","compare-parent",branch.parent)]);
    return `<div class="recheck-origin">${details("Local recheck · same observations",body)}</div>`;
  }
  if (!["COMPLETED","PARTIAL"].includes(doc.status?.execution) || !list(doc.measurements).some(m => m.status === "MEASURED")) return "";
  const children = list(versions?.versions).filter(v => v.recheck_of === id);
  const now = versions?.current_methods_version;
  const current = children.find(v => now && v.methods_version === now && v.config_hash === versions?.current_config_hash);
  if (current) return stack([action("Open rechecked measurements","version",current.investigation_id,"Same exposures · current analysis methods")]);
  if (compact && now === doc.methods_version && versions?.current_config_hash === doc.config_hash) return "";
  return stack([action("Recheck saved measurements","recheck",id,"Run current motion and brightness tests locally. Save a separate version and keep the original.")]);
}

export function answerPage(state) {
  const doc = state.doc || {};
  if (state.record?.kind === "field") return coveragePage(state);
  if (doc.run_id) return runAnswer(state);
  const claims = state.claims;
  const head = list(claims?.claims).find((c) => c.claim_id === claims?.headline_claim);
  const reading = head && claims?.reading?.claim_id === head.claim_id ? claims.reading : null;
  const synthetic = doc.data_origin === "SYNTHETIC";
  const latestUsable = state.versions?.latest_usable;
  const attempt = state.attempt;
  const failedAttempt = attempt && attempt.investigation_id !== doc.investigation_id && attempt.investigation_id !== latestUsable;
  return `${synthetic ? `<p class="synthetic-flag">SYNTHETIC · NOT REAL DATA</p>` : ""}
    <section class="quick-answer" aria-labelledby="qa-title"><h3 id="qa-title">${h(reading?.title || "Quick answer")}</h3>
      <p>${h(reading?.text || claims?.quick_answer || (state.panelErrors.claims ? "The evidence checks could not be loaded." : "Loading the gated answer…"))}</p>
      ${para(reading?.scope)}
      ${list(reading?.available).length ? stack(reading.available.map(item => action(item.title,"chart",item.chart,item.detail))) : ""}</section>
    ${repeatSummary(doc)}
    ${peakEntry(state)}
    <div class="recheck-actions">${recheckView(doc, state.versions, true)}</div>
    ${nextChecks(state)}
    ${sceneIndex(doc)}
    ${doc.target?.category === "VARIABLE_STAR" ? "" : motionView(doc)}
    ${statusChips(doc, head)}
    ${state.panelErrors.claims ? empty(`Claims unavailable: ${state.panelErrors.claims}`, true) : ""}
    ${head ? group("Claim details", `${details("Formal classification and scope", `<p class="claim-type">${h(head.claim_type)}${head.downgraded_from ? ` <small>(downgraded from ${h(head.downgraded_from)})</small>` : ""}</p>
      ${para(plainClaim(head.claim_type))}${para(head.statement)}`)}
      ${list(head.values).length ? table(["Quantity", "Value"], head.values.map((v) => [h(label(v.name || v.quantity)), h(value(v))])) : ""}
      <h4>What this does not establish</h4>${list(head.does_not_establish).map((x) => `<p class="compact">• ${h(x)}</p>`).join("") || para("Not stated.")}
      ${stack([action("Open the full claim and its gate checks", "claim", head.claim_id, `${list(head.gate?.checks).length} checks · ${head.gate?.passed ? "gate passed" : "gate failed"}`)])}`) : ""}
    ${!doc.recheck && doc.investigation_id && latestUsable && doc.investigation_id !== latestUsable ? `<p class="notice compact">You are viewing a pinned version. The latest usable result is ${h(latestUsable)}.</p>
      ${stack([action("Open the latest usable result", "version", latestUsable)])}` : ""}
    ${failedAttempt ? group("Latest attempt (did not replace this result)", para(`${attempt.investigation_id}: ${label(attempt.status?.execution)}. ${attempt.status?.reason || ""}`) +
      stack([action("Inspect the latest attempt", "version", attempt.investigation_id, "Separate from the usable result")])) : ""}
    ${facts([["Observations measured", doc.coverage?.n_measured], ["Epochs available", doc.coverage?.n_epochs], ["Epochs selected", doc.selection?.n_epochs_selected], ["Reference", doc.reference?.catalogue], ["Saved", doc.created_at?.slice(0, 19)?.replace("T", " ")], ["Data origin", doc.data_origin]])}
    ${doc.investigation_id ? group("Next", stack([action("Evidence behind this answer", "tab", "evidence"), action("Competing hypotheses and patterns", "tab", "deeper"),
      action("Download readable report (.md)", "export", "md"), action("Download structured report (.json)", "export", "json"),
      ...((doc.target?.target_id || state.record?.kind === "target") && doc.discovery?.source_id !== "local-fits" && !synthetic ? [action("Prepare a new run of this target", "submit-target", doc.target?.target_id || state.record?.id, "Explicit: may queue archive work")] : [])])) : ""}`;
}


function runAnswer(state) {
  const doc = state.doc;
  const candidates = list(doc.candidates);
  return `${doc.data_origin === "SYNTHETIC" ? `<p class="synthetic-flag">SYNTHETIC · NOT REAL DATA</p>` : ""}
    ${peakRunSummary(doc)}
    <section class="quick-answer"><h3>Field result</h3><p>${candidates.length} candidate${candidates.length === 1 ? "" : "s"} for review from ${list(doc.observations).length} observation records. ${candidates.length ? "Start with the highest-ranked candidate and inspect its contributing images. Rank measures review priority, not discovery probability." : "Check which images were usable and how faint a source the search could recover before interpreting this result."}</p></section>
    ${statusChips(doc)}
    ${controlLink(doc)}
    ${facts([["Observations", list(doc.observations).length], ["Pipeline detections", list(doc.detections).length], ["Associated sources", list(doc.sources).length], ["Candidates", candidates.length], ["Data origin", doc.data_origin]])}
    ${group("Candidates (review priority order)", stack(candidates.slice().sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9)).map((c) =>
      action(label(c.kind), "candidate", c.candidate_id, [c.attention_level ? `attention ${label(c.attention_level)}` : "", c.candidate?.validity?.state].filter(Boolean).join(" · "))), "No candidates were recorded in this run."))}
    ${list(doc.warnings).length ? group("Limitations", list(doc.warnings).map(para).join("")) : ""}
    ${group("Next", stack([action("Export the saved run (.json)", "export-run")]))}`;
}

function coveragePage(state) {
  const c = state.coverage;
  const f = state.record.field;
  if (!c) return state.panelErrors.coverage ? empty(`Coverage unavailable: ${state.panelErrors.coverage}`, true) : empty("Checking indexed coverage…");
  return `<section class="quick-answer"><h3>Coverage only</h3><p>${h(label(c.readiness))}. Browsing reads the metadata index; it has not downloaded images or run any analysis.</p></section>
    ${para(c.message || c.note)}
    ${action("Check other surveys here", "surveys", "", "Look for repeated infrared measurements and nearby sources")}
    ${facts([["Requested cone", `${number(f.ra, 5)}, ${number(f.dec, 5)} r=${number(f.radius, 3)}°`], ["Queried cone", c.queried_cone ? `r=${number(c.queried_cone.radius_deg, 3)}° (${c.queried_cone.snapped ? "snapped to grid" : "exact"})` : null],
      ["Indexed observations (metadata)", c.n_observations], ["Index as of", c.index_as_of], ["Rows loaded", list(c.observations).length]])}
    <p class="compact">Metadata coverage ≠ downloaded data ≠ analysed data. Run an investigation explicitly to analyse this region.</p>
    ${c.job?.job_id ? stack([action("Track the index preparation job", "job", c.job.job_id)]) : ""}
    ${group("Run an analysis (explicit)", stack([action("Blind field run of this region…", "run-dialog", "field"), action("Motion test at this position…", "run-dialog", "MOVING_OBJECT"), action("Variability test at this position…", "run-dialog", "VARIABLE_STAR")]))}`;
}

export function regionBlock(state) {
  const r = state.region;
  if (!r) return "";
  const counts = {};
  for (const i of r.items) counts[i.kind] = (counts[i.kind] || 0) + 1;
  const summary = Object.entries(counts).map(([k, n]) => `${n} ${label(k).toLowerCase()}${n === 1 ? "" : "s"}`).join(", ") || "nothing selectable";
  return `<section class="region-block" aria-labelledby="region-title"><div class="section-line"><h3 id="region-title">Region selection · ${h(summary)}</h3><button type="button" class="text-button" data-action="clear-region">Clear</button></div>
    <p class="compact">${h(label(r.mode))} selection of plotted records${r.hidden ? `; ${r.hidden} plotted record(s) hidden by filters are not included` : ""}. Order: candidates, observations, detections, sources, then identifier.</p>
    ${stack(r.items.slice(0, 200).map((i) => action(i.label || i.id, i.kind, i.id, label(i.kind))), "No plotted record falls inside the region.")}
    ${r.items.length > 200 ? para(`${r.items.length - 200} more not listed.`) : ""}</section>`;
}

export function samplingView(doc) {
  const s = doc.selection, coverage = doc.coverage;
  if (!s || !finite(s.n_selected) || !finite(s.n_available)) return "";
  const groups = list(s.groups);
  const pre=s.footprint_check;
  const counts = `${s.n_available} listed · ${s.n_selected} selected` +
    (finite(coverage?.n_measured) ? ` · ${coverage.n_measured} measured` : "") +
    (pre?.n_outside ? ` · ${pre.n_outside} likely outside the image` : "");
  const excluded = [s.n_duplicate_ids && `${s.n_duplicate_ids} duplicate ${s.n_duplicate_ids === 1 ? "entry" : "entries"}`,
    s.n_missing_time && `${s.n_missing_time} ${s.n_missing_time === 1 ? "entry" : "entries"} without dates`].filter(Boolean);
  const byEpoch = new Map();
  for (const row of groups) {
    if (!byEpoch.has(row.epoch)) byEpoch.set(row.epoch, []);
    byEpoch.get(row.epoch).push(row);
  }
  const dates = list(coverage?.epochs);
  const recorded = new Map([...list(doc.products), ...list(doc.measurements)].map(row => [row.obs_id, row]));
  const rows = [...byEpoch].map(([index, entries]) => {
    const start = dates.find(e => e.index === index)?.mjd_start;
    const ids = entries.flatMap(e => list(e.obs_ids));
    const total = entries.reduce((n,e) => n + e.n_available, 0);
    return [finite(start) ? number(start, 2) : `Epoch ${index+1}`,
      entries.map(e => `D${h(e.detector)} · ${list(e.obs_ids).length}/${e.n_available}`).join("<br>"),
      `<meter min="0" max="${total}" value="${ids.length}" aria-label="Selected fraction"></meter> ${ids.length}/${total}`];
  });
  const selected=new Set(list(s.priority_order));
  const footprint=pre ? para(`Image coverage at the predicted position · ${pre.n_interior} inside, ${pre.n_edge} near an edge, ${pre.n_outside} outside and ${pre.n_unknown} unknown. ${pre.n_selected_edge} edge image${pre.n_selected_edge === 1 ? "" : "s"} selected.`)+
    (list(pre.exceptions).length ? details("Which images are near or beyond an edge",para(pre.interpretation)+
      table(["Observation","Margin (″)","Allowance (″)","Selection"],pre.exceptions.map(r=>[
        h(r.obs_id),number(r.margin_arcsec,2),number(r.guard_arcsec,2),
        selected.has(r.obs_id)?"Selected":r.status==="OUTSIDE"?"Likely miss":"Edge fallback"
      ]))) : "") : "";
  const info = footprint + para(s.rule) + (excluded.length ? para(`Skipped ${excluded.join(" and ")}.`) : "") +
    (rows.length ? table(["Start MJD","Selected / eligible","Epoch total"], rows) : "") +
    (list(s.priority_order).length ? details("Selection order", stack(s.priority_order.map((id,i) => {
      const row = recorded.get(id), name = `${i+1} · ${id}`;
      return row ? obsAction(id, name, row.status ? label(row.status) : "Product only") : para(`${name} · Unavailable`);
    }))) : "");
  return group("Exposure selection", para(counts) + details("How visits and detectors were sampled", info));
}

export function evidencePage(state, matches) {
  const doc = state.doc || {};
  const rows = list(doc.measurements || doc.observations || state.coverage?.observations);
  const shown = rows.filter((r) => matches(r));
  const manifest = doc.input_manifest?.manifest_id;
  const claims = list(state.claims?.claims);
  return `${regionBlock(state)}
    ${samplingView(doc)}
    ${doc.target?.category === "VARIABLE_STAR" ? motionView(doc) : ""}
    ${seriesEvidence(doc)}
    ${claims.length ? group("Claims (gated)", table(["Analysis", "Claim type", "Strength", "Gate"], claims.map((c) =>
      [h(label(c.analysis)), `<button type="button" class="text-button" data-action="claim" data-id="${h(c.claim_id)}">${h(c.claim_type)}</button>`, h(label(c.strength || "—")), c.gate?.passed ? "passed" : `failed: ${h(list(c.gate?.failed_required).join(", "))}`]))) : ""}
    ${list(doc.evidence).length ? group("Evidence records", (archivedCoordinateFit(doc) ? para("Archived evidence. Catalogue motion comparisons in this version assumed a fixed coordinate. The current claim uses the measured positions only.") : "") + table(["Evidence", "Statement", "Group"], doc.evidence.map((e) =>
      [`<button type="button" class="text-button" data-action="reference" data-id="evidence[${h(e.evidence_id)}]">${h(e.evidence_id)}</button>`, h(e.statement || e.name), h(e.dependency_group || "—")]))) : ""}
    ${group(`Observations and measurements (${shown.length} of ${rows.length} shown)`, rows.length && !shown.length ? empty("Every record is hidden by the current filters.") :
      table(["Observation", "Detector", "MJD", "λ (µm)", "State"], shown.slice(0, state.rowLimit || 400).map((m) => [
        `<button type="button" class="text-button" data-action="observation" data-id="${h(m.obs_id)}" ${state.selection?.id === m.obs_id ? 'aria-current="true"' : ""}>${h(m.obs_id)}</button>`,
        h(m.detector ?? m.meta?.detector ?? "—"), number(m.mjd ?? m.meta?.mjd_avg ?? m.t_min_mjd, 5), number(m.wavelength_um, 4),
        h(m.status ?? (m.included == null ? "Indexed" : m.included ? "Included" : "Excluded"))])) + (shown.length > (state.rowLimit || 400)
        ? `<p class="compact">${shown.length - (state.rowLimit || 400)} more rows. <button type="button" class="text-button" data-action="more-rows">Show 400 more</button></p>` : ""))}
    ${group("Reproduce", `${manifest ? stack([action("Open frozen input manifest", "manifest", manifest)]) : para("No frozen manifest: this record predates the data service; inputs are identified by product checksums.")}
      ${facts([["Methods version", doc.methods_version], ["Software version", doc.software_version ?? doc.provenance?.software_version], ["Config hash", doc.config_hash], ["Results hash", doc.results_hash]])}
      ${doc.reproduce ? `<pre>${h(doc.reproduce)}</pre>` : ""}`)}`;
}

function archivedCoordinateFit(doc) {
  const m = doc.analyses?.motion;
  return doc.reference?.status === "COORDINATE_ONLY" && m?.status === "COMPLETED" && m.catalogue_comparison_available == null;
}

export function hypothesesGrid(doc, spatial) {
  const legacy = new Set(list(spatial?.legacy_gaia_only_exclusions));
  const hyps = list(doc.hypotheses).map(x => {
    if (archivedCoordinateFit(doc) && ["catalogue_motion", "uncatalogued_mover", "registration_artifact", "stationary", "insufficient_evidence"].includes(x.slug)) {
      return { ...x, status: "NOT_ASSESSABLE", summary: "This archived assessment assumed a catalogue track at the requested position. Rerun the investigation to assess motion and its alternatives.",
        supporting_evidence: [], contradicting_evidence: [], tests_run: [], tests_unavailable: [], assumptions: [], limitations: [], suggested_next_step: "", archived: x };
    }
    if (!legacy.has(x.slug)) return x;
    const check = spatial.quantities.contamination_summary;
    return { ...x, status: "CANNOT_EXCLUDE", summary: check.summary + " Unresolved infrared sources can still contribute flux.",
      tests_run: check.search_available ? x.tests_run : [], archived: x };
  });
  if (!hyps.length) return empty("No target hypothesis record. Field candidates carry their own competing explanations (open a candidate).");
  const evidence = new Map(list(doc.evidence).map((e) => [e.evidence_id, e]));
  const open = hyps.filter((x) => ["CANNOT_EXCLUDE", "NOT_ASSESSABLE"].includes(x.status)).map((x) => x.title || x.slug);
  const ev = (id, kind) => {
    const e = evidence.get(id);
    return `<li><button type="button" class="text-button" data-action="reference" data-id="evidence[${h(id)}]">${h(id)}</button> <span class="ev-${kind}">${kind}</span>${e ? `<small>${h(e.statement || "")}${e.dependency_group ? ` · group ${h(e.dependency_group)}` : ""}</small>` : ""}</li>`;
  };
  return `${open.length ? `<p class="notice compact">Open alternatives (not excluded): ${h(open.join("; "))}. A SUPPORTED hypothesis is favoured only over the alternatives that were tested.</p>` : ""}
    <div class="hyp-grid">${hyps.map((x) => `<article class="hyp" aria-label="${h(x.title || x.slug)}">
      <header><h4>${h(x.title || x.slug)}</h4>${badge(x.status, x.status === "SUPPORTED" ? "good" : "warn")}</header>
      ${para(x.summary)}
      ${x.archived ? details("Original saved assessment", json(x.archived)) : ""}
      <h5>Supporting</h5><ul>${list(x.supporting_evidence).map((id) => ev(id, "supports")).join("") || "<li class=\"compact\">None recorded</li>"}</ul>
      <h5>Contradicting</h5><ul>${list(x.contradicting_evidence).map((id) => ev(id, "contradicts")).join("") || "<li class=\"compact\">None recorded</li>"}</ul>
      ${list(x.tests_run).length ? `<h5>Tests run</h5><p class="compact">${h(x.tests_run.join("; "))}</p>` : ""}
      ${list(x.tests_unavailable).length ? `<h5>Tests unavailable</h5>${x.tests_unavailable.map((t) => para(typeof t === "string" ? t : `${t.test || t.name}: ${t.reason || ""}`)).join("")}` : ""}
      ${list(x.assumptions).length ? `<h5>Assumptions</h5><p class="compact">${h(x.assumptions.join("; "))}</p>` : ""}
      ${list(x.limitations).length ? `<h5>Limitations</h5><p class="compact">${h(x.limitations.join("; "))}</p>` : ""}
      ${x.suggested_next_step ? `<h5>Discriminating next step</h5>${para(x.suggested_next_step)}` : ""}
    </article>`).join("")}</div>`;
}

export function deeperPage(state) {
  const doc = state.doc || {};
  if (doc.run_id) return fieldControlView(doc) + (list(doc.candidates).length ? group("Candidate evidence", stack([
    action("Review candidates", "tab", "answer", "Evidence graphs, dependencies and competing explanations")])) : "");
  const p = state.patterns;
  const dims = list(p?.dimensions);
  return `${group("Competing hypotheses", hypothesesGrid(doc, dims.find(d => d.dimension === "spatial")))}
    ${group("Patterns across dimensions", state.panelErrors.patterns ? empty(`Patterns unavailable: ${state.panelErrors.patterns}`, true) :
      `<div class="dims">${dims.map((d) => `<button type="button" class="dim" data-action="dimension" data-id="${h(d.dimension)}"><strong>${h(label(d.dimension))}</strong>${badge(label(d.status), ["NOT_RUN", "NOT_ASSESSABLE", "INSUFFICIENT_INPUTS"].includes(d.status) ? "warn" : "good")}<small>${h(d.finding || d.reason || "")}</small></button>`).join("")}</div>
      ${list(p?.missing).length ? para(`Missing dimensions: ${p.missing.map((m) => `${m.dimension}${m.reason ? ` (${m.reason})` : ""}`).join("; ")}.`) : ""}
      ${para(p?.cross_dimension?.note)}`)}
    ${doc.investigation_id && doc.data_origin !== "SYNTHETIC" && doc.discovery?.source_id !== "local-fits" ? group("Follow-up plan", stack([action("Open discriminating follow-up actions", "followup", doc.investigation_id, "Hypotheses distinguished, cost, budget, stopping reason")])) : ""}
    ${group("Not available in this backend", list(state.capabilities?.not_available).length
      ? table(["Analysis", "State", "Why"], state.capabilities.not_available.map((n) => [h(label(n.id)), h(label(n.state)), h(n.reason)]))
      : para("Capabilities could not be loaded. Composition and thermal interpretation, period search and cross-detector stacking are not offered without them."))}`;
}

export function notesBlock(state) {
  const record = state.doc?.investigation_id || state.doc?.run_id;
  if (!record) return "";
  const notes = list(state.notes?.notes);
  return group("Human review notes", `<p class="compact">Annotations by people reviewing this record. They are not claims, verdicts or evidence and change no result. Notes are append-only; a new note can supersede an older one, and both stay visible.</p>
    ${state.panelErrors.notes ? empty(`Notes unavailable: ${state.panelErrors.notes}`, true) : ""}
    ${notes.map((n) => `<article class="note${n.superseded ? " superseded" : ""}"><header>${badge("Human note", "note")}${n.superseded ? badge("Superseded", "warn") : ""}<small>${h(n.created_at)}${n.author ? ` · ${h(n.author)}` : ""}${n.about ? ` · about ${h(n.about)}` : ""}</small></header><p>${h(n.text)}</p></article>`).join("") || (state.notes ? para("No review notes yet.") : para("Loading notes…"))}
    <form id="note-form" class="note-form"><label>Note <textarea name="text" rows="3" maxlength="4000" required></textarea></label>
      <div class="field-grid"><label>Your name (optional) <input name="author" maxlength="80"></label>
      ${notes.length ? `<label>Supersedes <select name="supersedes"><option value="">Nothing</option>${notes.map((n) => `<option value="${h(n.note_id)}">${h(n.created_at)} · ${h(n.text.slice(0, 40))}</option>`).join("")}</select></label>` : ""}</div>
      ${state.selection ? `<label class="inline"><input type="checkbox" name="about" checked> About the current selection (${h(state.selection.kind)} ${h(state.selection.id)})</label>` : ""}
      <p class="field-error" role="alert"></p><button type="submit" class="quiet">Save note</button></form>`);
}

export function historyPage(state) {
  const doc = state.doc || {};
  if (doc.run_id) {
    const others = list(state.runs).filter((r) => r.run_id !== doc.run_id);
    return `<h3>Saved field runs</h3>${stack(list(state.runs).map((r) => action(r.run_id, "run", r.run_id, [r.run_id === doc.run_id ? "Viewing" : "", label(r.data_origin), label(r.status?.execution)].filter(Boolean).join(" · "))), "No saved runs.")}
      ${others.length ? compareForm(doc.run_id, others.map((r) => r.run_id)) : ""}${notesBlock(state)}`;
  }
  const versions = list(state.versions?.versions);
  const current = doc.investigation_id;
  return `<h3>Immutable versions</h3>
    ${recheckView(doc, state.versions)}
    <p class="compact">Latest usable, latest attempt and the viewed version are separate. A blocked rerun never replaces the usable result.</p>
    ${stack(versions.map((v) => action(v.investigation_id, "version", v.investigation_id, [v.is_latest_usable ? "Latest usable" : "", v.is_latest_attempt ? "Latest attempt" : "",
      v.investigation_id === current ? "Viewing" : "", v.recheck_of ? `Recheck of ${v.recheck_of}` : "",
      v.superseded_by ? `Superseded by ${v.superseded_by}` : "", v.supersession_reason ? `Why: ${v.supersession_reason}` : "",
      `${label(v.status?.execution)} / ${label(v.status?.test_status)}`, v.created_at?.slice(0, 10)].filter(Boolean).join(" · "))), "No saved versions.")}
    ${versions.length > 1 ? compareForm(current, versions.map((v) => v.investigation_id).filter((x) => x !== current)) : ""}
    ${notesBlock(state)}`;
}

function compareForm(current, others) {
  return group("Compare with this record", `<label for="compare-version" class="compact">Other saved record</label>
    <select id="compare-version">${others.map((id) => `<option value="${h(id)}">${h(id)}</option>`).join("")}</select>
    <div class="content-group"><button class="quiet" type="button" data-action="compare" data-id="${h(current)}">Compare</button></div>`);
}

export function compareView(data) {
  const st = data.comparability?.status;
  const head = `<h3>Comparison</h3>${badge(st, st === "NOT_COMPARABLE" ? "warn" : "good")}
    ${facts([["A", data.a?.id || data.a], ["B", data.b?.id || data.b], ["Shared inputs", data.inputs?.shared_products], ["Only in A", list(data.inputs?.only_a).length], ["Only in B", list(data.inputs?.only_b).length],
      ["Methods A", data.methods?.a ? JSON.stringify(data.methods.a) : null], ["Methods B", data.methods?.b ? JSON.stringify(data.methods.b) : null],
      ["Supersession", data.supersession ? (data.supersession.b_supersedes_a ? `B supersedes A: ${data.supersession.reason}` : data.supersession.reason || "No supersession link") : null]])}
    ${para(data.claims_note)}
    ${list(data.comparability?.reasons).map((r) => para(typeof r === "string" ? r : JSON.stringify(r))).join("")}`;
  if (st === "NOT_COMPARABLE" || data.changes == null) {
    return `${head}<p class="notice compact">No changes are computed for a non-comparable pair; any apparent difference would not be a valid inference.</p>${details("Comparison record", json(data))}`;
  }
  const rows = [];
  const walk = (obj, path = "") => {
    if (obj && typeof obj === "object" && !Array.isArray(obj) && !("a" in obj && "b" in obj)) for (const [k, v] of Object.entries(obj)) walk(v, path ? `${path}.${k}` : k);
    else if (obj && typeof obj === "object" && "a" in obj && "b" in obj) rows.push([h(path), h(JSON.stringify(obj.a)), h(JSON.stringify(obj.b))]);
    else rows.push([h(path), "", h(JSON.stringify(obj))]);
  };
  walk(data.changes);
  return `${head}${st === "COMPARABLE_WITH_LIMITATIONS" ? `<p class="notice compact">Comparable with limitations: read every change with the caveats above.</p>` : ""}
    ${group("Recorded changes", table(["Field", "A", "B"], rows.slice(0, 300)))}${details("Comparison record", json(data))}`;
}

export function jobView(entry) {
  const s = entry.summary || {};
  const err = entry.error;
  return `<article class="job" aria-label="${h(entry.id)}">
    <header><span class="mono">${h(entry.id)}</span>${badge(label(s.state || "Checking"), s.terminal ? (s.result ? "good" : "warn") : "")}</header>
    ${entry.label ? para(entry.label) : ""}
    ${facts([["Waiting on", s.waitingOn], ["Next attempt", s.nextAttempt], ["Last server update", s.updatedAt], ["Last checked", entry.checkedAt],
      ["Must resubmit", s.state ? (s.mustResubmit ? "Yes: the service stopped retrying" : "No: the service owns retries") : null]])}
    ${s.reason ? para(s.reason) : ""}${s.message ? para(s.message) : ""}
    ${s.dormant ? para(`Archive outage: automatic recovery is active${s.recovery?.until ? ` until ${s.recovery.until}` : ""}. This is an availability state, not a scientific result.`) : ""}
    ${err ? empty(`Last poll failed: ${err.message}. Polling continues${err.kind === "offline" ? " when you are back online" : ""}.`, true) : ""}
    <div class="stack">${s.result ? action(`Open result ${s.result.id}`, s.result.kind, s.result.id) : ""}
      ${!s.terminal ? action("Cancel this job", "cancel-job", entry.id, "Shared prerequisite jobs are not cancelled") : ""}
      ${action("Stop tracking in this browser", "forget-job", entry.id, "The server job is unaffected")}</div>
    ${s.events?.length ? details(`Job history (${s.events.length} events)`, table(["At", "From", "To", "Reason"], s.events.slice(-20).reverse().map((e) => [h(e.at), h(e.from_state || ""), h(e.to_state || e.state || ""), h(e.reason || "")]))) : ""}
  </article>`;
}

export { obsAction };

export function sensitivityView(data) {
  const pct = value => `${(value * 100).toFixed(1)}%`;
  const series = list(data.series);
  const tested = series.filter(s => finite(s.phase_mean_power));
  const results = tested.map(s => {
    const name = `D${h(s.detector)} · ${number(s.wavelength_um, 3)} µm`;
    return [name, String(s.n_points), `${number(s.baseline_days, 1)} d`,
      `<meter min="0" max="1" value="${s.phase_mean_power}" aria-label="Mean power"></meter> ${pct(s.phase_mean_power)}`,
      `${pct(s.phase_min_power)}–${pct(s.phase_max_power)}`];
  });
  return `<h3>Cadence sensitivity</h3><p>Estimate how often the recorded visits would distinguish a hypothetical sinusoidal brightness change from constant flux.</p>
    <form id="cadence-form" class="field-grid"><label>Period (days)<input type="number" name="period" min="0.01" max="36525" step="any" required value="${h(data.period_days)}"></label>
    <label>Semi-amplitude (% of mean flux)<input type="number" name="amplitude" min="0" max="100" step="any" required value="${h(data.semi_amplitude_pct)}"></label>
    <button type="submit" class="quiet">Calculate</button></form>
    ${results.length ? table(["Passband", "Exposures", "Baseline", "Mean power", "Range across phases"], results) : empty("No eligible passband series in this investigation.")}
    <p class="compact">Each exposure contributes its recorded time and flux error. Mean power averages over ${h(data.n_sampled_phases)} starting phases at a ${pct(data.false_alarm_per_series)} false-alarm threshold for each series.</p>
    ${para(data.assumptions)}
    ${series.map(s => details(`${h(s.series_id)} · ${s.reason ? "Unavailable" : "Inputs"}`,
      (s.reason ? para(s.reason) : facts([["Reference flux", `${number(s.reference_flux_ujy)} µJy`], ["Model semi-amplitude", `${number(s.semi_amplitude_ujy)} µJy`], ["Comparability", s.comparability]])) +
      stack(list(s.obs_ids).filter(Boolean).map(id => obsAction(id))))).join("")}`;
}

export function rankingBenchmarkView(result) {
  const pct = p => `${(100 * p).toFixed(1)}%`;
  const test = result.design;
  const falseAlarms = result.false_positive_rate_heldout;
  const drift = result.drift_check_example;
  const rows = result.strata.map(r => [h(label(r.shape)), pct(r.fractional_amplitude),
    pct(r.robust_outlier.fraction), pct(r.chi2_scaled.fraction), String(r.paired.model_only),
    String(r.paired.baseline_only), r.paired.holm_p.toPrecision(3)]);
  return `<p><strong>Simulated light curves</strong> · ${h(test.n_epochs)} epochs per series, ${h(test.n_eval_per_stratum)} injections per setting.</p>
    ${para(result.adopt_robust_outlier_into_scoring ? "The model met the simulated recovery criterion." : "The experimental nearest-neighbour ranker did not meet the simulated recovery criterion. The workbench uses the chi-square rule.")}
    ${facts([["False alarms on held-out constant sources · ML", pct(falseAlarms.robust_outlier.fraction)],
      ["False alarms on held-out constant sources · chi-square", pct(falseAlarms.chi2_scaled.fraction)]])}
    ${table(["Shape", "Amplitude", "ML recovery", "χ² recovery", "ML only", "χ² only", "Adjusted p"], rows)}
    <p class="compact">The two “only” columns count injections recovered by one method alone. The paired exact test uses these counts. Holm adjustment covers all tested signal settings.</p>
    ${group("Noise shift", para(`The fraction above the training distance threshold was ${pct(drift.same_distribution.fraction_beyond_training_p99)} at the original noise level and ${pct(drift.doubled_systematics.fraction_beyond_training_p99)} after doubling the noise factor.`))}
    ${para("Validation on labelled astronomical observations is still outstanding.")}
    ${details("Benchmark parameters and full results", json(result))}`;
}

function samplingDiagram(gap, doc) {
  const ids = new Set(list(doc?.measurements).map(m => m.obs_id));
  const samples = list(doc?.analyses?.motion?.track).filter(p => finite(p.mjd) && ids.has(p.obs_id));
  if (samples.length < 2 || gap.baseline_days <= 0) return "";
  const first = samples.reduce((earliest, p) => Math.min(earliest, p.mjd), Infinity);
  const x = t => (4 + 312 * (t - first) / gap.baseline_days).toFixed(2);
  const ticks = samples.map(p => `<line x1="${x(p.mjd)}" x2="${x(p.mjd)}" y1="18" y2="29"><title>${h(p.obs_id)} · ${h(formatEpoch(p.mjd))}</title></line>`).join("");
  return `<figure class="sampling-diagram"><svg viewBox="0 0 320 34" role="img" aria-label="Fitted exposure times with the largest gap highlighted">
    <line class="sampling-axis" x1="4" x2="316" y1="24" y2="24"/>${ticks}
    <path class="sampling-gap" d="M${x(gap.from_mjd)} 17 v-8 H${x(gap.to_mjd)} v8"/></svg>
    <figcaption>Each tick marks a fitted exposure. The bracket spans ${number(gap.gap_days, 1)} days.</figcaption></figure>`;
}

export function exposureReviewView(report, doc) {
  const fit = report.image_fit, gap = report.motion_sampling;
  const skyButton = id => action(id, "review-exposure", id);
  const origin = { REAL: "Survey data", SYNTHETIC: "Synthetic data" }[report.data_origin] || report.data_origin || "Origin unrecorded";
  const output = [para(`${report.n_exposures} saved exposures · ${origin}`)];
  if (gap) output.push(group("Motion sampling", gap.reason ? para(gap.reason) :
    samplingDiagram(gap, doc) + para(`Largest gap in the ${gap.baseline_days.toFixed(1)}-day fitted track.`) +
    stack([action("Show exposure before gap", "review-exposure", gap.from_obs, formatEpoch(gap.from_mjd)),
      action("Show exposure after gap", "review-exposure", gap.to_obs, formatEpoch(gap.to_mjd)),
      action("Compare endpoint images", "review-compare", gap.to_obs, "Inspect both FITS exposures on one sky grid")])));
  if (fit) {
    const flagged = fit.ranked.filter(x => x.flagged).length;
    const summary = fit.ranked.length ? `${fit.ranked.length} exposures have matching controls. ${flagged} crossed the exploratory review threshold.`
      : "No exposure qualified for a comparison. Expand the exposure list for the recorded reasons.";
    const method = fit.learning ? "A flag requires peers spanning the target S/N, a fit worse than the nearest three and at least twice the predicted reduced χ². Expand a row for the prediction and controls." :
      "The original review flagged fits above all three nearest stars in S/N and at least twice their median reduced χ².";
    const changes=fit.ranked.filter(r=>r.method_disagreement || r.peer_check?.changes.length);
    const sensitivity=changes.length?para(`The review decision depends on the comparison stars in ${changes.length} of ${fit.ranked.length} images. Look for Δ and inspect the omitted stars.`):"";
    output.push(group("Point-source image fits", para(summary) + sensitivity +
      (fit.ranked.length ? para(method) + para(fit.limitation) : "") + fit.ranked.map(x => details(`${x.obs_id} · ${(x.review_ratio ?? x.ratio).toFixed(2)}× expected${x.flagged ? " · flagged" : x.bracketed === false ? " · one-sided" : ""}${changes.includes(x)?" · Δ":""}`,
        predictionDetails(x) +
        facts([["Target reduced χ²", number(x.target_chi2_red, 3)], ["Target signal-to-noise", number(x.target_snr)], ["Eligible comparison stars", x.n_matched]]) +
        table(["Star", "Gaia DR3 source", "Signal-to-noise", "Wavelength (µm)", "Reduced χ²"], x.controls.map((c, i) => [String.fromCharCode(65 + i), h(c.gaia_source_id), number(c.snr), number(c.wavelength_um, 4), number(c.chi2_red, 3)])) +
        action("Show target and comparison stars", "review-exposure", x.obs_id))).join("") +
      (fit.skipped.length ? details(`Exposures without a comparison (${fit.skipped.length})`, table(["Exposure", "Reason"], fit.skipped.map(x => [skyButton(x.obs_id), h(x.reason)]))) : "")));
    output.push(localFitView(fit, doc));
  }
  output.push(details("Method and source record", json({ version: report.method_version, investigation: report.investigation_id, scope: report.scope, review: report.review_id })));
  return output.join("");
}
