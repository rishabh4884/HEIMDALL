import { comparisonStars, firstReviewExposure, reportFinding, reviewScopes, reviewStars, pinnedQuery, reviewFindings, savedPins, savePin } from "./deep-dive.js";
import { belongsToRegion, directoryMatch, outlineCamera } from "./directory.js";
import { SkyMap, deltaRA } from "./sky.js";
import { wavelengths, equatorialToGalactic } from "./hips.js";
import { renderChart } from "./charts.js";
import { measurementWindow } from "./measurement-window.js";
import { bindPixels } from "./scene-view.js";
import { sceneWindow } from "./scene-window.js";
import { nativeLayer } from "./exposure-layer.js";
import { activeRepeat } from "./repeat-view.js";
import { repeatSky } from "./repeat-sky.js";
import { peakTool } from "./peak-tool.js";
import { peakEntry } from "./peak-view.js";
import { savedFieldList, savedStudies } from "./saved-fields.js";
import { createSurveyTool } from "./survey-tool.js";
import { diveTrace } from "./dive-trace.js";
import { repeatFindings } from "./trace-plan.js";
import { ApiClient, describe, isAbort, FAILURE } from "./api.js";
import { DEFAULT_LAYERS, LAYERS, identify, investigationTarget, orderItems, parse, parseCoordinates, serialize, targetOfVersion } from "./state.js";
import { JobTracker } from "./jobs.js";
import { allPlanes, exposurePlane, fractionalChannel, measurementMarks, planeInfo, CHANNELS, DETECTOR_RANGE_UM } from "./bands.js";
import { buildEpochs, dwell, findEpoch, formatEpoch, gaps, positions } from "./timeline.js";
import { TwinView } from "./twin.js";
import { action, badge, details, empty, facts, finite, h, json, label, list, number, para, productFor, stack, svg, table, traceView } from "./records.js";
import { answerPage, compareView, exposureReviewView, deeperPage, evidencePage, historyPage, jobView, rankingBenchmarkView, sensitivityView } from "./views.js";
import { followupView, inspectPath, referenceView, inputView } from "./evidence-paths.js";

const $ = (id) => document.getElementById(id);
const client = new ApiClient();
const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const state = {
  targets: [], runs: [], groups: [], library: "targets", tab: "answer", chart: "motion", axis: 0, trace: [], traceIndex: -1, tableView: false,
  filters: {}, layers: Object.fromEntries(LAYERS.map((l) => [l, DEFAULT_LAYERS.has(l)])), inventory: [], plane: 2, wavelengths: [],
  record: null, doc: null, claims: null, patterns: null, versions: null, attempt: null, map: null, coverage: null, panelErrors: {},
  selection: null, region: null, frame: null, spacing: "elapsed", speed: 1, separated: false, twinPair: null, gen: 0, health: null, capabilities: null,
};
const layerOptions = [
  ["survey", "SPHEREx DR1 image (display mosaic)", "coverage"], ["grid", "Coordinate grid", ""], ["planes", "Galactic equator & ecliptic (computed)", "planes"],
  ["constellations", "IAU constellation boundaries (CDS VI/49)", ""],
  ["reference", "Catalogue or target position", "track"], ["coverage", "Observation footprints", "coverage"], ["detections", "Measured centroids / detections", "measure"],
  ["sources", "Associated sources", ""], ["candidates", "Candidates (review priority)", "candidate"], ["tracks", "Time-ordered linkages (not orbits)", "track"],
  ["associations", "Source membership", ""], ["catalogue", "Catalogue context", ""], ["inventory", "Indexed sky partitions (metadata only)", "coverage"],
];
const ATLAS = [266.40499, -28.93617, 360];
const INITIAL_SEARCH = location.search;
const announce = (text) => { $("announcer").textContent = ""; requestAnimationFrame(() => { $("announcer").textContent = text; }); };

// ---------------------------------------------------------------- sky
const sky = new SkyMap($("sky"), onCamera, pick, $("map-tooltip"), (text) => {
  const status = planeInfo(state.plane).blank && !text.startsWith("Loading") ? `${text} · dichroic plane intentionally blank` : text;
  const offline = state.health?.offline && text.includes("unavailable") ? " · offline: only cached imagery" : "";
  if ($("image-status").textContent !== status + offline) $("image-status").textContent = status + offline;
}, () => {}, onRegion);
const twin = new TwinView($("twin"), client, announce);
twin.onPair = (pair) => { state.twinPair = pair; syncUrl(false); };
twin.onWindow = pop => openPanel(pop ? "none" : "twin");
twin.onLocate = id => select("observation", id, {keepPanel:true});
twin.onExport = pair => download(JSON.stringify(pair,null,2), "heimdall-pair.json", "application/json");
const jobs = new JobTracker({ client, onChange: jobChanged });

const measurements = measurementWindow({
  state, matches, changeChart, toggleTable,
  act: el => el.dataset.action === "chart" ? changeChart(el.dataset.id) : runAction(el),
  onBlocked: () => { $("window-status").textContent = "The browser blocked the window. Measurements are available here. Allow pop-ups for this workbench to open it separately."; },
});

const surveys = createSurveyTool({ client, state, sky, openPanel, fieldCenter, download, stopPlayback,
  openField: (ra, dec) => openRecord("field", null, { field: { ra, dec, radius: .05 } }) });

const native = nativeLayer({ sky,client,state,matches,root:$("native-layer"),inspect:id=>select("observation",id) });
const repeats = repeatSky({sky,state,root:$("repeat-focus"),openPanel,openTray,refresh:renderVisuals,announce,
  play,stop:stopPlayback,inspect:(id,step)=>select("observation",id,{keepPanel:step,step})});
const peaks=peakTool({state,sky,native,client,root:$("peak-focus"),dialog:$("dialog"),openDialog,
  dialogContent:(...args)=>dialogContent(...args),submit,matches,play,stop:stopPlayback,
  inspect:(id,step)=>select("observation",id,{keepPanel:step,step}),
  begin() {
    stopPlayback(); repeats.close(); tracer.stop(); clearFinding();
    state.compare=null;
    openPanel("none"); openTray(null);
  },
  advance(kind,version,band) {
    if (kind==="original") return openRecord("version",version);
    if (state.doc?.investigation_id!==version) return;
    if (kind==="surveys") return openPanel("surveys");
    if (kind==="followup") {openPanel("investigations"); return planFollowup();}
    openPanel("charts");
    changeChart(list(state.doc.analyses?.variability?.signed_repeats?.bands).length?"repeats":"flux",band);
  },
  refresh:renderVisuals,syncUrl,announce,notice,download});
const scenes = sceneWindow({ state, matches, current:native.current, probe:native.point, onOpen: () => openPanel("none"), select(id) {
  const m = list(state.doc?.measurements).find(row => row.obs_id === id && matches(row));
  if (!m?.local_scene?.stamp) return;
  select("observation",id,{keepPanel:true});
} });

const tracer = diveTrace({
  sky,native,state,root:$("dive-trace"),tag:$("dive-cue"),pointer:$("dive-pointer"),
  available:$("finding-trace"),openPanel,sync:()=>syncUrl(false),positionFinding,
  fits(id,point) {
    if (!scenes.open(id,point)) {
      tracer.stop(true);
      notice("Window blocked. The same pixel fits are available with the exposure.");
      select("observation",id);
    }
  },
  repeat(id) {
    changeChart("repeats",id);
    repeats.open("repeat-map",id);
  },
  pair(pair) {
    const ids=new Set(twinContext().candidates.map(c=>c.obs_id));
    if (!ids.has(pair.a)||!ids.has(pair.b)) return notice("Only one endpoint has an image. Inspect the motion report.");
    state.twinPair=pair;
    twin.setContext(twinContext());
    openPanel("twin");
    syncUrl(true);
  }
});

function changeChart(kind, series = "") {
  peaks.close();
  repeats.close();
  state.series = kind==="repeats" ? activeRepeat(state.doc,series)?.band_id || "" :
    kind === "flux" && list(state.doc?.analyses?.variability?.series).some(s => s.series_id === series) ? series : "";
  state.chart = kind;
  renderVisuals();
  syncUrl(false);
}
function toggleTable() { state.tableView = !state.tableView; renderVisuals(); syncUrl(false); }

let cameraTimer;
function onCamera(view) {
  const digits = view.span < .02 ? 5 : view.span < 1 ? 3 : 2;
  $("coordinates").textContent = `RA ${view.ra.toFixed(digits)}° · Dec ${view.dec >= 0 ? "+" : ""}${view.dec.toFixed(digits)}°`;
  $("field-size").textContent = view.span === 360 ? "Full sky · 360°" : `Zoom ${number(360 / view.span, 1)}×`;
  $("map-mode").textContent = view.span === 360 ? "Galactic · Hammer (all sky)" : "Recentred Hammer · orientation shown by compass";
  $("all-sky").setAttribute("aria-pressed", view.span === 360);
  $("map-stage").dataset.fullSky = view.span === 360;
  requestAnimationFrame(updateCompass);
  if (state.reviewFocus) {
    tracer.viewChanged();
    requestAnimationFrame(positionFinding);
  }
  clearTimeout(cameraTimer);
  if (!tracer.busy()) cameraTimer = setTimeout(() => syncUrl(false), 400);
}

function updateCompass() {
  const o = sky.orientation();
  const full = sky.view.span === 360;
  $("map-compass").hidden = full;
  $("scale-bar").hidden = full;
  if (full) return;
  const set = (id, [x, y], len) => { $(id).setAttribute("x2", x * len); $(id).setAttribute("y2", y * len); };
  set("compass-n", o.north, 20); set("compass-e", o.east, 20);
  $("compass-nl").setAttribute("x", o.north[0] * 26); $("compass-nl").setAttribute("y", o.north[1] * 26 + 4);
  $("compass-el").setAttribute("x", o.east[0] * 26); $("compass-el").setAttribute("y", o.east[1] * 26 + 4);
  const target = 90 / o.pxPerDeg; // degrees spanned by ~90 px
  const nice = [1 / 3600, 2 / 3600, 5 / 3600, 10 / 3600, 30 / 3600, 1 / 60, 2 / 60, 5 / 60, 10 / 60, 30 / 60, 1, 2, 5, 10, 20, 45].reverse().find((d) => d <= target) || 1 / 3600;
  $("scale-bar").querySelector("i").style.width = `${Math.round(nice * o.pxPerDeg)}px`;
  $("scale-bar").querySelector("span").textContent = nice >= 1 ? `${nice}°` : nice >= 1 / 60 ? `${Math.round(nice * 60)}′` : `${Math.round(nice * 3600)}″`;
}

// ---------------------------------------------------------------- URL and history
function viewState() {
  const report = state.reviewFocus?.report || (state.trace[state.traceIndex]?.kind === "exposure-review" ? state.trace[state.traceIndex].data : null);
  const focus=peaks.active();
  const record=focus && state.doc?.investigation_id ? {kind:"version",id:state.doc.investigation_id}:state.record;
  return { record, camera: sky.view, plane: state.plane, layers: state.layers, filters: state.filters, selection: state.selection,
    peaks:focus?.data.run_id,peakWide:focus?.wide,peakOffset:focus?.offset,
    frame: state.frame, tab: state.tab, chart: state.chart, series: state.series, axis: state.axis, tableView: state.tableView, compare: state.compare, twin: state.twinPair,
    review: report && reviewKey(report), control: state.reviewFocus?.controlId, separated: state.separated };
}

let viewRequest = 0, applyingView = 0;
function syncUrl(push) {
  if (!state.booted || applyingView) return; // the incoming link is applied first; nothing may overwrite it before then
  const qs = serialize(viewState());
  if (`?${qs}` === location.search) return;
  history[push ? "pushState" : "replaceState"]({ heimdall: 1 }, "", `${location.pathname}?${qs}`);
}

addEventListener("popstate", () => applyUrl(parse(location.search), { fromHistory: true }));

async function applyUrl(parsed, { initial = false, fromHistory = false, report = null } = {}) {
  peaks.close();
  repeats.close();
  const request = ++viewRequest;
  applyingView = request;
  clearTimeout(cameraTimer);
  stopPlayback();
  clearFinding();
  try {
    if (parsed.problems.length) notice(parsed.problems.join(" "), "error");
    state.layers = parsed.layers || Object.fromEntries(LAYERS.map(l => [l, DEFAULT_LAYERS.has(l)]));
    if (parsed.record?.kind === "constellation" && !parsed.layers) state.layers.constellations = true;
    setPlane(parsed.plane || 2, { silent: true });
    if (state.layers.constellations) loadConstellations();
    state.filters = { ...parsed.filters };
    state.separated = parsed.separated;
    state.twinPair = parsed.twin || null;
    state.compare = parsed.compare || null;
    const same = sameRecord(parsed.record, state.record);
    if (!same || state.loading) await loadRecord(parsed.record || null, { camera: parsed.camera, fromHistory });
    else if (parsed.camera) sky.setView(parsed.camera.ra, parsed.camera.dec, parsed.camera.span);
    if (request !== viewRequest) return false;
    if (parsed.chart) state.chart = parsed.chart;
    state.series = state.chart==="repeats" ? activeRepeat(state.doc,parsed.series)?.band_id || "" :
      list(state.doc?.analyses?.variability?.series).some(s => s.series_id === parsed.series) ? parsed.series : "";
    state.axis = parsed.axis;
    state.tableView = parsed.tableView;
    twinKey = null;
    state.tab = parsed.tab || "answer";
    state.selection = parsed.selection || null;
    state.frame = parsed.frame || null;
    if (state.selection?.kind === "observation" || state.frame) native.image();
    state.trace = []; state.traceIndex = -1;
    if (state.selection) openTrace(state.selection.kind, state.selection.id, { push: false });
    if (state.compare) openTrace("compare", `${state.compare.a}..${state.compare.b}`, { push: false, request: () => client.get("/compare", { params: state.compare }) });
    if (!parsed.record && initial && !parsed.camera) showAllSky();
    render();
    if (parsed.peaks && !state.error) {
      await peaks.open(parsed.peaks,{restore:true,offset:parsed.peakOffset??null,wide:parsed.peakWide,camera:parsed.camera});
      if (request!==viewRequest) return false;
    }
    if (parsed.review && !state.error && state.doc?.investigation_id === parsed.record?.id) {
      const version = parsed.record.id;
      try {
        const automatic = parsed.review.startsWith("auto:");
        report ??= automatic
          ? await client.get(`/investigations/${version}/exposure-review`, { params: { method: parsed.review.slice(5) } })
          : await client.get(`/exposure-reviews/${parsed.review}`);
        if (request !== viewRequest || state.doc?.investigation_id !== version) return false;
        if (report.investigation_id !== version || reviewKey(report) !== parsed.review) throw new Error("The linked review belongs to a different investigation or method version.");
        const flag = parsed.selection?.kind === "observation" && reportFinding(report, state.doc, parsed.selection.id);
        if (flag && isVisible(state.selection)) {
          openPanel("none");
          showFinding(flag, report, parsed.control);
          if (parsed.twin) openReviewPair(report, parsed.twin);
        } else openReviewReport(report);
      } catch (err) {
        if (request !== viewRequest) return false;
        notice(`Exposure review unavailable. ${describe(err).message}`, "error");
      }
    }
    if (state.selection && !isVisible(state.selection)) announce("The linked selection is hidden by the current filters.");
    return true;
  } finally {
    if (applyingView === request) applyingView = 0;
  }
}

const sameRecord = (a, b) => (a?.kind || null) === (b?.kind || null) && (a?.id || JSON.stringify(a?.field || null)) === (b?.id || JSON.stringify(b?.field || null));

// ---------------------------------------------------------------- records
async function loadRecord(record, { camera = null, fromHistory = false, push = false } = {}) {
  peaks.close();
  repeats.close();
  const gen = ++state.gen;
  clearFinding();
  openPanel(record && record.kind !== "constellation" ? "investigations" : "none");
  stopPlayback();
  Object.assign(state, { record, doc: null, claims: null, patterns: null, versions: null, attempt: null, map: null, coverage: null, panelErrors: {}, series: "",
    region: null, notes: null, trace: [], traceIndex: -1, frame: fromHistory ? state.frame : null, loading: Boolean(record), error: "", rowLimit: 400 });
  if (!fromHistory) { state.selection = null; state.tab = "answer"; }
  if (record?.kind === "constellation" && push) state.layers.constellations = true;
  if (push) syncUrl(true);
  render();
  if (!record) { state.loading = false; return; }
  const live = () => gen === state.gen;
  try {
    if (record.kind === "constellation") {
      await loadConstellations();
      if (!live()) return;
      const bounds = outlineCamera(list(state.constellations?.outlines), record.id);
      if (!bounds) state.error = state.constellationsError || `No published boundary found for ${record.id}.`;
      const view = camera || bounds;
      if (view) sky.setView(view.ra, view.dec, view.span);
      state.chart = "observations";
      return;
    }
    if (record.kind === "run") {
      const [doc, map] = await Promise.allSettled([client.get(`/runs/${record.id}`), client.get(`/runs/${record.id}/skymap`)]);
      if (!live()) return;
      if (!doc.value) throw doc.reason;
      state.doc = doc.value;
      state.map = map.value || null;
      if (map.reason) state.panelErrors.map = describe(map.reason).message;
      state.chart = "observations";
      loadNotes(gen);
      if (!state.runs.length) client.get("/runs").then((r) => { state.runs = list(r.runs); }).catch(() => {});
    } else if (record.kind === "field") {
      state.chart = "observations";
      try { state.coverage = await client.get("/coverage", { params: record.field }); }
      catch (e) { if (live()) state.panelErrors.coverage = describe(e).message; }
      if (!live()) return;
      if (state.coverage?.job?.job_id) jobs.track(state.coverage.job.job_id, { label: `Index preparation for ${record.field.ra.toFixed(3)}, ${record.field.dec.toFixed(3)}`, origin: record });
    } else {
      const target = record.kind === "target" ? record.id : targetOfVersion(record.id);
      const [result, versions, attempt] = await Promise.allSettled([
        client.get(record.kind === "version" ? `/investigations/${record.id}` : `/targets/${target}`),
        client.get(`/targets/${target}/versions`), client.get(`/targets/${target}/attempt`)]);
      if (!live()) return;
      state.versions = versions.value || null;
      state.attempt = attempt.value || null;
      if (!result.value) {
        if (result.reason?.kind === FAILURE.NOT_FOUND && record.kind === "target" && state.attempt) state.doc = state.attempt;
        else throw result.reason;
      } else state.doc = result.value;
      const id = state.doc.investigation_id;
      const [claims, patterns] = await Promise.allSettled([client.get(`/investigations/${id}/claims`), client.get(`/investigations/${id}/patterns`)]);
      if (!live()) return;
      state.claims = claims.value || null;
      state.patterns = patterns.value || null;
      if (claims.reason) state.panelErrors.claims = describe(claims.reason).message;
      loadNotes(gen);
      if (patterns.reason) state.panelErrors.patterns = describe(patterns.reason).message;
      state.chart = list(state.doc.analyses?.motion?.track).length ? "motion" : list(state.doc.analyses?.variability?.light_curve).length ? "flux" : "observations";
    }
    if (camera) sky.setView(camera.ra, camera.dec, camera.span); else focusField();
  } catch (e) {
    if (!live() || isAbort(e)) return;
    const d = describe(e);
    state.error = d.kind === FAILURE.NOT_FOUND
      ? `${label(record.kind)} ${record.id || ""} is not on this server. A link only reopens where the same saved data exists. The rest of the view (camera, plane, layers) was kept.`
      : `${d.title}: ${d.message}. ${d.action}`;
    if (camera) sky.setView(camera.ra, camera.dec, camera.span);
  } finally {
    if (live()) { state.loading = false; render(); }
  }
}

function noteRecord() { return state.doc?.investigation_id || state.doc?.run_id || null; }

async function loadNotes(gen = state.gen) {
  const record = noteRecord();
  if (!record) return;
  try {
    const data = await client.get("/notes", { params: { record } });
    if (gen !== state.gen) return;
    state.notes = data;
    delete state.panelErrors.notes;
  } catch (e) {
    if (gen !== state.gen) return;
    state.panelErrors.notes = describe(e).message;
  }
  if (state.tab === "history" && !state.trace[state.traceIndex]) renderInspector();
}

async function addNote(form) {
  const fd = new FormData(form);
  const text = String(fd.get("text") || "").trim();
  const err = form.querySelector(".field-error");
  if (!text) { err.textContent = "Write the note first."; return; }
  const about = fd.get("about") && state.selection ? `${state.selection.kind}:${state.selection.id}` : undefined;
  try {
    await client.post("/notes", { record: noteRecord(), text, author: String(fd.get("author") || ""), about, supersedes: fd.get("supersedes") || undefined });
    announce("Review note saved.");
    await loadNotes();
    renderInspector();
  } catch (e) { err.textContent = `${describe(e).title}: ${describe(e).message}. Your text was kept.`; }
}

async function recheckSaved(id, button) {
  if (state.doc?.investigation_id !== id || state.doc.recheck || button.disabled) return;
  const gen = state.gen;
  const caption = button.querySelector("span"), original = caption?.innerHTML;
  button.disabled = true;
  if (caption) caption.textContent = "Checking the recorded measurements…";
  try {
    const response = await client.post(`/investigations/${id}/recheck`, {});
    if (gen !== state.gen || state.doc?.investigation_id !== id) return;
    if (!response.investigation_id || response.recheck?.parent !== id) {
      notice("The returned record belongs to a different investigation. The current view was kept.", "error");
      return;
    }
    await openRecord("version",response.investigation_id);
    announce("Rechecked the saved measurements. The original remains in History.");
  } catch (e) {
    if (gen === state.gen) notice(describe(e).message, "error");
  } finally {
    button.disabled = false;
    if (caption) caption.innerHTML = original;
  }
}

function openRecord(kind, id, extra = {}) {
  ++viewRequest; applyingView = 0;
  state.compare = null;
  if (!kind) return loadRecord(null, { push: true });
  return loadRecord(kind === "field" ? { kind, field: extra.field } : { kind, id }, { push: true });
}

function fieldCenter() {
  const doc = state.doc || {};
  if (state.record?.kind === "field") return state.record.field;
  if (doc.request && finite(doc.request.ra_deg)) return { ra: doc.request.ra_deg, dec: doc.request.dec_deg, radius: doc.request.radius_deg || .05 };
  const center = doc.reference?.position_at_discovery_epoch || doc.reference;
  const pts = list(doc.measurements).map((m) => m.centroid).filter((c) => finite(c?.ra_deg) && finite(c?.dec_deg));
  if (pts.length) {
    const r0 = pts[0].ra_deg;
    const ra = r0 + pts.reduce((s, c) => s + deltaRA(c.ra_deg, r0), 0) / pts.length;
    const dec = pts.reduce((s, c) => s + c.dec_deg, 0) / pts.length;
    const spread = Math.max(...pts.map((c) => Math.max(Math.abs(deltaRA(c.ra_deg, ra)) * Math.cos(dec * Math.PI / 180), Math.abs(c.dec_deg - dec))));
    return { ra, dec, radius: Math.max(.0026, spread * 1.6) };
  }
  if (finite(center?.ra_deg) && finite(center.dec_deg)) return { ra: center.ra_deg, dec: center.dec_deg, radius: .016 };
  if (finite(doc.target?.seed_ra_deg) && finite(doc.target.seed_dec_deg))
    return { ra: doc.target.seed_ra_deg, dec: doc.target.seed_dec_deg, radius: .05 };
  const t = state.targets.find((x) => x.target_id === (doc.target?.target_id || state.record?.id));
  return finite(t?.seed?.ra_deg) ? { ra: t.seed.ra_deg, dec: t.seed.dec_deg, radius: .07 } : null;
}

function focusField(tight = false) {
  if (state.record?.kind === "constellation") {
    const view = outlineCamera(list(state.constellations?.outlines), state.record.id);
    if (view) sky.setView(view.ra, view.dec, view.span);
    return;
  }
  const c = fieldCenter();
  if (c) sky.setView(c.ra, c.dec, Math.max(tight ? .001 : .12, c.radius * 2.5));
  else sky.setView(...ATLAS);
  drawMap();
}

function showAllSky() {
  sky.setView(...ATLAS);
  drawMap();
  if (state.layers.inventory) loadInventory();
}

// ---------------------------------------------------------------- filtering and metadata
function refreshMetadata() {
  const doc = state.doc || {};
  const index = new Map();
  const add = (id, fields) => { if (id) index.set(id, { ...index.get(id), ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v != null)) }); };
  for (const o of list(state.coverage?.observations)) add(o.obs_id, { detector: o.detector, release: o.release, mjd: o.t_min_mjd, waveMin: o.wavelength_min_um, waveMax: o.wavelength_max_um });
  for (const p of list(doc.products || doc.input_manifest?.products)) add(p.obs_id, { release: p.release, sha256: p.sha256 });
  for (const o of list(doc.observations)) add(o.obs_id, { detector: o.meta?.detector, release: o.meta?.release, mjd: o.meta?.mjd_avg, usable: o.included, sha256: o.product_checksum });
  for (const m of list(doc.measurements)) add(m.obs_id, { detector: m.detector, mjd: m.mjd, wave: m.wavelength_um, usable: m.status === "MEASURED" });
  for (const m of list(doc.analyses?.variability?.light_curve)) add(m.obs_id, { usable: m.usable });
  state.metadata = index;
  const all = [...index.values()];
  for (const id of ["detector", "release"]) {
    const values = [...new Set(all.map((v) => v[id]).filter((v) => v != null))].sort();
    $(id).innerHTML = `<option value="">${id === "detector" ? "All detectors" : "All releases"}</option>` + values.map((v) => `<option value="${h(v)}">${h(id === "detector" ? `Detector ${v}` : v)}</option>`).join("");
    $(id).value = state.filters[id] || "";
  }
  $("quality").value = state.filters.quality || "";
  for (const [id, key] of [["mjd-start", "start"], ["mjd-end", "end"], ["wave-start", "waveStart"], ["wave-end", "waveEnd"]]) if (document.activeElement !== $(id)) $(id).value = state.filters[key] ?? "";
}

function matches(record, applyFrame = false) {
  if (!record) return false;
  const f = state.filters, m = state.metadata?.get(record.obs_id) || {};
  const detector = record.detector ?? record.meta?.detector ?? m.detector;
  const release = record.release || record.meta?.release || m.release;
  const mjd = record.mjd ?? record.meta?.mjd_avg ?? record.t_min_mjd ?? m.mjd;
  const wave = record.wavelength_um ?? m.wave;
  const lo = wave ?? record.wavelength_min_um ?? m.waveMin, hi = wave ?? record.wavelength_max_um ?? m.waveMax;
  const usable = record.usable ?? record.included ?? m.usable;
  if (f.detector && String(detector) !== String(f.detector)) return false;
  if (f.release && release !== f.release) return false;
  if (f.quality && usable !== (f.quality === "usable")) return false;
  if (f.start !== undefined && (!finite(mjd) || mjd < f.start)) return false;
  if (f.end !== undefined && (!finite(mjd) || mjd > f.end)) return false;
  if (f.waveStart !== undefined && (!finite(hi) || hi < f.waveStart)) return false;
  if (f.waveEnd !== undefined && (!finite(lo) || lo > f.waveEnd)) return false;
  return !applyFrame || !state.frame || frameIds().has(record.obs_id);
}

const activeFilters = () => Object.entries(state.filters).filter(([, v]) => v !== undefined && v !== "");
function isVisible(sel) {
  if (!sel || !["observation", "detection"].includes(sel.kind)) return true;
  const rec = sel.kind === "observation" ? { obs_id: sel.id } : list(state.doc?.detections).find((d) => d.det_id === sel.id);
  return !rec || matches(rec);
}

function updateFilter() {
  peaks.close();
  repeats.close();
  stopPlayback();
  const num = (id) => $(id).value === "" || !finite($(id).valueAsNumber) ? undefined : $(id).valueAsNumber;
  const start = num("mjd-start"), end = num("mjd-end"), waveStart = num("wave-start"), waveEnd = num("wave-end");
  const mjdBad = finite(start) && finite(end) && start > end, waveBad = finite(waveStart) && finite(waveEnd) && waveStart > waveEnd;
  $("mjd-error").textContent = mjdBad ? "End MJD must be at or after the start." : "";
  $("wave-error").textContent = waveBad ? "Maximum wavelength must be at or above the minimum." : "";
  $("mjd-end").setAttribute("aria-invalid", mjdBad); $("wave-end").setAttribute("aria-invalid", waveBad);
  if (mjdBad || waveBad) return; // keep the entered values; the previous valid filter stays applied
  state.filters = Object.fromEntries(Object.entries({ detector: $("detector").value, release: $("release").value, quality: $("quality").value, start, end, waveStart, waveEnd })
    .filter(([, v]) => v !== undefined && v !== ""));
  if (state.frame && !epochs().some((e) => e.id === state.frame)) state.frame = null;
  syncUrl(true);
  render();
}

// ---------------------------------------------------------------- map layers
function polygon(p) {
  if (typeof p === "string" && /^POLYGON\s/i.test(p)) {
    const v = p.trim().replace(/^POLYGON\s+(?:[A-Z]+\s+)?/i, "").split(/[\s,]+/).map(Number);
    if (v.length >= 6 && v.length % 2 === 0 && v.every(finite)) return v.flatMap((x, i) => i % 2 ? [] : [[x, v[i + 1]]]);
  }
  if (list(p?.ra).length === list(p?.dec).length && list(p?.ra).length > 2) {
    const pts = p.ra.map((ra, i) => [ra, p.dec[i]]);
    return pts.every(([x, y]) => finite(x) && finite(y)) ? pts : [];
  }
  return [];
}

// Galactic equator (b = 0) and ecliptic (J2000 obliquity 23.4393°): defined reference frames, not catalogue data.
const referencePlanes = (() => {
  const gal = [], ecl = [];
  const RAD = Math.PI / 180, eps = 23.4392911 * RAD;
  for (let l = 0; l <= 360; l += 2) {
    // invert the galactic rotation numerically via the ecliptic-free formula: sample RA/Dec on b=0 by search
    const lam = l * RAD;
    const ra = Math.atan2(Math.sin(lam) * Math.cos(eps), Math.cos(lam)) / RAD, dec = Math.asin(Math.sin(eps) * Math.sin(lam)) / RAD;
    ecl.push([(ra + 360) % 360, dec]);
  }
  for (let ra = 0; ra <= 360; ra += 0.5) {
    // b = 0: find dec where galactic latitude changes sign along this RA
    let lo = -90, hi = 90;
    const b = (d) => equatorialToGalactic(ra, d)[1];
    if (Math.sign(b(lo)) === Math.sign(b(hi))) continue;
    for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2; if (Math.sign(b(mid)) === Math.sign(b(lo))) lo = mid; else hi = mid; }
    gal.push([ra, (lo + hi) / 2]);
  }
  return [{ coords: gal, label: "Galactic equator" }, { coords: ecl, label: "Ecliptic" }];
})();

function frameIds() {
  const e = epochs().find((x) => x.id === state.frame);
  return new Set(e ? e.observations.map((o) => o.obs_id) : []);
}

function canvasLayers() {
  const doc = state.doc || {};
  const d = state.map?.layers || {};
  const c = fieldCenter();
  const atFrame = (r) => matches(r, true);
  const p = doc.reference?.position_at_discovery_epoch || doc.reference;
  const ref = finite(p?.ra_deg) && finite(p.dec_deg) ? [{ ra: p.ra_deg, dec: p.dec_deg, label: doc.reference?.status === "COORDINATE_ONLY" ? "Requested sky position" : "Catalogue position at recorded epoch", id: "reference", kind: "reference" }] : [];
  if (c && !ref.length && state.record?.kind === "target") ref.push({ ...c, id: "target-seed", kind: "reference", label: "Target seed position" });
  if (sky.view.span === 360 || !state.record) for (const t of state.targets) {
    if (finite(t.seed?.ra_deg)) ref.push({ ra: t.seed.ra_deg, dec: t.seed.dec_deg, id: t.target_id, kind: "target", label: `${t.name} · registered target seed` });
  }
  const measurements = list(doc.measurements).filter(atFrame).filter((m) => finite(m.centroid?.ra_deg) && finite(m.centroid?.dec_deg));
  const allowedDet = new Set(list(d.detections).filter(atFrame).map((x) => x.det_id));
  const sourceIds = new Set(list(d.detections).filter((x) => allowedDet.has(x.det_id)).map((x) => x.source_id));
  const narrowed = activeFilters().length > 0 || Boolean(state.frame);
  const footprints = [...list(d.coverage), ...list(state.coverage?.observations)].filter(atFrame).map((o) => ({
    coords: polygon(o.polygon || o.footprint), closed: true, dashed: o.included === false, selected: o.obs_id === state.selection?.id }));
  const byObs = new Map(measurements.map((m) => [m.obs_id, m.centroid]));
  const track = list(doc.analyses?.motion?.track).filter(atFrame).sort((a, b) => a.mjd - b.mjd).map((t) => byObs.get(t.obs_id)).filter(Boolean).map((q) => [q.ra_deg, q.dec_deg]);
  const tracks = list(d.tracks).flatMap((t) => {
    const pts = list(t.points);
    return pts.slice(1).flatMap((q, i) => allowedDet.has(q.det_id) && allowedDet.has(pts[i].det_id) ? [{ coords: [[pts[i].ra, pts[i].dec], [q.ra, q.dec]], dashed: Boolean(t.ambiguous) }] : []);
  });
  if (track.length > 1 && !narrowed) tracks.push({ coords: track, dashed: true });
  const cat = state.map?.external_layers?.star_catalogue;
  return {
    synthetic: doc.data_origin === "SYNTHETIC",
    planes: referencePlanes,
    constellations: list(state.constellations?.outlines).map((o) => ({ coords: [...o.ra.map((r, i) => [r, o.dec[i]]), [o.ra[0], o.dec[0]]], label: o.cst, selected: state.record?.kind === "constellation" && belongsToRegion(o, state.record.id) })).sort((a, b) => Number(a.selected) - Number(b.selected)),
    reference: ref,
    coverage: footprints.filter((o) => o.coords.length),
    detections: [
      ...list(d.detections).filter((x) => allowedDet.has(x.det_id)).map((x) => ({ ...x, id: x.det_id, kind: "detection", ellipse: x.ellipse_1sigma, label: `Pipeline detection · ${x.obs_id}` })),
      ...measurements.map((m) => ({ ra: m.centroid.ra_deg, dec: m.centroid.dec_deg, id: m.obs_id, kind: "observation", label: `Measured centroid · ${m.obs_id} · MJD ${number(m.mjd, 3)} · ${number(m.wavelength_um, 3)} µm` })),
    ],
    sources: list(d.sources).filter((x) => !narrowed || sourceIds.has(x.source_id)).map((x) => ({ ...x, id: x.source_id, kind: "source", ellipse: x.ellipse_1sigma, label: `Source · ${x.source_id}` })),
    candidates: narrowed ? [] : list(d.candidates).map((x) => ({ ...x, id: x.candidate_id, kind: "candidate", ellipse: x.ellipse_1sigma, label: `Candidate · ${label(x.kind)} · review priority` })),
    tracks,
    associations: list(d.associations).flatMap((a) => list(a.segments).filter((s) => allowedDet.has(s.det_id)).map((s) => ({ coords: [s.from, s.to], dashed: true }))),
    catalogue: list(cat?.items).map((s) => ({ ra: s.ra ?? s.ra_deg, dec: s.dec ?? s.dec_deg, label: `${cat.source || "Catalogue"} · ${s.source_id || "source"}` })),
    inventory: sky.view.span === 360 ? state.inventory : [],
  };
}

function drawMap() {
  if (state.reviewFocus && (state.selection?.id !== state.reviewFocus.flag.id || state.reviewFocus.frame !== state.frame || !isVisible(state.selection))) clearFinding();
  $("constellation-credit").hidden = !(state.layers.constellations && state.constellations);
  const data = canvasLayers();
  sky.highlight = new Set([...frameIds(), ...list(state.region?.items).map((i) => i.id)]);
  sky.setData(data, state.layers, state.selection?.id);
  $("focus-field").disabled = !fieldCenter() && !(state.record?.kind === "constellation" && state.constellations);
  $("layers").innerHTML = layerOptions.map(([id, title, tone]) => {
    const total = Array.isArray(data[id]) ? data[id].length : 0;
    const always = ["survey", "grid", "planes", "inventory", "constellations"].includes(id);
    return `<label class="layer" data-tone="${tone}"><i aria-hidden="true"></i><span>${title}${always ? "" : ` <small>(${total})</small>`}</span><input data-layer="${id}" type="checkbox" ${state.layers[id] ? "checked" : ""} ${!total && !always ? "disabled" : ""}></label>`;
  }).join("") + `<p class="compact">Positions: measured (violet), sources (blue), candidates (pink diamonds), linkages (blue). Lines are measured-position links, never orbits. No distance, morphology or Planet X location is drawn.</p>`;
  $("map-legend").innerHTML = layerOptions.filter(([id]) => state.layers[id] && !["survey", "grid"].includes(id) && (Array.isArray(data[id]) ? data[id].length : 0))
    .map(([id, title, tone]) => `<span data-tone="${tone || id}"><i></i>${h(title.split(" (")[0])}</span>`).join("");
  const origin = state.doc?.data_origin;
  const banner = origin === "SYNTHETIC" ? "SYNTHETIC · not real observations"
    : state.panelErrors.map ? `Map layer unavailable: ${state.panelErrors.map}`
    : state.coverage?.readiness === "PREPARING" ? "Metadata index for this region is being prepared (no analysis is running)."
    : state.record?.kind === "constellation" && state.error ? state.error
    : state.record?.kind === "constellation" && !state.constellationsError ? (state.loading ? "Loading boundary…" : `${groupName(state.record.id)} · IAU boundary`)
    : state.record && state.record.kind !== "constellation" && !state.loading && !data.detections.length && !data.coverage.length && sky.view.span < 360 ? "No plotted observations in this selection."
    : state.layers.constellations && state.constellationsError ? `Constellation boundaries unavailable: ${state.constellationsError}`
    : sky.view.span === 360 && state.layers.inventory ? (state.inventoryLoading ? "Loading recorded partition states…" : "Shaded partitions: searched in the metadata index. Indexed ≠ downloaded ≠ analysed; all-sky completeness is not established.") : "";
  $("map-banner").textContent = banner;
  $("map-banner").hidden = !banner;
  $("map-banner").dataset.tone = origin === "SYNTHETIC" || state.panelErrors.map ? "warning" : "";
}

// Official IAU boundaries (areas), fetched by the server from CDS VI/49 and cached; no stick figures are drawn.
async function loadConstellations() {
  if (state.constellations) return;
  if (!state.boundaryRequest) {
    state.boundaryRequest = client.get("/reference/constellations").then(data => {
      state.constellations = data;
      state.constellationsError = "";
      $("constellation-credit").textContent = data.attribution;
    }).catch(e => { state.constellationsError = describe(e).message; })
      .finally(() => { state.boundaryRequest = null; drawMap(); });
  }
  return state.boundaryRequest;
}

async function loadInventory() {
  if (state.inventory.length || state.inventoryLoading) return;
  state.inventoryLoading = true;
  drawMap();
  try {
    const data = await client.get("/inventory/domains");
    const pages = await Promise.allSettled(list(data.domains).map(async (dom) => {
      const [tile, domain] = dom.split(":");
      const r = await client.get("/inventory/partitions", { params: { domain, tile_deg: tile.slice(1), limit: 2000 } });
      return list(r.page);
    }));
    state.inventory = pages.flatMap((p) => p.value || []).filter((r) => r.state !== "SUBDIVIDED").map((r) => ({
      coords: [[r.ra_min, r.dec_min], [r.ra_max, r.dec_min], [r.ra_max, r.dec_max], [r.ra_min, r.dec_max]], closed: true,
      certified: ["SEARCHED_HAS_OBS", "SEARCHED_EMPTY"].includes(r.state) }));
  } catch (e) { notice(`Inventory unavailable: ${describe(e).message}`, "error"); }
  finally { state.inventoryLoading = false; drawMap(); }
}

// ---------------------------------------------------------------- selection
function pick(item, overlaps = []) {
  stopPlayback("inspection");
  const distinct = orderItems([...new Map([item, ...overlaps].filter((i) => i.kind).map((i) => [`${i.kind}:${i.id}`, i])).values()]);
  if (distinct.length > 1) return showOverlap(distinct);
  choose(item);
}

function choose(item) {
  $("overlap").hidden = true;
  if (item.kind==="peak-offset") return peaks.pick(item.id);
  if (item.kind==="peak-point") return peaks.showTable();
  if (item.kind === "repeat") return repeats.pick(item.id);
  if (item.kind === "survey") return surveys.pick(item.id);
  if (item.kind === "target") return openRecord("target", item.id);
  if (item.kind === "reference") return select("reference", item.id === "target-seed" ? "target" : "reference");
  if (item.kind) select(item.kind, item.id);
}

function showOverlap(items) {
  const box = $("overlap");
  box.innerHTML = `<p class="compact">${items.length} records coincide here. Choose one:</p>${stack(items.map((i) => `<button type="button" class="record-link" data-overlap="${h(i.kind)}|${h(i.id)}"><span>${h(i.label || i.id)}<small>${h(label(i.kind))}</small></span></button>`))}
    <button type="button" class="text-button" data-overlap="close">Cancel</button>`;
  box.hidden = false;
  box.querySelector("button")?.focus();
}

function onRegion(items, skyPolygon, mode) {
  const all = orderItems([...new Map(items.filter((i) => i.kind && !["target", "survey", "repeat", "peak-offset", "peak-point"].includes(i.kind)).map((i) => [`${i.kind}:${i.id}`, i])).values()]);
  const plottedTotal = list(state.doc?.measurements).length + list(state.map?.layers?.detections).length;
  const plottedNow = canvasLayers().detections.length;
  state.region = { items: all, mode, sky: skyPolygon, hidden: activeFilters().length ? Math.max(0, plottedTotal - plottedNow) : 0 };
  state.tab = "evidence";
  state.trace = []; state.traceIndex = -1;
  setPointerMode("pan");
  openPanel("investigations");
  render();
  announce(`${all.length} records selected in the region.`);
}

function selectVisible() {
  const g = sky.geometry();
  onRegion(sky.within([[g.left, g.top], [g.right, g.top], [g.right, g.bottom], [g.left, g.bottom]]), null, "visible area");
}

function select(kind, id, {keepPanel=false,step=false}={}) {
  if (!step) peaks.close();
  if (!step) repeats.close();
  clearFinding();
  state.selection = { kind, id };
  if (kind === "observation") {
    if (!step) stopPlayback();
    const epoch = epochs().find(e => e.observations.some(o => o.obs_id === id));
    const m = epoch?.observations.find(o => o.obs_id === id);
    if (m) {
      state.frame = epoch.id;
      state.frameIds = [...frameIds()];
      setPlane(exposurePlane(m.wavelength_um, m.detector, state.wavelengths), {silent:true});
      native.image();
      followEpochInTwin();
    }
  }
  if (kind === "source") state.chart = "spectrum";
  if (step) {
    state.trace=[]; state.traceIndex=-1;
    syncUrl(false);
    renderInspector();
  } else openTrace(kind, id, { push: true });
  if (!keepPanel) openPanel("investigations");
  renderVisuals();
  if (!isVisible(state.selection)) announce("Selected record is hidden by the current filters; see the filter notice.");
}

function openTrace(kind, id, { push = false, request = null, data = null } = {}) {
  const item = { kind, id, returnTab: state.tab, data };
  state.trace.splice(state.traceIndex + 1, Infinity, item);
  state.traceIndex = state.trace.length - 1;
  if (push) syncUrl(true);
  renderInspector();
  $("record").scrollTop = 0;
  $("inspector").scrollTop = 0;
  if (request) {
    request().then((data) => { item.data = data; }, (e) => { item.data = { error: describe(e).message }; })
      .finally(() => { if (state.trace[state.traceIndex] === item) renderInspector(); });
  }
}

// ---------------------------------------------------------------- wavelength strip and Separate / Merge
function renderStrip() {
  const strip = $("band-strip");
  const planes = allPlanes(state.wavelengths);
  const f = state.filters;
  const inRange = (p) => p.wavelength == null || ((f.waveStart === undefined || p.wavelength >= f.waveStart) && (f.waveEnd === undefined || p.wavelength <= f.waveEnd));
  const marks = measurementMarks(list(state.doc?.measurements).filter((m) => matches(m)), list(state.doc?.analyses?.variability?.light_curve));
  const lanes = [1, 2, 3, 4, 5, 6].map((det) => {
    const cells = planes.filter((p) => p.detector === det).map((p) => `<button type="button" role="option" id="plane-${p.plane}" class="plane" data-plane="${p.plane}"
      aria-selected="${p.plane === state.plane}" data-blank="${p.blank}" data-out="${!inRange(p)}" tabindex="-1"
      aria-label="Plane ${p.plane}, detector ${p.detector} channel ${p.channel}${p.wavelength ? `, ${p.wavelength.toFixed(3)} micrometres` : ""}${p.blank ? ", intentionally blank dichroic channel" : ""}"><span>${p.plane}</span></button>`).join("");
    const ticks = marks.filter((m) => m.detector === det).map((m) => {
      const k = fractionalChannel(m.wavelength, det, state.wavelengths);
      const eligibility = m.usable === true ? "Included in light curve" : m.usable === false ? "Excluded from light curve" : "Light-curve eligibility unrecorded";
      return k == null ? "" : `<button type="button" class="mark ${m.usable === false ? "excluded" : ""}" data-mark="${h(m.obs_id)}" data-pos="${((k + .5) / CHANNELS).toFixed(4)}"
        title="Measurement ${h(m.obs_id)} at ${m.wavelength.toFixed(4)} µm (${h(m.source)}) · ${eligibility}" aria-label="Measurement ${h(m.obs_id)} at ${m.wavelength.toFixed(4)} micrometres · ${eligibility}"></button>`;
    }).join("");
    const r = DETECTOR_RANGE_UM[det];
    // Field runs carry per-detector band metadata in their sky map (layers.bands): observation count and measured wavelength range.
    const band = list(state.map?.layers?.bands).find((x) => Number(x.detector) === det);
    const runNote = band ? ` · ${band.n_observations} obs${band.wavelength_range_um ? ` ${band.wavelength_range_um.map((x) => number(x, 3)).join("–")} µm` : ""}` : "";
    return `<div class="lane" data-detector="${det}"><span class="lane-label">D${det} <small>${r[0]}–${r[1]} µm${h(runNote)}</small></span><div class="lane-cells">${cells}</div><div class="lane-marks">${ticks}</div></div>`;
  }).join("");
  strip.innerHTML = lanes;
  strip.dataset.separated = state.separated;
  strip.setAttribute("aria-activedescendant", `plane-${state.plane}`);
  for (const m of strip.querySelectorAll(".mark[data-pos]")) m.style.left = `${Number(m.dataset.pos) * 100}%`;
  $("separate").setAttribute("aria-pressed", state.separated);
  $("separate").textContent = state.separated ? "Merge" : "Separate";
  $("separate-note").textContent = state.separated
    ? "Separated: the six detectors image the sky simultaneously, each through its own linear variable filter (17 channels). Illustrative arrangement only: sky positions and identities are unchanged; violet ticks are this record's measurements at their calibrated wavelengths."
    : `Merged: one wavelength-ordered axis of 102 survey planes. Merging is display ordering only: it does not coadd images or improve signal-to-noise.${marks.length ? ` Violet ticks: ${marks.length} measurement(s) of this record at calibrated wavelengths (a survey plane is not a measurement).` : ""}`;
}

function toggleSeparate() {
  const strip = $("band-strip");
  const before = new Map([...strip.querySelectorAll(".plane")].map((el) => [el.dataset.plane, el.getBoundingClientRect()]));
  state.separated = !state.separated;
  renderStrip();
  syncUrl(true);
  announce(state.separated ? "Separated into six detector lanes." : "Merged into one wavelength axis.");
  if (reducedMotion()) return;
  for (const el of strip.querySelectorAll(".plane")) {
    const a = before.get(el.dataset.plane), b = el.getBoundingClientRect();
    if (!a) continue;
    el.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px) scale(${a.width / b.width}, ${a.height / b.height})` }, { transform: "none" }],
      { duration: 420, easing: "cubic-bezier(.2,.7,.2,1)" });
  }
}

function setPlane(value, { silent = false } = {}) {
  if (!Number.isInteger(value)) return;
  if (!silent && value!==state.plane) {
    peaks.close();
    if (tracer.active()) tracer.stop();
    native.mosaic();
  }
  state.plane = Math.max(1, Math.min(102, value));
  const p = planeInfo(state.plane, state.wavelengths);
  $("plane-prev").disabled = state.plane === 1;
  $("plane-next").disabled = state.plane === 102;
  $("plane-readout").textContent = p.wavelength ? `${p.wavelength.toFixed(3)} µm` : `Plane ${p.plane}`;
  $("wavelength-label").textContent = `Plane ${state.plane}/102 · D${p.detector} ch ${p.channel}${p.wavelength ? ` · ${p.wavelength.toFixed(3)} µm nominal` : ""}${p.blank ? " · blank (dichroic)" : ""}`;
  updateFindingBand();
  sky.survey.settings(state.plane - 1, state.layers.survey, Number($("image-brightness").value));
  for (const el of $("band-strip").querySelectorAll(".plane")) el.setAttribute("aria-selected", Number(el.dataset.plane) === state.plane);
  $("band-strip").setAttribute("aria-activedescendant", `plane-${state.plane}`);
  if (!silent) syncUrl(false);
}

// ---------------------------------------------------------------- time ribbon
function epochRows() {
  const doc = state.doc || {};
  const lc = new Map(list(doc.analyses?.variability?.light_curve).map((p) => [p.obs_id, p]));
  if (list(doc.measurements).length) return doc.measurements.map((m) => ({ obs_id: m.obs_id, mjd: m.mjd, detector: m.detector, wavelength_um: m.wavelength_um,
    usable: lc.get(m.obs_id)?.usable ?? m.status === "MEASURED", reasons: [...list(m.reasons), ...list(lc.get(m.obs_id)?.reasons)] }));
  if (list(doc.observations).length) return doc.observations.map((o) => ({ obs_id: o.obs_id, mjd: o.meta?.mjd_avg, detector: o.meta?.detector, usable: o.included, reasons: list(o.exclusion_reasons) }));
  return list(state.coverage?.observations).map((o) => ({ obs_id: o.obs_id, mjd: o.t_min_mjd, detector: o.detector }));
}

let epochCache = { key: null, value: [] };
function epochs() {
  const key = `${state.gen}|${JSON.stringify(state.filters)}|${state.loading}`;
  if (epochCache.key !== key) {
    epochCache = { key, value: buildEpochs(epochRows().filter((r) => matches(r))) };
    $("epoch-match-result").textContent = "";
  }
  return epochCache.value;
}

function renderRibbon() {
  const eps = epochs();
  $("ribbon").hidden = !eps.length;
  $("time-empty").hidden = Boolean(eps.length);
  $("play").disabled = eps.length < 2;
  $("time-readout").textContent = state.frame && eps.some(e => e.id === state.frame)
    ? formatEpoch(eps.find(e => e.id === state.frame).mjd).split(" · ")[0] : "All visits";
  if (!eps.length) return;
  const pos = positions(eps, state.spacing);
  const i = eps.findIndex((e) => e.id === state.frame);
  const track = $("ribbon-track");
  const gapMarks = state.spacing === "elapsed" ? gaps(eps).map((g) => `<span class="gap" data-a="${pos[g.after]}" data-b="${pos[g.after + 1]}" title="${number(g.days, 1)} days without observations"><small>${number(g.days, 0)} d gap</small></span>`).join("") : "";
  track.innerHTML = `<div class="ribbon-line"></div>${gapMarks}${eps.map((e, k) => `<button type="button" class="epoch" data-epoch="${h(e.id)}" data-pos="${pos[k]}" aria-current="${k === i}" data-excluded="${e.excluded}" tabindex="-1"
    title="${h(formatEpoch(e.mjd))} · ${e.observations.length} observation(s)${e.excluded ? " · all excluded" : ""}" aria-label="Epoch ${k + 1}: ${h(formatEpoch(e.mjd))}, ${e.observations.length} observations${e.excluded ? ", excluded" : ""}"><i></i></button>`).join("")}`;
  for (const el of track.querySelectorAll("[data-pos]")) el.style.left = `${Number(el.dataset.pos) * 100}%`;
  for (const el of track.querySelectorAll(".gap")) { el.style.left = `${Number(el.dataset.a) * 100}%`; el.style.width = `${(Number(el.dataset.b) - Number(el.dataset.a)) * 100}%`; }
  track.setAttribute("aria-valuemax", eps.length);
  track.setAttribute("aria-valuenow", i + 1 || 1);
  track.setAttribute("aria-valuetext", i >= 0 ? `Epoch ${i + 1} of ${eps.length}: ${formatEpoch(eps[i].mjd)}` : `All ${eps.length} epochs shown`);
  const cur = eps[i];
  const excl = cur?.observations.filter((o) => o.usable === false) || [];
  $("frame-label").textContent = cur ? `${i + 1}/${eps.length} · ${formatEpoch(cur.mjd)} · ${cur.observations.length} obs (${[...new Set(cur.observations.map((o) => `D${o.detector}`))].join(" ")})${excl.length ? ` · ${excl.length} excluded: ${[...new Set(excl.flatMap((o) => o.reasons))].slice(0, 2).join(", ")}` : ""}`
    : `${eps.length} epochs · ${formatEpoch(eps[0].mjd).split(" · ")[0]} → ${formatEpoch(eps[eps.length - 1].mjd).split(" · ")[0]}`;
  $("epoch-prev").disabled = i <= 0;
  $("epoch-next").disabled = i >= eps.length - 1;
}

function setEpoch(i, { push = false } = {}) {
  peaks.close();
  repeats.close();
  const eps = epochs();
  $("epoch-match-result").textContent = "";
  state.frame = eps[Math.max(0, Math.min(eps.length - 1, i))]?.id || null;
  state.frameIds = [...frameIds()];
  followEpochInTwin();
  if (push) syncUrl(true); else syncUrl(false);
  renderVisuals();
}

// Keep A pinned. Prefer the closest compatible band on A's detector for B.
function followEpochInTwin() {
  twin.followEpoch(frameIds());
}

function stopPlayback(reason) {
  if (!state.timer && !state.playing) return;
  clearTimeout(state.timer);
  state.timer = null;
  state.playing = false;
  state.playRevision = (state.playRevision||0)+1;
  $("play").innerHTML = svg("play");
  $("play").setAttribute("aria-label", "Play real epochs");
  if (peaks.active()) peaks.sync();
  if (state.repeatFocus) {
    repeats.sync(native.current());
    measurements.refresh();
  }
  if (reason) announce(`Playback paused (${reason}).`);
}

function play() {
  surveys.pause();
  if (state.playing) return stopPlayback("by you");
  const focus=state.repeatFocus || peaks.active();
  const eps = focus ? focus.rows.map(m=>({id:m.obs_id,mjd:m.mjd,observations:[m]})) : epochs();
  if (eps.length < 2) return;
  state.playing = true;
  const revision=state.playRevision=(state.playRevision||0)+1;
  $("play").innerHTML = svg("pause");
  $("play").setAttribute("aria-label", "Pause playback");
  const direction = Number($("time-direction").value);
  const end = direction === 1 ? eps.length - 1 : 0;
  let i = focus ? focus.index : eps.findIndex((e) => e.id === state.frame);
  if (i < 0 || i === end) i = direction === 1 ? 0 : eps.length - 1;
  const step = async () => {
    if (!state.playing || revision!==state.playRevision) return;
    if (focus && focus===peaks.active()) peaks.locate(i);
    else if (focus) repeats.locate(i); else setEpoch(i);
    if (i === end) return stopPlayback("end of the recorded epochs");
    const next = i + direction;
    native.preload(eps[next]);
    await native.ready();
    if (!state.playing || revision!==state.playRevision) return;
    state.timer = setTimeout(() => { i = next; step(); }, dwell(eps, Math.min(i, next), state.spacing, state.speed));
  };
  step();
}
document.addEventListener("visibilitychange", () => { if (document.hidden) stopPlayback("page hidden"); });

// ---------------------------------------------------------------- rendering
function renderHeader() {
  const doc = state.doc;
  const r = state.record;
  const target = doc?.target || state.targets.find((t) => t.target_id === (r?.kind === "target" ? r.id : targetOfVersion(r?.id)));
  const runName = finite(doc?.request?.ra_deg) ? `Field ${number(doc.request.ra_deg, 5)}°, ${number(doc.request.dec_deg, 5)}°` : "Field run";
  $("title").textContent = r?.kind === "constellation" ? groupName(r.id) : target?.name || (doc?.run_id ? runName : r?.kind === "field" ? `Region ${r.field.ra.toFixed(4)}, ${r.field.dec >= 0 ? "+" : ""}${r.field.dec.toFixed(4)}` : "Explore the sky");
  $("subtitle").textContent = r?.kind === "constellation" ? "IAU sky region · CDS VI/49" : doc?.investigation_id ? [label(target?.category),
    finite(doc.cutout?.center_ra_deg) ? `${number(doc.cutout.center_ra_deg, 5)}°, ${number(doc.cutout.center_dec_deg, 5)}° · field centre` : ""].filter(Boolean).join(" · ") : doc?.run_id ? "Saved SPHEREx blind field run" :
    r?.kind === "field" ? "Coverage browsing (metadata only; no analysis)" : "Explore SPHEREx observations and trace findings to their evidence.";
  $("heading-chips").innerHTML = doc ? [badge(doc.data_origin === "REAL" ? "Real data (stored)" : doc.data_origin, doc.data_origin === "SYNTHETIC" ? "warn" : "good"),
    badge(doc.status?.execution ? `Run: ${label(doc.status.execution)}` : ""), badge(doc.status?.test_status ? `Test: ${label(doc.status.test_status)}` : "", "warn"),
    badge(doc.created_at ? `Saved ${doc.created_at.slice(0, 10)}` : "")].join("") : "";
  $("record-header").innerHTML = `<h2 id="record-title">${h(doc?.investigation_id || doc?.run_id || (r?.kind === "field" ? "Coverage" : r?.kind === "constellation" ? "Boundary" : "Investigation"))}</h2>`;
  document.title = `${$("title").textContent} · HEIMDALL`;

}

function renderInspector() {
  const root = $("record");
  const active = state.trace[state.traceIndex];
  $("trace-nav").hidden = !state.trace.length;
  $("trace-back").disabled = !active;
  $("trace-forward").disabled = state.traceIndex + 1 >= state.trace.length;
  $("trace-label").textContent = active?.kind === "exposure-review"
    ? (active.data.review_id ? `Requested review · ${reviewScopes[active.data.scope]}` : "Automatic exposure review")
    : active ? `${label(active.kind)} · ${active.id}` : "";
  $("inspector-tabs").hidden = state.record?.kind === "constellation";
  for (const b of $("inspector-tabs").querySelectorAll("[data-tab]")) {
    b.setAttribute("aria-selected", b.dataset.tab === state.tab && !active);
    b.tabIndex = b.dataset.tab === state.tab ? 0 : -1;
  }
  root.setAttribute("aria-labelledby", $("inspector-tabs").hidden ? "record-title" : `tab-${state.tab}`);
  root.setAttribute("aria-busy", Boolean(state.loading));
  const hidden = state.selection && !isVisible(state.selection)
    ? `<p class="notice compact">The selected ${h(state.selection.kind)} ${h(state.selection.id)} is hidden by the current filters; it stays selected. <button type="button" class="text-button" data-action="clear-filters">Clear filters</button></p>` : "";
  if (state.loading) root.innerHTML = empty("Loading investigation…");
  else if (state.error) root.innerHTML = empty(state.error, true) + stack([action("Search the sky instead", "region-dialog")]);
  else if (state.record?.kind === "constellation" && !active) {
    const outlines = list(state.constellations?.outlines).filter(o => belongsToRegion(o, state.record.id));
    root.innerHTML = outlines.length ? facts([["Sky region", groupName(state.record.id)], ["Boundary outlines", outlines.length],
      ["Coordinate frame", state.constellations.frame], ["Boundary catalogue", "CDS VI/49"]])
      : empty(state.constellationsError || "No outline available for this region.", true);
  }
  else if (active) {
    root.innerHTML = hidden + (active.kind === "compare" ? (active.data ? (active.data.error ? empty(active.data.error, true) : compareView(active.data)) : empty("Comparing…"))
      : active.kind === "exposure-review" ? exposureReviewView(active.data, state.doc)
      : active.kind === "source-identity" ? referenceView(state.doc)
      : active.kind === "input-record" ? inputView(state.doc)
      : active.kind === "sensitivity" ? (active.data ? (active.data.error ? empty(active.data.error, true) : sensitivityView(active.data)) : empty("Calculating sensitivity…"))
      : active.kind === "followup" ? (active.data ? (active.data.error ? empty(active.data.error, true) : followupView(active.data)) : empty("Loading follow-up plan…"))
      : traceView(state, active));
  } else if (!state.record) root.innerHTML = `${empty("Choose a target or saved field in the library, search above, or select a region of the sky.")}${stack([action("Take the guided tour", "guide")])}`;
  else {
    const pages = { answer: answerPage, evidence: (s) => evidencePage(s, (r) => matches(r)), deeper: deeperPage, history: historyPage };
    root.innerHTML = hidden + pages[state.tab](state);
  }
}

function groupName(id) { return state.groups.find(g => g.id === id)?.name || id; }

const diveEntries = new Map();
const diveMarkup = new WeakMap();

function updateDiveList(element, markup) {
  // Asynchronous review results must leave focus and active drag gestures on unchanged rows.
  if (diveMarkup.get(element) === markup) return;
  const key = element.contains(document.activeElement) && document.activeElement.dataset.diveKey;
  element.innerHTML = markup;
  diveMarkup.set(element, markup);
  if (key) element.querySelector(`[data-dive-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
}

let automaticReview = {};
let reviewList = { rows: [], next: null };
let listRevision = 0, launchRevision = 0;
const inDive = () => document.querySelector(".workspace").dataset.panel === "deep-dive";

function renderReviewShelf() {
  const version = state.doc?.investigation_id;
  const auto = automaticReview.id === version ? automaticReview : {};
  const body = $("auto-review");
  body.dataset.reserve=String(!!version && !auto.error);
  body.setAttribute("aria-busy",String(!!version && !auto.error && !auto.data));
  if (!version) updateDiveList(body, empty("Open a saved target to inspect its exposures."));
  else if (auto.error) updateDiveList(body, empty(auto.error, true) + action("Retry inspection", "review-retry"));
  else if (!auto.data) updateDiveList(body, empty("Inspecting the saved measurements…"));
  else {
    const report = auto.data, fit = report.image_fit, gap = report.motion_sampling;
    const flagged = fit.ranked.filter(x => x.flagged).length;
    const lines = [fit.ranked.length ? `${fit.ranked.length} of ${report.n_exposures} image fits compared with local stars · ${flagged} flagged.` :
      `None of the ${report.n_exposures} exposures qualified for an image-fit comparison.`];
    const checks = list(fit.learning?.field_checks);
    if (checks.length) lines.push(`Repeated stars checked in ${checks.length} images · ${checks.filter(c => c.flagged).length} shared shifts.`);
    if (gap.to_obs) lines.push(`Longest gap in fitted motion · ${gap.gap_days.toFixed(1)} days.`);
    const key = "auto:" + version;
    diveEntries.set(key, { report });
    const hasEvidence = firstReviewExposure(report);
    updateDiveList(body, diveRow(key, hasEvidence ? "Inspect on the sky" : "Inspect coverage limits", lines.join(" "), report.target_name || version) +
      (hasEvidence ? action("Read review report", "review-report") : ""));
  }
  const form = $("request-review");
  form.hidden = !version;
  form.querySelector("button").disabled = Boolean(state.reviewSubmitting);
  const requested = reviewList.rows.map(row => {
    diveEntries.set(row.review_id, { reportId: row.review_id });
    return diveRow(row.review_id, row.target_name || row.investigation_id,
      `${reviewScopes[row.scope]} · ${row.created_at.slice(0, 10)}`, row.investigation_id);
  }).join("") || (reviewList.error ? "" : empty(reviewList.loading ? "Reading requested reviews…" : "No requested reviews saved on this server."));
  updateDiveList($("requested-reviews"), requested + (reviewList.error ? empty(reviewList.error, true) + action("Retry review list", "review-retry") : ""));
  $("more-reviews").hidden = !reviewList.next;
  $("more-reviews").disabled = !!reviewList.loading;
}

async function inspectCurrent(force = false) {
  const id = state.doc?.investigation_id;
  if (!id || (!force && automaticReview.id === id)) return;
  const pending = automaticReview = { id };
  try { pending.data = await client.get(`/investigations/${id}/exposure-review`); }
  catch (e) { pending.error = describe(e).message; }
  if (automaticReview === pending && inDive() && state.doc?.investigation_id === id) renderReviewShelf();
}

async function pageReviews(more = false) {
  const revision = ++listRevision;
  const before = more ? reviewList.next : null;
  reviewList.loading = true;
  try {
    const result = await client.get("/exposure-reviews", { params: before ? { before } : {} });
    if (revision !== listRevision) return;
    reviewList = { rows: more ? [...reviewList.rows, ...result.reviews] : result.reviews, next: result.next };
  } catch (e) {
    if (revision !== listRevision) return;
    reviewList.loading = false;
    reviewList.error = describe(e).message;
  }
  if (inDive()) renderReviewShelf();
}

function loadReviews(force = false) {
  inspectCurrent(force);
  pageReviews();
}

function openReviewReport(report) {
  if (!report || report.investigation_id !== state.doc?.investigation_id) return;
  openPanel("investigations");
  openTrace("exposure-review", report.review_id || report.investigation_id, { data: report });
  $("inspector").focus({ preventScroll: true });
}

function reviewKey(report) {
  return report.review_id || `auto:${report.method_version}`;
}

function openReviewPair(report, pair) {
  const available = new Set(twinContext().candidates.map(c => c.obs_id));
  if (available.has(pair.a) && available.has(pair.b)) openPanel("twin");
  else { openReviewReport(report); notice("An endpoint has no recorded image checksum. See the exposure records."); }
}

async function launchReview(ref, obsId = null, compare = false, reportOnly = false, control = null) {
  const revision = ++launchRevision, gen = state.gen, sourceView = viewRequest;
  const stillHere = () => revision === launchRevision && gen === state.gen && sourceView === viewRequest;
  try {
    const report = typeof ref === "string" ? await client.get(`/exposure-reviews/${ref}`) : ref;
    if (!stillHere()) return;
    const doc = report.investigation_id === state.doc?.investigation_id ? state.doc : await client.get(`/investigations/${report.investigation_id}`);
    if (!stillHere()) return;
    const obs = reportOnly ? null : (obsId || firstReviewExposure(report));
    const flag = obs ? reportFinding(report, doc, obs) : null;
    const view = flag ? parse(flagQuery(flag, doc)) : { record: { kind: "version", id: report.investigation_id }, tab: "deeper", camera: doc === state.doc ? sky.view : null };
    view.review = reviewKey(report);
    view.control = control;
    if (compare === "field") {
      const reference = list(report.image_fit?.learning?.field_checks).find(c => c.obs_id === obs)?.reference_image;
      if (!reference) return;
      view.twin = { a: reference.obs_id, b: obs };
    } else if (compare) view.twin = { a: report.motion_sampling.from_obs, b: report.motion_sampling.to_obs };
    await restoreEntry({ query: serialize(view), sourceReport: report });
  } catch (e) { if (stillHere()) notice(describe(e).message, "error"); }
}

function bindReviews() {
  $("comparison-more").onchange = e=>{
    const focus=state.reviewFocus;
    if (!focus?.report) return;
    launchReview(focus.report,focus.flag.id,false,false,e.target.value||null);
  };
  $("more-reviews").onclick = () => pageReviews(true);
  $("finding-report").onclick = () => openReviewReport(state.reviewFocus?.report);
  $("request-review").onsubmit = async e => {
    e.preventDefault();
    const version = state.doc?.investigation_id;
    if (!version || state.reviewSubmitting) return;
    const scope = e.target.elements.scope.value;
    state.reviewSubmitting = version;
    e.target.querySelector("button").disabled = true;
    $("review-status").textContent = "Reviewing the saved exposures…";
    try {
      const result = await client.post(`/investigations/${version}/exposure-reviews`, { scope });
      $("review-status").textContent = `${reviewScopes[scope]} saved for ${result.target_name || version}.`;
      await pageReviews();
    } catch (err) { $("review-status").textContent = describe(err).message; }
    finally { state.reviewSubmitting = null; if (inDive()) renderDive(); }
  };
}

function diveRow(key, title, detail, identity, saved = false) {
  return `<div class="dive-item"><button type="button" data-dive-key="${h(key)}" title="Open on the sky or drag to the map"><strong>${h(title)}</strong><span>${h(detail)}</span><small>${h(identity)}</small></button>${saved ? `<button type="button" class="text-button" data-forget="${h(key)}" aria-label="Remove saved view ${h(title)}">Remove</button>` : ""}</div>`;
}

function renderDive() {
  diveEntries.clear();
  const doc = state.doc;
  const pinned = pinnedQuery(doc, viewState());
  $("save-view").querySelector("button").disabled = !pinned || state.loading;
  renderReviewShelf();
  inspectCurrent();
  $("dive-analysis").hidden = !doc;
  $("dive-sensitivity").hidden = !doc?.investigation_id;
  $("dive-subject").textContent = doc?.target?.name || doc?.run_id || "";
  const flags = reviewFindings(doc);
  const bands = repeatFindings(doc);
  const entry=doc?.run_id && doc.replay ? stack([action("Trace peaks on sky","peak-open",doc.run_id)]) : peakEntry(state);
  $("dive-peaks").hidden=!entry;
  $("dive-peaks").innerHTML=entry;
  $("repeat-reviews").hidden=!bands.length;
  const bandRows=bands.map(flag=>{
    const key=JSON.stringify([noteRecord(),"repeat",flag.band]);
    diveEntries.set(key,{flag});
    return diveRow(key,flag.title,flag.detail,flag.id);
  });
  updateDiveList($("dive-repeats"),bandRows.slice(0,2).join("")+(bands.length>2 ?
    details(`Show ${bands.length-2} more repeated bands`,bandRows.slice(2).join("")):""));
  const flaggedRows = flags.map(flag => {
    const key = JSON.stringify([noteRecord(), flag.kind, flag.id]);
    diveEntries.set(key, { flag });
    return diveRow(key, flag.title, flag.detail, flag.id);
  });
  const rest = flaggedRows.length > 3 ? details(`Show ${flaggedRows.length - 3} more flagged findings`, flaggedRows.slice(3).join("")) : "";
  updateDiveList($("dive-findings"), flaggedRows.slice(0, 3).join("") + rest || empty(doc ? "No review flags in this saved analysis." : "Open a target or field run to inspect its findings."));
  try {
    const saved = savedPins(localStorage).map(pin => {
      const v = parse(pin.query);
      const detail = [v.selection?.id, v.frame && `Epoch ${v.frame}`, `Plane ${v.plane || 2}`].filter(Boolean).join(" · ");
      diveEntries.set(pin.key, { pin });
      return diveRow(pin.key, pin.title, detail, v.record.id, true);
    }).join("") || empty("Views saved in this browser appear here.");
    updateDiveList($("saved-views"), saved);
  } catch { updateDiveList($("saved-views"), empty("Browser storage is unavailable. Use Copy link to keep this view.", true)); }
}

function clearFinding() {
  tracer.stop();
  state.reviewFocus = null;
  $("finding-readout").hidden = true;
  $("finding-anchor").hidden = true;
  $("comparison-readout").hidden = true;
  $("comparison-stars").replaceChildren();
  $("comparison-stars").hidden = true;
}

function positionFinding() {
  const el = $("finding-anchor");
  if (tracer.active()) {
    el.hidden=true;
    $("comparison-stars").hidden=true;
    tracer.position();
    return;
  }
  const geometry = sky.geometry();
  for (const button of $("comparison-stars").children) {
    const star = state.reviewFocus?.stars?.[Number(button.dataset.control)];
    if (!star?.position) { button.hidden = true; continue; }
    const [x, y] = sky.xy(star.position.ra_deg, star.position.dec_deg, geometry);
    button.hidden = x < 15 || y < 15 || x > geometry.w - 15 || y > geometry.h - 15;
    button.style.left = `${x}px`;
    button.style.top = `${y}px`;
  }
  const anchor = state.reviewFocus?.flag.anchor;
  el.hidden = true;
  if (!anchor) return;
  const [x, y] = sky.xy(anchor.ra, anchor.dec, geometry);
  if (x < 8 || y < 26 || x > geometry.w - 8 || y > geometry.h - 26) return;
  el.textContent = anchor.label;
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  el.dataset.left = String(x > geometry.w / 2);
  el.hidden = false;
}

function updateFindingBand() {
  const flag = state.reviewFocus?.flag;
  if (!flag) return;
  const plane = planeInfo(state.plane, state.wavelengths);
  const measured = finite(flag.wavelength) ? `Exposure ${number(flag.wavelength, 4)} µm · D${flag.detector}` : "";
  const mosaic = state.layers.survey ? `Survey mosaic · plane ${plane.plane}${finite(plane.wavelength) ? ` · ${number(plane.wavelength, 3)} µm nominal` : ""}` : "";
  $("finding-band").textContent = [measured, mosaic].filter(Boolean).join(" / ");
}

function flagQuery(flag, doc = state.doc) {
  const view = viewState();
  const epoch = flag.kind === "observation" ? buildEpochs(doc === state.doc ? epochRows() : list(doc.measurements)).find(e => e.observations.some(o => o.obs_id === flag.id)) : null;
  const centre = doc === state.doc ? fieldCenter() : null;
  const camera = flag.camera || (centre ? { ra: centre.ra, dec: centre.dec, span: Math.max(.12, 2.5 * centre.radius) } : null);
  const plane = exposurePlane(flag.wavelength, flag.detector, state.wavelengths) ?? view.plane;
  return pinnedQuery(doc, { ...view, review: null, plane, camera, filters: {}, layers: { ...view.layers, reference: true, coverage: true, detections: true, candidates: true },
    selection: { kind: flag.kind, id: flag.id }, frame: epoch?.id, tab: "evidence", separated: false, compare: null, twin: null });
}

async function restoreDive(key) {
  const entry = diveEntries.get(key);
  if (!entry) return;
  ++launchRevision;
  if (entry.reportId || entry.report) return launchReview(entry.report || entry.reportId);
  return restoreEntry(entry);
}

async function tracePixel(bandId) {
  const doc=state.doc, flag=repeatFindings(doc).find(f=>f.band===bandId);
  if (!flag) return notice("The band has no saved pixel grid.");
  const entry={flag};
  if (!await restoreEntry(entry)) return;
  if (state.doc?.investigation_id!==doc.investigation_id || state.reviewFocus?.flag!==flag) return;
  if (!tracer.start("omission")) notice("This record stores only a summary. Run the image fit again to test every pixel.");
}

async function restoreEntry(entry) {
  const query = entry.query || entry.pin?.query || flagQuery(entry.flag);
  const parsed = parse(query);
  if (!parsed.record || parsed.problems.length) return notice("This view could not be opened.", "error");
  syncUrl(false);
  // Only the parsed scientific fields are allowed back into the address bar.
  const path = `${location.pathname}?${serialize(parsed)}`;
  if (location.pathname + location.search !== path) history.pushState({ heimdall: 1 }, "", path);
  openTray(null);
  if (!await applyUrl(parsed, { fromHistory: true, report: entry.sourceReport })) return;
  syncUrl(false);
  if (state.error) { openPanel("investigations"); return; }
  if (parsed.review) {
    if (state.reviewFocus && !parsed.twin) $("sky").focus({ preventScroll: true });
    return true;
  }
  openPanel("none");
  $("sky").focus({ preventScroll: true });
  const flag = entry.flag || reviewFindings(state.doc).find(f => f.kind === parsed.selection?.kind && f.id === parsed.selection.id);
  if (flag) showFinding(flag);
  else announce(`Restored ${entry.pin?.title || "view"}.`);
  return true;
}

function showFinding(flag, report = null, controlId = null) {
  state.reviewFocus = { flag, frame: state.frame, report };
  const fit = reviewStars(report, state.doc, flag.id, controlId);
  if (fit) {
    state.reviewFocus.controlId = fit.controls.some(c => c.gaia_source_id === controlId) ? controlId : null;
    loadComparisonStars(state.reviewFocus, fit);
  }
  $("finding-report").hidden = !report;
  positionFinding();
  updateFindingBand();
  const image = $("finding-image");
  const checksum = flag.kind === "observation" ? productFor(state, flag.id)?.sha256 : null;
  image.hidden = !checksum;
  image.dataset.id = checksum || "";
  const box = $("finding-readout");
  box.querySelector("strong").textContent = flag.title;
  box.querySelector("span").textContent = flag.detail;
  box.hidden = false;
  tracer.refresh();
  tracer.mark(state.reviewFocus);
  announce(`${flag.title}. ${flag.detail}`);
}

async function loadComparisonStars(focus, fit) {
  const panel = $("comparison-readout"), markers = $("comparison-stars");
  panel.hidden = false;
  markers.replaceChildren();
  panel.querySelector(".comparison-choices").replaceChildren();
  $("frame-controls").hidden = true;
  const extra=$("comparison-more");
  extra.hidden=!fit.more?.length;
  extra.replaceChildren();
  if (!extra.hidden) {
    extra.add(new Option(`${fit.more.length} more matched stars…`,""));
    for (const id of fit.more) extra.add(new Option(`Gaia DR3 ${id}${fit.peer_check?.changes.includes(id)?" · flag changes":""}`,id));
    extra.value=fit.more.includes(focus.controlId)?focus.controlId:"";
  }
  $("comparison-info").textContent = "Locating comparison stars…";
  const version = focus.report.investigation_id, obs = focus.flag.id;
  let coordinates, error;
  try { coordinates = await client.get(`/investigations/${version}/control-positions`, {params: {obs_id: obs}}); }
  catch (err) { error = describe(err).message; }
  if (state.reviewFocus !== focus) return;
  const stars = focus.stars = comparisonStars(fit, coordinates, version, obs);
  tracer.refresh(focus);
  const count = stars.filter(s => s.position).length;
  stars.forEach((star, i) => {
    const choice = document.createElement("button");
    choice.type = "button";
    choice.dataset.control = String(i);
    choice.textContent = `Star ${star.letter}${star.changes?" · Δ":""}`;
    if (star.changes) choice.title="Removing this star changes the review flag.";
    choice.setAttribute("aria-label", `Inspect comparison star ${star.letter}, Gaia DR3 ${star.gaia_source_id}`);
    choice.setAttribute("aria-pressed", "false");
    panel.querySelector(".comparison-choices").append(choice);
    if (star.position) {
      const point = choice.cloneNode(true);
      point.className = "control-point";
      point.textContent = star.letter;
      point.title = choice.getAttribute("aria-label");
      markers.append(point);
    }
  });
  markers.hidden = !count;
  $("frame-controls").hidden = !count || !focus.flag.anchor;
  $("comparison-info").textContent = error ? `Sky positions unavailable. ${error}` :
    `${count} of ${stars.length} comparison stars located at the exposure date. ${fit.field ? "Showing the largest field ratios." : "A–C are the three nearest in S/N."}${stars.some(s=>s.changes)?" Δ changes the flag.":""}`;
  if (focus.controlId) {
    const selected=stars.find(s=>s.gaia_source_id===focus.controlId);
    if (selected) {
      showComparisonStar(selected);
      tracer.mark(focus,selected);
    }
  }
  positionFinding();
}

function inspectComparisonStar(e) {
  const button = e.target.closest("[data-control]");
  const star = state.reviewFocus?.stars?.[button?.dataset.control];
  if (!star) return;
  state.reviewFocus.controlId = star.gaia_source_id;
  showComparisonStar(star);
  tracer.mark(state.reviewFocus,star);
  syncUrl(true);
}

function showComparisonStar(star) {
  for (const b of document.querySelectorAll("#comparison-readout [data-control], #comparison-stars [data-control]")) {
    b.setAttribute("aria-pressed", String(state.reviewFocus.stars[b.dataset.control] === star));
  }
  const p = star.position;
  const location = p ? `${p.origin}. RA ${p.ra_deg.toFixed(6)}°, Dec ${p.dec_deg.toFixed(6)}°.` : "No position available for this exposure.";
  const relative = finite(star.logRatio) ? ` · ln(fit ratio) ${number(star.logRatio, 3)}` : "";
  const trial=star.omission;
  const effect=trial?` Omitting this star gives ${number(trial.ratio)}× expected · ${trial.flagged?"flagged":"below the review criteria"}${star.changes?" (flag changed)":""}.`:"";
  $("comparison-info").textContent = `Star ${star.letter} · Gaia DR3 ${star.gaia_source_id} · reduced χ² ${number(star.chi2_red)}${relative} · S/N ${number(star.snr)} · ${number(star.wavelength_um, 4)} µm.${effect} ${location}`;
}

function frameComparisonStars() {
  const focus = state.reviewFocus, anchor = focus?.flag.anchor;
  if (!anchor || !focus.stars?.length) return;
  openPanel("none");
  sky.setView(anchor.ra, anchor.dec, .12);
  const g = sky.geometry();
  const canvas = $("sky").getBoundingClientRect();
  const tools = document.querySelector(".map-tools").getBoundingClientRect();
  const readout = $("finding-readout").getBoundingClientRect();
  const toolbarAbove = tools.width > .8 * g.w;
  const left = toolbarAbove ? 24 : Math.min(g.w * .38, Math.max(24, tools.right - canvas.left + 24));
  const nativeBottom = $("native-layer").getBoundingClientRect().bottom;
  const right = g.w - 35, top = Math.max(toolbarAbove ? tools.bottom - canvas.top + 24 : 98,nativeBottom - canvas.top + 20);
  const bottom = Math.max(top + 40, readout.top - canvas.top - 66);
  const points = [[g.cx, g.cy], ...focus.stars.filter(s => s.position).map(s => sky.xy(s.position.ra_deg, s.position.dec_deg, g))];
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  const xmin = Math.min(...xs), xmax = Math.max(...xs), ymin = Math.min(...ys), ymax = Math.max(...ys);
  const scale = Math.max(.1, (xmax - xmin) / (right - left), (ymax - ymin) / (bottom - top));
  const centre = sky.world((xmin + xmax) / 2 + scale * (g.cx - (left + right) / 2),
    (ymin + ymax) / 2 + scale * (g.cy - (top + bottom) / 2), g) || [anchor.ra, anchor.dec];
  sky.setView(...centre, .12 * scale);
  if (focus.controlId) tracer.mark(focus,focus.stars.find(s=>s.gaia_source_id===focus.controlId));
  syncUrl(true);
}

function openSensitivity(period, amplitude) {
  const id = state.doc?.investigation_id;
  if (!id) return;
  openPanel("investigations");
  openTrace("sensitivity", id, { request: () => client.get(`/investigations/${id}/sensitivity`, { params: { period_days: period, amplitude_pct: amplitude } }) });
}

function bindDive() {
  const panel = $("deep-dive-panel"), stage = $("map-stage"), workspace = document.querySelector(".workspace");
  let gesture = null;
  let suppressClick = false;
  function endDrag() {
    gesture = null;
    delete workspace.dataset.dragging;
    delete stage.dataset.drop;
  }
  panel.addEventListener("click", e => {
    if (suppressClick && e.detail > 0) { suppressClick = false; return; }
    const entry = e.target.closest("[data-dive-key], [data-forget]");
    if (!entry) return;
    if (entry.hasAttribute("data-dive-key")) return restoreDive(entry.dataset.diveKey);
    const pin = diveEntries.get(entry.dataset.forget)?.pin;
    if (!pin) return;
    try { localStorage.removeItem(pin.key); renderDive(); $("dive-status").textContent = `Removed “${pin.title}” from saved views.`; }
    catch { $("dive-status").textContent = "Browser storage is unavailable."; }
  });
  $("save-view").onsubmit = e => {
    e.preventDefault();
    const name = $("view-name").value.trim() || [state.doc?.target?.name || noteRecord(), state.selection?.id].filter(Boolean).join(" · ");
    try {
      savePin(localStorage, name, pinnedQuery(state.doc, viewState()));
      renderDive();
      $("view-name").value = "";
      $("dive-status").textContent = `Saved “${name}” in this browser.`;
    } catch (err) { $("dive-status").textContent = `View could not be saved. ${err.message}`; }
  };
  bindReviews();
  $("comparison-readout").addEventListener("click", inspectComparisonStar);
  $("comparison-stars").addEventListener("click", inspectComparisonStar);
  $("frame-controls").onclick = frameComparisonStars;
  $("dive-sensitivity").onclick = () => openSensitivity(30, 5);
  $("dive-analysis").onclick = () => { openPanel("investigations"); setTab("deeper"); };
  new ResizeObserver(()=>positionFinding()).observe($("sky"));
  $("finding-anchor").onclick = () => $("finding-evidence").click();
  $("finding-dismiss").onclick = () => { clearFinding(); syncUrl(false); $("sky").focus(); };
  $("finding-evidence").onclick = () => {
    clearFinding();
    openPanel("investigations");
    if (state.selection) openTrace(state.selection.kind, state.selection.id);
    syncUrl(false);
    $("inspector").focus({ preventScroll: true });
  };
  panel.addEventListener("pointerdown", e => {
    const el = e.target.closest("[data-dive-key]");
    if (!el || e.button !== 0 || !e.isPrimary) return;
    suppressClick = false;
    gesture = { id: e.pointerId, key: el.dataset.diveKey, x: e.clientX, y: e.clientY, active: false };

  });
  const overSky = e => document.elementFromPoint(e.clientX, e.clientY) === $("sky");
  window.addEventListener("pointermove", e => {
    if (gesture?.id !== e.pointerId) return;
    if (!gesture.active && Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) < 8) return;
    if (!gesture.active) panel.setPointerCapture(e.pointerId);
    gesture.active = true;
    suppressClick = true;
    workspace.dataset.dragging = "true";
    stage.dataset.drop = String(overSky(e));
  });
  window.addEventListener("pointerup", e => {
    if (gesture?.id !== e.pointerId) return;
    const key = gesture.active && overSky(e) ? gesture.key : null;
    endDrag();
    if (key) restoreDive(key);
  });
  window.addEventListener("pointercancel", e => { if (gesture?.id === e.pointerId) endDrag(); });
  window.addEventListener("blur", endDrag);
  window.addEventListener("keydown", e => {
    if (e.key !== "Escape" || !gesture?.active) return;
    e.stopImmediatePropagation();
    endDrag();
  }, true);
  window.addEventListener("storage", () => { if (workspace.dataset.panel === "deep-dive") renderDive(); });
}

function renderLibrary() {
  for (const b of $("library-tabs").querySelectorAll("button")) b.setAttribute("aria-pressed", b.dataset.library === state.library);
  const current = state.doc?.target?.target_id || state.record?.id;
  let entries;
  if (state.library === "constellations") entries = state.groups.map(g => [g.id, g.name, `${g.id} · IAU sky region`, "constellation"]);
  else if (state.library === "runs") {
    $("library").setAttribute("aria-busy","false");
    $("library").innerHTML=savedFieldList(state,$("library-filter").value);
    return;
  }
  else entries = state.targets.map(t => [t.target_id, t.name, [t.target_id, t.catalogue_id, t.saved?.data_origin,
    t.record_error || (t.saved ? label(t.saved.status?.test_status) : t.attempt_available ? "Attempt recorded" : "No saved result")].filter(Boolean).join(" · "), "target"]);
  $("library").setAttribute("aria-busy", "false");
  $("library").innerHTML = entries.filter(row => directoryMatch($("library-filter").value, ...row)).map(([id, name, sub, kind]) =>
    `<button type="button" class="library-item" data-action="${kind}" data-id="${h(id)}" aria-current="${id === current}"><strong>${h(name)}</strong><small>${h(sub)}</small></button>`
  ).join("") || empty(entries.length ? "No entries match this filter." : "No entries in this section.");
}

function renderFilterSummary() {
  const n = activeFilters().length;
  $("filter-count").hidden = !n;
  $("filter-count").textContent = n;
  const rows = epochRows();
  const shown = rows.filter((r) => matches(r)).length;
  $("filter-summary").textContent = n ? `${n} active filter(s): ${activeFilters().map(([k, v]) => `${k} ${v}`).join(", ")} · ${shown} of ${rows.length} observations shown.` : rows.length ? `No filters · ${rows.length} observations.` : "";
  const region = state.region ? ` · region: ${state.region.items.length} selected` : "";
  $("selection-summary").innerHTML = `${state.selection ? `Selected ${h(label(state.selection.kind))} ${h(state.selection.id)}` : ""}${h(region)}${n ? ` · <button type="button" class="text-button light" data-action="clear-filters">Clear ${n} filter(s)</button>` : ""}${state.selection || state.region ? ` · <button type="button" class="text-button light" data-action="clear-selection">Clear selection</button>` : ""} · <button type="button" class="text-button light" data-action="select-visible">Select visible</button>`;
}

function twinContext() {
  const doc = state.doc || {};
  const seriesOf = new Map();
  for (const s of list(doc.analyses?.variability?.series)) for (const p of list(s.points)) seriesOf.set(p.obs_id, s.series_id);
  const meas = new Map(list(doc.measurements).map((m) => [m.obs_id, m]));
  const candidates = [...state.metadata?.entries() || []].filter(([, m]) => m.sha256).map(([obs, m]) => {
    const row=meas.get(obs);
    return {obs_id:obs,sha256:m.sha256,detector:m.detector,mjd:m.mjd,series:seriesOf.get(obs),
      wavelength_um:row?.wavelength_um ?? m.wave,bandwidth_um:row?.bandwidth_um,release:row?.release,
      pipeline_version:row?.pipeline_version,wavelength_source:row?.forced?.wavelength_source,
      excluded:row && (row.status!=="MEASURED" || !!row.saturation_risk?.flagged)};
  }).sort((a,b)=>(a.detector-b.detector)||(a.mjd-b.mjd));
  const c = list(doc.measurements).find((m) => finite(m.centroid?.ra_deg))?.centroid;
  const ref = doc.reference?.position_at_discovery_epoch || doc.reference;
  const centre = finite(ref?.ra_deg) ? { ra: ref.ra_deg, dec: ref.dec_deg } : c ? { ra: c.ra_deg, dec: c.dec_deg } : doc.request ? { ra: doc.request.ra_deg, dec: doc.request.dec_deg } : null;
  return { candidates, centre, name: doc.target?.name || state.record?.id, investigation: doc.investigation_id || null, synthetic: doc.data_origin === "SYNTHETIC", pair: state.twinPair };
}

let twinKey = null;
function renderVisuals() {
  state.frameIds = [...frameIds()];
  native.sync();
  repeats.sync(native.current());
  peaks.sync();
  drawMap();
  renderStrip();
  renderRibbon();
  $("chart-kind").value = state.chart;
  $("chart-table").setAttribute("aria-pressed", state.tableView);
  renderChart($("chart"), $("chart-subtitle"), state, (r) => matches(r));
  measurements.refresh();
  scenes.refresh();
  surveys.sync();
  const key = `${state.gen}|${state.doc?.investigation_id || state.doc?.run_id || ""}`;
  if (state.loading && twinKey!=="loading") {twinKey="loading"; twin.setContext({loading:true});}
  else if (key !== twinKey && !state.loading) { twinKey = key; twin.setContext(twinContext()); }
  renderFilterSummary();
}

function render() {
  refreshMetadata();
  renderHeader();
  renderInspector();
  renderVisuals();
  renderLibrary();
  if (document.querySelector(".workspace").dataset.panel === "deep-dive") renderDive();
}

function setTab(tab) {
  state.tab = tab;
  state.trace = []; state.traceIndex = -1;
  state.compare = null;
  syncUrl(true);
  renderInspector();
  $("record").scrollTop = 0;
}

function openPanel(panel) {
  const ws = document.querySelector(".workspace");
  if (panel!=="none" && peaks.active()) { peaks.close(); syncUrl(false); }
  if (panel!=="none" && tracer.active()) tracer.stop(true);
  if (panel!=="none" && state.repeatFocus) repeats.close();
  ws.dataset.panel = panel;
  if (panel === "deep-dive") {
    renderDive(); loadReviews();
    const n=list(state.doc?.measurements).length;
    tracer.pulse("Deep Dive",n?`${n} saved exposure${n===1?"":"s"}`:"Review workspace");
  }
  for (const b of document.querySelectorAll(".map-tools [data-panel]")) b.setAttribute("aria-expanded", b.dataset.panel === panel);
  twin.show(panel === "twin");
  surveys.show(panel === "surveys");
  if (panel === "charts") renderChart($("chart"), $("chart-subtitle"), state, (r) => matches(r));
}

function openTray(id) {
  for (const button of document.querySelectorAll("[data-tray]")) {
    const active = button.dataset.tray === id;
    button.setAttribute("aria-expanded", String(active));
    $(button.dataset.tray).hidden = !active;
  }
}

function closePanel() {
  ++launchRevision;
  const active = document.querySelector(".map-tools [aria-expanded=true]");
  openPanel("none");
  (active || $("sky")).focus({ preventScroll: true });
}

function setPointerMode(mode) {
  sky.setMode(mode);
  for (const b of document.querySelectorAll("[data-mode]")) b.setAttribute("aria-pressed", b.dataset.mode === mode);
  $("map-stage").dataset.pick = mode !== "pan";
  if (mode !== "pan") notice(`${mode === "box" ? "Drag a box" : "Draw a lasso"} on the map to select plotted records. Esc cancels. Keyboard: use "Select visible" or Region & run → select within radius.`);
  else notice("");
}

// ---------------------------------------------------------------- dialogs
let dialogTask = 0;
function openDialog(title, content, kind = "") {
  const task = ++dialogTask;
  $("dialog").dataset.kind = kind;
  $("dialog-title").textContent = title;
  $("dialog-content").innerHTML = content;
  if (!$("dialog").open) { state.returnFocus = document.activeElement; $("dialog").showModal(); }
  return task;
}
const dialogContent = (task, html) => { if (task === dialogTask && $("dialog").open) $("dialog-content").innerHTML = html; };

function notice(text, tone = "") {
  $("notice").textContent = text;
  $("notice").dataset.tone = tone;
  $("notice").hidden = !text;
}

function renderJobBadge() {
  const n = jobs.active().length;
  $("job-count").hidden = !n;
  $("job-count").textContent = n;
}

function localJobView(entry) {
  if (!entry) return empty("Job removed from this browser.");
  const s=entry.summary, peak=s?.kind==="PINNED_FIELD_SEARCH" && s.result?.kind==="run" &&
    entry.origin?.version && entry.origin.version===state.doc?.investigation_id;
  return (peak?stack([action("Trace result on sky","peak-open",s.result.id,"Keep this version and inspect the exact images")]):"")+jobView(entry);
}

function jobChanged(id) {
  renderJobBadge();
  const job=jobs.jobs.get(id);
  if (job?.summary?.result?.kind==="run" && !state.runs.some(r=>r.run_id===job.summary.result.id)) {
    client.get("/runs").then(r=>{
      state.runs=list(r.runs); renderLibrary();
      if (job.origin?.version && job.origin.version===state.doc?.investigation_id && !state.loading) {
        if (state.traceIndex<0 && state.tab==="answer") renderInspector();
        if (document.querySelector(".workspace").dataset.panel==="deep-dive") renderDive();
      }
    }).catch(()=>{});
  }
  if (!$("dialog").open) return;
  if ($("dialog").dataset.kind==="jobs") renderJobsDialog();
  else if ($("dialog").dataset.kind==="submit") {
    const active=$("dialog-content").querySelector("[data-job-progress]");
    if (active?.dataset.jobProgress===id) active.innerHTML=localJobView(job);
  }
}

function renderJobsDialog() {
  const tracked = jobs.list();
  dialogContent(dialogTask, `<p class="compact">Jobs are durable on the server; this list reconnects after a reload and never resubmits. Polling every 3 s while preparing, paused while this page is hidden.</p>
    ${state.health && !state.health.worker?.running ? `<p class="notice compact">No worker is running for this server: queued jobs will not progress until one starts (python3 -m heimdall data worker).</p>` : ""}
    ${tracked.map(localJobView).join("") || empty("No jobs tracked in this browser.")}
    ${details("All jobs recorded on the server", `<div id="server-jobs">${empty("Loading…")}</div>`)}`);
  client.get("/jobs", { params: { limit: 50 } }).then((d) => {
    const el = $("server-jobs");
    if (el) el.innerHTML = table(["Job", "Kind", "State", "Updated"], list(d.jobs).slice().reverse().map((j) => [`<button type="button" class="text-button" data-action="track-job" data-id="${h(j.job_id)}">${h(j.job_id)}</button>`, h(label(j.kind)), h(label(j.state)), h(j.updated_at || "")]));
  }).catch((e) => { const el = $("server-jobs"); if (el) el.innerHTML = empty(describe(e).message, true); });
}

function regionDialog(category = "field", controls = null) {
  const v = sky.view;
  const f = state.record?.kind === "field" ? state.record.field : fieldCenter() || { ra: v.ra, dec: v.dec, radius: .05 };
  const caps = list(state.capabilities?.analyses);
  const fieldCap = caps.find((a) => a.id === "field_run");
  const req = controls ? state.doc?.request : null;
  const wider = controls === "wider";
  const radius = Math.min(.5, Math.max(.005, (f.radius || .05) * (wider ? 1.5 : 1)));
  const size = Math.min(.5, Math.max(req?.cutout_size_deg ?? .1, wider ? radius * 2 : 0));
  const workerWarn = (state.health?.offline ? `<p class="notice compact">Offline mode: nothing is fetched. Coverage reads only the existing index; a new run is queued and waits for network access.</p>` : "")
    + (state.health && !state.health.worker?.running ? `<p class="notice compact">No worker is running: a queued run will wait until one starts. Saved results stay available.</p>` : "");
  // Offer only what the backend declares (GET /capabilities); an absent capability is shown disabled with the reason.
  const has = (id) => !state.capabilities || caps.some((a) => a.id === id);
  const opt = (value, text, capId) => `<label class="inline"><input type="radio" name="intent" value="${value}" ${category === value && has(capId) ? "checked" : ""} ${has(capId) ? "" : "disabled"}> ${text}${has(capId) ? "" : " <small>(not offered by this server)</small>"}</label>`;
  openDialog("Region & run", `<form id="region-form" novalidate>
    <p class="compact">ICRS decimal degrees, or paste "h:m:s d:m:s" into the position box.</p>
    <label>Position <input name="pos" value="${number(f.ra, 12)} ${number(f.dec, 12)}" aria-describedby="pos-error" required></label><p id="pos-error" class="field-error" role="alert"></p>
    <label>Radius (°) <input name="radius" type="number" min="0.005" max="0.5" step="any" value="${number(radius, 10)}" aria-describedby="radius-error" required></label><p id="radius-error" class="field-error" role="alert"></p>
    <fieldset><legend>Action</legend>
      ${opt("coverage", "Browse coverage (metadata only; never analysis)", "coverage")}
      <label class="inline"><input type="radio" name="intent" value="select" ${category === "select" ? "checked" : ""}> Select plotted records within the radius</label>
      ${opt("field", "Run a blind field investigation", "field_run")}
      ${opt("MOVING_OBJECT", "Investigate this position · motion first", "target_investigation")}
      ${opt("VARIABLE_STAR", "Investigate this position · variability first", "target_investigation")}
    </fieldset>
    ${fieldCap?.run_validation ? `<div class="field-only control-option">
      <label class="inline"><input type="checkbox" name="run_validation" ${controls ? "checked" : ""}> Run field controls</label>
      <p class="compact">Measure recovery with simulated sources, check negative peaks and test track linking. Adds processing time.</p>
      ${req ? para(wider ? "Larger radius and cutouts can provide more test positions. This is a new field selection and may require new downloads." :
        "Previous limits are filled in. This uses the current data selection and settings. Compare the input manifests before comparing results.") : ""}
    </div>` : ""}
    <p class="compact position-only">Both position investigations assess motion and brightness. The choice sets the headline. Catalogue matching uses the entered position at epoch J2000.</p>
    <details class="limits" ${req ? "open" : ""}><summary>Request limits (optional)</summary>
      <div class="field-grid">
        <label>Detectors <input name="detectors" value="${h(list(req?.detectors).join(","))}" placeholder="all, or e.g. 2,5" pattern="[1-6](,[1-6])*" aria-describedby="limits-error"></label>
        <label>Max observations <input name="max_observations" type="number" min="1" max="64" step="1" value="${h(req?.max_observations)}" placeholder="default" aria-describedby="limits-error"></label>
        <label>MJD from <input name="mjd_start" type="number" step="any" value="${h(req?.mjd_start)}" aria-describedby="limits-error"></label>
        <label>MJD to <input name="mjd_end" type="number" step="any" value="${h(req?.mjd_end)}" aria-describedby="limits-error"></label>
        <label class="field-only">Cutout width (°) <input name="cutout_size_deg" type="number" step="any" min="0.01" max="0.5" value="${number(size, 10)}" aria-describedby="limits-error"></label>
      </div>
      <p class="compact">Each observation needs one cutout. Transfer increases with cutout area. Field runs allow up to 32 observations and coordinate tests up to 64.</p>
      <p id="limits-error" class="field-error" role="alert"></p>
    </details>
    <p class="compact analysis-only">An identical saved result opens immediately. New runs are queued and may download cutouts.</p>
    ${workerWarn}
    <div class="form-actions"><button class="primary" type="submit">Continue</button></div></form>`, "region");
}

async function submit(path, body, labelText, params) {
  const task = openDialog("Request status", empty("Submitting…"), "submit");
  const origin=path.endsWith("/blind-search")?{version:state.doc?.investigation_id}:null;
  try {
    const data = await client.post(path, body, { params });
    const run = data.run_id || data.run?.run_id, inv = data.investigation_id || data.outcome?.investigation_id, job = data.job?.job_id || data.job_id;
    if (run && (!job || data.reused || data.readiness==="READY")) {
      if (task!==dialogTask || !$("dialog").open) return;
      $("dialog").close();
      client.get("/runs").then((r) => { state.runs = list(r.runs); renderLibrary(); }).catch(() => {});
      if (origin && origin.version===state.doc?.investigation_id) return peaks.open(run);
      return openRecord("run", run);
    }
    if (inv) { $("dialog").close(); notice(`Identical stored result reused: ${inv}.`); return openRecord("version", inv); }
    if (job) {
      jobs.track(job, { label: labelText,origin });
      dialogContent(task, `<p>Queued as a durable job. Keep working and reopen Jobs to see progress after a reload.</p>
        <div data-job-progress="${h(job)}">${localJobView(jobs.jobs.get(job))}</div>`);
      return;
    }
    dialogContent(task, para(data.message || data.note || label(data.readiness || data.state)));
  } catch (e) {
    const d = describe(e);
    dialogContent(task, `${empty(`${d.title}: ${d.message}`, true)}${para(d.action)}`);
  }
}

async function showRankingBenchmark() {
  const task = openDialog("Variability ranking benchmark", empty("Evaluating simulated controls and injections…"), "benchmark");
  try {
    const result = await client.get("/benchmarks/variability-ranking");
    dialogContent(task, rankingBenchmarkView(result) + action("Back to method status", "system-status"));
  } catch (e) { dialogContent(task, empty(describe(e).message, true) + action("Back to method status", "system-status")); }
}

async function showSystem() {
  const task = openDialog("Data and method status", empty("Loading service status…"), "system");
  const [health, service, caps, inv] = (await Promise.allSettled([client.get("/health"), client.get("/status"), client.get("/capabilities"), client.get("/inventory/domains")])).map((r) => r.value);
  const per = caps?.data?.per_detector || {};
  dialogContent(task, `<h3>Service</h3>${facts([["Software", health?.software_version], ["Mode", health ? health.offline ? "Offline (cached only)" : "Online" : "Unavailable"],
    ["Worker", health ? health.worker?.running ? `Running (heartbeat ${number(health.worker.heartbeat_age_s, 1)} s ago)` : "Not running: jobs will not progress" : "Unavailable"],
    ["All-sky completeness", service ? service.freshness?.all_sky_complete === true ? "Complete" : "Not established" : "Unavailable"]])}
    ${caps ? `<h3>Detectors</h3>${table(["Detector", "Indexed observations (metadata)", "Genuine products stored", "Scientific validation"], Object.entries(per).map(([d, v]) => [h(d), h(v.indexed_observations), h(v.real_products_stored), h(v.scientific_validation)]))}
      ${para(caps.data?.per_detector_note)}
      <h3>Analyses</h3>${action("Variability ranking benchmark", "ranking-benchmark", "", "Simulated light curves · ML and chi-square recovery")}${table(["Analysis", "Entry", "Validation / methods"], list(caps.analyses).map((a) => [h(a.id), h(a.entry), h(a.validation || (a.methods ? Object.values(a.methods).join("; ") : ""))]))}
      ${list(caps.not_available).length ? `<h3>Not available</h3>${table(["Analysis", "Reason"], caps.not_available.map((n) => [h(n.id || n.analysis || n.name), h(n.reason || "")]))}` : ""}` : empty("Capabilities unavailable.", true)}
    ${inv ? `<h3>Inventory domains</h3>${list(inv.domains).map(para).join("") || para("No all-sky partitions planned.")}` : ""}
    ${service ? details("Service metrics and freshness", json(service)) : ""}`);
}

const TOUR = [
  { title: "1 · Explore", text: "The full-width sky is the genuine SPHEREx DR1 display mosaic in a Galactic Hammer projection. Drag, scroll or use the keyboard to move; the compass shows true north and east once zoomed.", run: () => { openRecord(null); showAllSky(); } },
  { title: "2 · Discover: a known moving object", text: "Epsilon Indi B (NASA-02). Its saved investigation loads from verified local data; nothing is re-run. Violet marks are measured centroids; the dashed blue path links them in time order (not an orbit).", run: () => openRecord("target", "NASA-02") },
  { title: "3 · Wavelength and time", text: "Step through the 102 wavelength planes, or press Separate to see the six simultaneous detector lanes. The Time instrument plays the recorded epochs, in elapsed time or equal steps.", run: () => { openTray("wavelength-instrument"); } },
  { title: "4 · Investigate", text: "The quick answer is the backend's gated headline claim. Evidence and Deeper dive show the measurements, competing hypotheses side by side, and what is not established.", run: () => { openPanel("investigations"); setTab("answer"); } },
  { title: "5 · Understand: a limited result", text: "Barnard's Star (NASA-01) is limited by data: too few usable epochs. That is a complete scientific outcome, shown with its evidence, not a failure or a non-detection.", run: () => openRecord("target", "NASA-01") },
  { title: "6 · Compare images", text: "Drag the Wipe divider across two images. Follow the predicted track or register on nearby stars when available. Difference checks the local wavelengths and masks first.", run: () => { openRecord("target", "NASA-02").then(() => openPanel("twin")); } },
];

// Interruptible demonstration: advances through the real-record tour; any key, pointer or wheel input stops it.
function autoplayTour() {
  $("dialog").close();
  let step = 0;
  const stop = () => {
    clearTimeout(state.tourTimer);
    state.tourTimer = null;
    for (const t of ["keydown", "pointerdown", "wheel"]) removeEventListener(t, stop, true);
    notice("Demonstration stopped. Everything stays where it is; press Guide to resume.");
  };
  for (const t of ["keydown", "pointerdown", "wheel"]) addEventListener(t, stop, true);
  const next = async () => {
    const s = TOUR[step];
    notice(`Demonstration ${step + 1}/${TOUR.length} · ${s.title}: ${s.text} (any key, click or scroll stops it)`);
    announce(`${s.title}. ${s.text}`);
    await s.run();
    step++;
    if (step < TOUR.length) state.tourTimer = setTimeout(next, 9000);
    else { for (const t of ["keydown", "pointerdown", "wheel"]) removeEventListener(t, stop, true); state.tourTimer = null; }
  };
  next();
}

function guide(step = 0) {
  const s = TOUR[step];
  try { localStorage.setItem("heimdall.tour.seen", "1"); } catch { /* optional */ }
  openDialog(`Guided tour · ${s.title}`, `<p>${h(s.text)}</p><p class="compact">Each step opens real saved records; results are shown with their actual limits. You can leave at any time.</p>
    <div class="form-actions"><button type="button" class="quiet" data-tour="${step - 1}" ${step === 0 ? "disabled" : ""}>Back</button>
    <button type="button" class="primary" data-tour-go="${step}">Show me</button>
    <button type="button" class="quiet" data-tour="${step + 1}" ${step === TOUR.length - 1 ? "disabled" : ""}>Next</button>
    <button type="button" class="text-button" data-tour="end">Skip tour</button>
    <button type="button" class="quiet" data-action="tour-autoplay">Autoplay all steps (stops on any input)</button></div>`, "tour");
}

// ---------------------------------------------------------------- export and sharing
function download(content, name, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

async function exportReport(format) {
  const id = state.doc?.investigation_id;
  if (!id) return;
  try {
    const rep = await client.get(`/investigations/${id}/report`, { params: { format } });
    const text = format === "md" ? rep.markdown : JSON.stringify(rep, null, 2);
    // Verify the export describes exactly the viewed immutable version before saving it.
    if (format === "json" ? rep.investigation_id !== id : !String(text).includes(id)) throw new Error("the report does not match the viewed version");
    download(text, `${id.replaceAll(":", "-")}.${format}`, format === "md" ? "text/markdown" : "application/json");
    announce(`Report for ${id} downloaded.`);
  } catch (e) { notice(`Report export failed: ${e.message}`, "error"); }
}

async function copyLink() {
  syncUrl(false);
  const url = location.href;
  try {
    await navigator.clipboard.writeText(url);
    notice("Link copied. It restores this record, camera, plane, layers, filters, selection and epoch on a server holding the same saved data. It never contains credentials.");
  } catch {
    openDialog("Copy link", `<label for="share-link">Link to this view</label><input id="share-link" readonly value="${h(url)}"><p class="compact">Reopens on a server with the same saved data. No credentials are included.</p>`, "share");
    $("share-link").select();
  }
}

// ---------------------------------------------------------------- search
function omniResults(text) {
  const t = text.trim().toLowerCase();
  if (!t) return [];
  const out = [];
  const id = identify(text);
  if (id && id.kind !== "job") out.push({ kind: id.kind, id: id.id, label: `Open ${label(id.kind).toLowerCase()} ${id.id}` });
  if (id?.kind === "job") out.push({ kind: "job", id: id.id, label: `Track job ${id.id}` });
  const pos = parseCoordinates(text);
  if (!pos.error) out.push({ kind: "position", id: `${pos.ra},${pos.dec}`, label: `Go to RA ${pos.ra.toFixed(5)}, Dec ${pos.dec.toFixed(5)}` });
  for (const tg of state.targets) if (directoryMatch(t, tg.name, tg.target_id, tg.catalogue_id)) out.push({ kind: "target", id: tg.target_id, label: `${tg.name} (${tg.target_id})` });
  if (t.length>=2) for (const s of savedStudies(state)) {
    if (id?.id===s.id || !directoryMatch(t,s.id,s.name,s.position)) continue;
    out.push({kind:"version",id:s.id,label:`${s.origin==="REAL"?"":"Simulation · "}${s.name} · ${s.summary}`});
  }
  for (const g of state.groups) if (directoryMatch(t, g.id, g.name)) out.push({ kind: "constellation", id: g.id, label: `${g.name} · IAU constellation` });
  for (const r of state.runs) if (r.run_id.toLowerCase().includes(t)) out.push({ kind: "run", id: r.run_id, label: `Saved field ${r.run_id}` });
  if (!id && pos.error && t.length >= 2) out.push({ kind: "resolve", id: text.trim(), label: `Resolve “${text.trim()}” with CDS Sesame (sends this name to CDS)${state.health?.offline ? " · unavailable offline" : ""}` });
  return out.slice(0, 9);
}

function renderOmni() {
  const res = omniResults($("omni-input").value);
  state.omni = res;
  const ul = $("omni-list");
  ul.innerHTML = res.map((r, i) => `<li role="option" id="omni-${i}" data-i="${i}" aria-selected="${i === state.omniIndex}">${h(r.label)}</li>`).join("");
  ul.hidden = !res.length;
  $("omni-input").setAttribute("aria-expanded", res.length > 0);
  $("omni-input").setAttribute("aria-activedescendant", state.omniIndex >= 0 ? `omni-${state.omniIndex}` : "");
}

function runOmni(r) {
  $("omni-list").hidden = true;
  $("omni-error").textContent = "";
  if (!r) {
    const text = $("omni-input").value;
    const pos = parseCoordinates(text);
    $("omni-error").textContent = text.trim() ? `No match. ${pos.error} General object names are not resolved (no name-resolver service is configured); use a registered target, an identifier or coordinates.` : "";
    return;
  }
  if (r.kind === "position") {
    const [ra, dec] = r.id.split(",").map(Number);
    return openRecord("field", null, { field: { ra, dec, radius: .05 } });
  }
  if (r.kind === "job") { jobs.track(r.id, { label: "Opened from search" }); return showJobsDialog(); }
  if (r.kind === "resolve") {
    $("omni-error").textContent = "Resolving with CDS Sesame…";
    return client.get("/resolve", { params: { name: r.id } }).then((res) => {
      $("omni-error").textContent = "";
      notice(`${res.object || res.query}: ${res.ra_deg.toFixed(5)}, ${res.dec_deg.toFixed(5)} from ${res.resolver} (${res.frame}). A catalogue position for navigation, not a HEIMDALL measurement. Browsing shows coverage only.`);
      return openRecord("field", null, { field: { ra: res.ra_deg, dec: res.dec_deg, radius: .05 } });
    }, (e) => {
      const d = describe(e);
      $("omni-error").textContent = d.kind === FAILURE.NOT_FOUND ? `No resolver knows “${r.id}”. Try a catalogue designation or coordinates.`
        : d.kind === FAILURE.OUTAGE ? `Name resolution unavailable: ${d.message}. Coordinates and registered targets still work.` : `${d.title}: ${d.message}`;
    });
  }
  if (["observation", "product"].includes(r.kind)) {
    return openTrace("lookup", r.id, { push: false, request: () => client.get("/evidence/lookup", { params: r.kind === "product" ? { sha256: r.id } : { obs_id: r.id } }) });
  }
  if (r.kind === "manifest") return openTrace("manifest", r.id, { request: () => client.get(`/manifests/${r.id}`) });
  openRecord(r.kind, r.id);
}

function showJobsDialog() {
  openDialog("Jobs", "", "jobs");
  renderJobsDialog();
}

// ---------------------------------------------------------------- actions
function planFollowup(budget = 32, replace = false) {
  const version = state.doc?.investigation_id;
  if (!version) return;
  if (replace && state.trace[state.traceIndex]?.kind === "followup") state.traceIndex--;
  openTrace("followup", version, { request: () => client.get(`/investigations/${version}/followup`,
    { params: { budget_products: budget }, fresh: true }) });
}

async function inspectCheck(id) {
  const p = inspectPath(state, id);
  if (!p) return;
  switch (p.destination) {
    case "repeat_pixel": return tracePixel(p.ref);
    case "observation": return select("observation", p.ref);
    case "chart": openPanel("charts"); return changeChart(p.ref);
    case "run": return openRecord("run", p.ref);
    case "sensitivity": return openSensitivity(30, 5);
    case "evidence": return setTab("evidence");
    case "coverage": return regionDialog("coverage");
    case "reference": return openTrace("source-identity", p.from_investigation);
    case "provenance": return openTrace("input-record", p.from_investigation);
    case "review": {
      const id = state.doc.investigation_id;
      const generation = state.gen;
      const clicked = state.traceIndex;
      try {
        const data = await client.get(`/investigations/${id}/exposure-review`);
        if (state.gen === generation && state.traceIndex === clicked && state.tab === "answer") openReviewReport(data);
      } catch (e) { if (state.gen === generation) notice(describe(e).message, "error"); }
    }
  }
}

async function traceStudy(id) {
  const run=state.runs.find(r=>r.run_id===id);
  if (!run?.replay?.version) return;
  const version=run.replay.version;
  if (state.doc?.investigation_id!==version) {
    const next=state.gen+1;
    await openRecord("version",version);
    if (state.gen!==next || state.doc?.investigation_id!==version || state.error) return;
  }
  return peaks.open(id);
}

function runAction(el) {
  const { action: kind, id } = el.dataset;
  const close = () => { if ($("dialog").open) $("dialog").close(); };
  switch (kind) {
    case "constellation": return openRecord("constellation", id);
    case "target": close(); return openRecord("target", id);
    case "version": close(); return openRecord("version", id);
    case "peak-preview": return peaks.prepare(id||null);
    case "peak-open": return peaks.open(id);
    case "study-peaks": return traceStudy(id);
    case "peak-start": return peaks.start(id);
    case "peak-solar": return peaks.solar(id);
    case "peak-solar-confirm": return peaks.solar(id,true);
    case "recheck": return recheckSaved(id, el);
    case "compare-parent": {
      const b = state.doc?.investigation_id;
      if (!b || state.doc?.recheck?.parent !== id) return;
      state.compare = { a: id, b };
      return openTrace("compare", `${id}..${b}`, {push:true,request:()=>client.get("/compare", {params:{a:id,b}})});
    }
    case "run": close(); return openRecord("run", id);
    case "tab": return setTab(id);
    case "judge": close(); return openRecord("target", "NASA-02");
    case "chart": openPanel("charts"); return changeChart(id);
    case "series": openPanel("charts"); return changeChart("flux", id);
    case "repeat-band": openPanel("charts"); return changeChart("repeats",id);
    case "repeat-inspect": return select("observation",id);
    case "repeat-pixel": return tracePixel(id);
    case "repeat-map": case "repeat-offset": case "repeat-play": return repeats.open(kind,id);
    case "repeat-pair": {
      const b=activeRepeat(state.doc,id);
      if (!b?.pair || b.band_id!==id) return;
      const available=new Set(twinContext().candidates.map(c=>c.obs_id));
      if (!available.has(b.pair.a) || !available.has(b.pair.b)) return notice("An exposure has no recorded image checksum. Inspect its saved reading.","error");
      stopPlayback(); repeats.close();
      state.twinPair={a:b.pair.a,b:b.pair.b};
      twin.setContext(twinContext());
      openPanel("twin"); syncUrl(true);
      return;
    }
    case "axis": state.axis = Number(id); syncUrl(false); return renderVisuals();
    case "fit-evidence": focusField(true); return $("sky").focus({ preventScroll: true });
    case "observation": case "candidate": case "source": case "detection": close(); return select(kind, id);
    case "lookup": return openTrace(kind, id, { request: () => client.get("/evidence/lookup", { params: id.length === 64 ? { sha256: id } : { obs_id: id } }) });
    case "manifest": return openTrace(kind, id, { request: () => client.get(`/manifests/${id}`) });
    case "ranking-benchmark": return showRankingBenchmark();
    case "review-report": return launchReview(automaticReview.data, null, false, true);
    case "review-retry": return loadReviews(true);
    case "review-exposure": case "review-compare": case "review-field-pair": {
      const report = state.trace[state.traceIndex]?.data;
      if (report?.investigation_id) return launchReview(report, id, kind === "review-field-pair" ? "field" : kind === "review-compare",false,el.dataset.peer);
      return;
    }
    case "system-status": return showSystem();
    case "preview": state.twinPair = null; return showPreview(id);
    case "inspect-path": return inspectCheck(id);
    case "surveys": close(); return openPanel("surveys");
    case "followup": return planFollowup();
    case "followup-run": {
      const plan = state.trace[state.traceIndex]?.data;
      if (!plan || plan.from_investigation !== state.doc?.investigation_id) return;
      const a = list(plan.actions).find(a => a.action_id === id);
      if (!a?.within_budget || !a.available || a.state !== "PROPOSED") return;
      el.disabled = true;
      return submit(`/followup/${id}/run`, {}, a.title, { budget_products: plan.budget.new_products }).finally(() => {
        if (state.trace[state.traceIndex]?.data === plan) planFollowup(plan.budget.new_products, true);
      });
    }
    case "compare": {
      const b = $("compare-version")?.value;
      if (!b) return;
      state.compare = { a: id, b };
      return openTrace("compare", `${id}..${b}`, { push: true, request: () => client.get("/compare", { params: { a: id, b } }) });
    }
    case "submit-target": {
      const request = investigationTarget(id, state.doc);
      if (!request) return notice("Open the saved target to recover its original coordinates.", "error");
      return submit("/investigations", request, `New run of ${id}`);
    }
    case "job": case "track-job": jobs.track(id); return showJobsDialog();
    case "cancel-job": if (confirm("Cancel this job? Shared prerequisite jobs keep running for other requests.")) jobs.cancel(id).catch((e) => notice(describe(e).message, "error")); return;
    case "forget-job": jobs.forget(id); return renderJobsDialog();
    case "export": return exportReport(id);
    case "export-run": if (state.doc?.run_id) download(JSON.stringify(state.doc, null, 2), `${state.doc.run_id}.json`, "application/json"); return;
    case "clear-filters": state.filters = {}; $("mjd-error").textContent = $("wave-error").textContent = ""; syncUrl(true); return render();
    case "clear-selection": peaks.close(); repeats.close(); state.selection = null; state.region = null; state.trace = []; state.traceIndex = -1; syncUrl(true); return render();
    case "clear-region": state.region = null; return render();
    case "select-visible": return selectVisible();
    case "region-dialog": return regionDialog("coverage");
    case "run-dialog": return regionDialog(id);
    case "field-controls": return regionDialog("field", id);
    case "guide": return guide(0);
    case "more-rows": state.rowLimit = (state.rowLimit || 400) + 400; return render();
    case "tour-autoplay": return autoplayTour();
    default: return openTrace(kind, id, { push: kind !== "reference" });
  }
}

async function showPreview(sha) {
  const task = openDialog("Cached FITS preview", empty("Checking the stored product…"), "preview");
  try {
    const p = await client.get("/evidence/preview", { params: { sha256: sha } });
    const bytes = atob(p.pixels);
    if (p.sha256 !== sha || bytes.length !== p.width * p.height) throw new Error("Invalid or mismatched local preview.");
    dialogContent(task, `${state.doc?.data_origin === "SYNTHETIC" ? `<p class="synthetic-flag">SYNTHETIC · NOT REAL DATA</p>` : ""}
      <p class="compact">Checksum-matched FITS pixels in native image coordinates (not north-up), with this image's own stretch. For aligned comparison use Compare images.</p>
      <figure class="fits-preview"><canvas id="fits-canvas" width="${p.width}" height="${p.height}" role="img" aria-label="Grayscale preview of the cached FITS science image"></canvas></figure>
      ${facts([["HDU", p.hdu], ["Native image", `${p.source_width} × ${p.source_height} px`], ["Stretch", `${p.stretch_percentiles.join(" to ")} percentile`]])}<p class="mono compact">${h(sha)}</p>`);
    const ctx = $("fits-canvas").getContext("2d"), img = ctx.createImageData(p.width, p.height);
    for (let i = 0; i < bytes.length; i++) { const g = bytes.charCodeAt(i); img.data.set([g, g, g, 255], i * 4); }
    ctx.putImageData(img, 0, 0);
  } catch (e) { dialogContent(task, empty(e.message, true)); }
}

function bind() {
  bindPixels($("record"), () => state.doc, scenes.open, native.point);
  bindDive();
  document.addEventListener("click", (e) => {
    const ov = e.target.closest("[data-overlap]");
    if (ov) {
      if (ov.dataset.overlap === "close") { $("overlap").hidden = true; return; }
      const [kind, ...rest] = ov.dataset.overlap.split("|");
      return choose({ kind, id: rest.join("|") });
    }
    const tour = e.target.closest("[data-tour], [data-tour-go]");
    if (tour) {
      if (tour.dataset.tourGo) { const s = TOUR[Number(tour.dataset.tourGo)]; $("dialog").close(); s.run(); return; }
      if (tour.dataset.tour === "end") return $("dialog").close();
      return guide(Number(tour.dataset.tour));
    }
    const mark = e.target.closest("[data-mark]");
    if (mark) return select("observation", mark.dataset.mark);
    const plane = e.target.closest(".plane");
    if (plane) return setPlane(Number(plane.dataset.plane));
    const epoch = e.target.closest("[data-epoch]");
    if (epoch) { stopPlayback(); return setEpoch(epochs().findIndex((x) => x.id === epoch.dataset.epoch), { push: true }); }
    const b = e.target.closest("button[data-action], g[data-action]");
    if (b) runAction(b);
  });
  $("chart").addEventListener("keydown", (e) => { if (e.target.matches("g[data-action]") && ["Enter", " "].includes(e.key)) { e.preventDefault(); runAction(e.target); } });
  $("inspector-tabs").addEventListener("keydown", (e) => {
    const tabs = ["answer", "evidence", "deeper", "history"];
    const i = tabs.indexOf(state.tab);
    const next = { ArrowRight: tabs[(i + 1) % 4], ArrowLeft: tabs[(i + 3) % 4], Home: tabs[0], End: tabs[3] }[e.key];
    if (next) { e.preventDefault(); setTab(next); $(`tab-${next}`).focus(); }
  });
  $("inspector-tabs").addEventListener("click", (e) => { const b = e.target.closest("[data-tab]"); if (b) setTab(b.dataset.tab); });
  $("library-filter").addEventListener("input", renderLibrary);
  $("library-tabs").addEventListener("click", (e) => {
    const b = e.target.closest("[data-library]");
    if (!b) return;
    state.library = b.dataset.library;
    renderLibrary();
    if (state.library === "runs") client.get("/runs").then((r) => { state.runs = list(r.runs); renderLibrary(); }).catch((err) => { $("library").innerHTML = empty(describe(err).message, true); });
  });
  $("trace-back").onclick = () => { const a = state.trace[state.traceIndex]; if (state.traceIndex >= 0) state.traceIndex--; if (state.traceIndex < 0 && a) state.tab = a.returnTab; renderInspector(); };
  $("trace-forward").onclick = () => { if (state.traceIndex < state.trace.length - 1) state.traceIndex++; renderInspector(); };
  $("layers").addEventListener("change", (e) => {
    const l = e.target.dataset.layer;
    if (!l) return;
    state.layers[l] = e.target.checked;
    if (l === "survey") setPlane(state.plane);
    if (l === "inventory" && e.target.checked) loadInventory();
    if (l === "constellations" && e.target.checked) loadConstellations();
    syncUrl(true);
    drawMap();
  });
  for (const id of ["detector", "release", "quality", "mjd-start", "mjd-end", "wave-start", "wave-end"]) $(id).addEventListener("change", updateFilter);
  $("clear-filters").onclick = () => runAction({ dataset: { action: "clear-filters" } });
  $("chart-kind").onchange = () => changeChart($("chart-kind").value);
  $("chart").onchange = e => {
    if (e.target.matches("[data-series-picker]")) {
      changeChart(state.chart, e.target.value);
      $("chart").querySelector("[data-series-picker]")?.focus({ preventScroll: true });
    }
  };
  $("open-measurements-window").onclick = () => {
    $("window-status").textContent = "";
    if (measurements.open()) openPanel("none");
  };
  $("chart-table").onclick = toggleTable;
  $("zoom-in").onclick = () => sky.zoom(.55);
  $("zoom-out").onclick = () => sky.zoom(1.8);
  $("focus-field").onclick = () => focusField();
  $("all-sky").onclick = showAllSky;
  $("plane-prev").onclick = () => setPlane(state.plane - 1);
  $("plane-next").onclick = () => setPlane(state.plane + 1);
  $("separate").onclick = toggleSeparate;
  $("band-strip").addEventListener("keydown", (e) => {
    const d = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: state.separated ? CHANNELS : 0, ArrowUp: state.separated ? -CHANNELS : 0 }[e.key];
    if (d) { e.preventDefault(); setPlane(state.plane + d); }
    else if (e.key === "Home") { e.preventDefault(); setPlane(1); }
    else if (e.key === "End") { e.preventDefault(); setPlane(102); }
  });
  $("image-brightness").oninput = () => setPlane(state.plane, { silent: true });
  for (const b of document.querySelectorAll("[data-mode]")) b.onclick = () => setPointerMode(b.dataset.mode);
  document.querySelector(".map-tools").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-panel]");
    if (b) {
      ++launchRevision;
      openTray(null);
      openPanel(b.getAttribute("aria-expanded") === "true" ? "none" : b.dataset.panel);
    }
  });
  for (const b of document.querySelectorAll("[data-tray]")) {
    b.onclick = () => {
      openTray(b.getAttribute("aria-expanded") === "true" ? null : b.dataset.tray);
    };
  }
  for (const b of document.querySelectorAll(".close-panel")) b.onclick = closePanel;
  $("show-credits").onclick = () => {
    openDialog("Credits & citations", $("attribution").innerHTML);
    $("dialog-content").querySelector("details").open = true;
    $("dialog-content").querySelector(".software-version").textContent = state.health?.software_version || "";
  };
  $("skip-inspector").onclick = (e) => { e.preventDefault(); openPanel("investigations"); $("inspector").focus(); };
  $("play").onclick = play;
  $("epoch-prev").onclick = () => { stopPlayback(); setEpoch(Math.max(0, epochs().findIndex((x) => x.id === state.frame) - 1), { push: true }); };
  $("epoch-next").onclick = () => { stopPlayback(); setEpoch(epochs().findIndex((x) => x.id === state.frame) + 1, { push: true }); };
  $("show-all").onclick = () => {
    stopPlayback();
    repeats.close();
    state.frame = null;
    native.mosaic();
    $("epoch-match-result").textContent = "";
    syncUrl(true);
    renderVisuals();
  };
  $("time-direction").onchange = () => { if (state.playing) { stopPlayback(); play(); } };
  $("epoch-format").onchange = () => {
    const format = $("epoch-format").value;
    const value = $("epoch-value");
    value.value = "";
    value.type = { utc: "datetime-local", mjd: "number", observation: "text" }[format];
    $("epoch-value-label").textContent = { utc: "UTC instant", mjd: "Modified Julian Date", observation: "Exact exposure ID" }[format];
    $("epoch-match-label").hidden = format === "observation";
    $("epoch-match-result").textContent = "";
  };
  $("epoch-search").onsubmit = (event) => {
    event.preventDefault();
    const result = findEpoch(epochs(), $("epoch-format").value, $("epoch-value").value, $("epoch-match").value);
    stopPlayback();
    if (result.error) { $("epoch-match-result").textContent = result.error; return; }
    setEpoch(result.index, { push: true });
    if (result.observation) select("observation", result.observation);
    const offset = result.offsetDays * 86400;
    $("epoch-match-result").textContent = result.observation ? `Located exposure ${result.observation}.`
      : offset === 0 ? "The requested instant matches the recorded epoch start."
      : `Observed epoch starts ${Math.abs(offset).toLocaleString(undefined, { maximumFractionDigits: 2 })} s ${offset < 0 ? "before" : "after"} the requested instant.`;
  };
  $("spacing").onchange = () => { state.spacing = $("spacing").value; renderRibbon(); };
  $("speed").onchange = () => { state.speed = Number($("speed").value); };
  $("ribbon-track").addEventListener("keydown", (e) => {
    const i = epochs().findIndex((x) => x.id === state.frame);
    const n = { ArrowRight: i + 1, ArrowLeft: Math.max(0, i - 1), Home: 0, End: epochs().length - 1 }[e.key];
    if (n !== undefined) { e.preventDefault(); stopPlayback(); setEpoch(n, { push: true }); }
    else if (e.key === " ") { e.preventDefault(); play(); }
  });
  $("open-field").onclick = () => regionDialog("coverage");
  $("show-jobs").onclick = showJobsDialog;
  $("show-system").onclick = showSystem;
  $("show-guide").onclick = () => guide(0);
  $("share").onclick = copyLink;
  $("close-dialog").onclick = () => $("dialog").close();
  $("dialog").addEventListener("close", () => {
    if ($("dialog").open) return; // reopened before the close event was delivered: keep the new content
    dialogTask++;
    state.returnFocus?.focus?.();
  });
  $("dialog").addEventListener("submit", (e) => {
    e.preventDefault();
    if (e.target.id === "api-auth") { client.token = new FormData(e.target).get("token"); $("dialog").close(); return boot(); }
    if (e.target.id !== "region-form") return;
    const fd = new FormData(e.target);
    const pos = parseCoordinates(fd.get("pos"));
    const radius = Number(fd.get("radius"));
    $("pos-error").textContent = pos.error || "";
    $("radius-error").textContent = finite(radius) && radius >= .005 && radius <= .5 ? "" : "Radius must be between 0.005° and 0.5°.";
    if (pos.error || $("radius-error").textContent) return; // values stay as entered
    const intent = fd.get("intent") || "coverage";
    const field = { ra: pos.ra, dec: pos.dec, radius };
    if (intent === "coverage") { $("dialog").close(); return openRecord("field", null, { field }); }
    if (intent === "select") {
      $("dialog").close();
      const cosd = Math.cos(pos.dec * Math.PI / 180);
      const data = canvasLayers();
      const items = ["detections", "sources", "candidates", "reference"].flatMap((k) => list(data[k]).filter((i) => finite(i.ra) && Math.hypot(deltaRA(i.ra, pos.ra) * cosd, i.dec - pos.dec) <= radius));
      return onRegion(items, null, `within ${radius}° of ${pos.ra.toFixed(4)}, ${pos.dec.toFixed(4)}`);
    }
    const limits = {};
    const det = String(fd.get("detectors") || "").replace(/\s+/g, "");
    const maxObs = fd.get("max_observations"), t0 = fd.get("mjd_start"), t1 = fd.get("mjd_end");
    let limitError = "";
    if (det && !/^[1-6](,[1-6])*$/.test(det)) limitError = "Detectors must be numbers 1-6 separated by commas.";
    else if (det) limits.detectors = [...new Set(det.split(",").map(Number))];
    if (maxObs) { const n = Number(maxObs); if (!Number.isInteger(n) || n < 1 || n > (intent === "field" ? 32 : 64)) limitError = `Max observations must be 1-${intent === "field" ? 32 : 64}.`; else limits.max_observations = n; }
    if (t0) limits.mjd_start = Number(t0);
    if (t1) limits.mjd_end = Number(t1);
    if (finite(limits.mjd_start) && finite(limits.mjd_end) && limits.mjd_start > limits.mjd_end) limitError = "MJD to must be at or after MJD from.";
    if (intent === "field") {
      const width = Number(fd.get("cutout_size_deg"));
      if (!finite(width) || width < .01 || width > .5) limitError = "Cutout width must be between 0.01° and 0.5°.";
      else limits.cutout_size_deg = width;
      if (fd.has("run_validation")) limits.run_validation = true;
    }
    $("limits-error").textContent = limitError;
    if (limitError) { e.target.querySelector("details.limits").open = true; return; } // entered values are kept
    const desc = Object.entries(limits).map(([k, v]) => `${k}=${v}`).join(" ");
    if (intent === "field") return submit("/runs", { ...field, ...limits }, `Field run at ${pos.ra.toFixed(4)}, ${pos.dec.toFixed(4)} r=${radius}${desc ? ` (${desc})` : ""}`);
    return submit("/investigations", { ra: pos.ra, dec: pos.dec, category: intent, ...(Object.keys(limits).length ? { options: limits } : {}) },
      `${label(intent)} test at ${pos.ra.toFixed(4)}, ${pos.dec.toFixed(4)}${desc ? ` (${desc})` : ""}`);
  });
  // Forms rendered inside the inspector (review notes) submit here; the dialog has its own handler.
  $("record").addEventListener("submit", (e) => {
    if (e.target.id === "plan-budget") {
      e.preventDefault();
      return planFollowup(e.target.elements.budget.valueAsNumber, true);
    }
    if (e.target.id === "cadence-form") {
      e.preventDefault();
      const { period, amplitude } = e.target.elements;
      return openSensitivity(period.valueAsNumber, amplitude.valueAsNumber);
    }
    if (e.target.id !== "note-form") return;
    e.preventDefault();
    addNote(e.target);
  });
  $("omnibox").addEventListener("submit", (e) => { e.preventDefault(); runOmni(state.omni?.[Math.max(0, state.omniIndex ?? 0)]); });
  $("omni-input").addEventListener("input", () => { state.omniIndex = -1; renderOmni(); $("omni-error").textContent = ""; });
  $("omni-input").addEventListener("keydown", (e) => {
    const n = state.omni?.length || 0;
    if (e.key === "ArrowDown" && n) { e.preventDefault(); state.omniIndex = ((state.omniIndex ?? -1) + 1) % n; renderOmni(); }
    else if (e.key === "ArrowUp" && n) { e.preventDefault(); state.omniIndex = ((state.omniIndex ?? 0) - 1 + n) % n; renderOmni(); }
    else if (e.key === "Escape" && !$("omni-list").hidden) { e.preventDefault(); $("omni-list").hidden = true; $("omni-input").setAttribute("aria-expanded", "false"); }
  });
  $("omni-list").addEventListener("mousedown", (e) => { const li = e.target.closest("[data-i]"); if (li) { e.preventDefault(); runOmni(state.omni[Number(li.dataset.i)]); } });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || $("dialog").open || e.defaultPrevented) return;
    if ($("service-menu").open) { $("service-menu").open = false; $("service-menu").querySelector("summary").focus(); return; }
    if (!$("overlap").hidden) { $("overlap").hidden = true; $("sky").focus(); }
    else if (sky.mode !== "pan") setPointerMode("pan");
    else {
      const tray = document.querySelector("[data-tray][aria-expanded=true]");
      if (tray) { openTray(null); tray.focus(); }
      else if (state.playing) stopPlayback("by you");
      else if (peaks.active()) {peaks.close(); syncUrl(false); renderVisuals(); $("sky").focus();}
      else if (state.repeatFocus) { repeats.close(); renderVisuals(); $("sky").focus(); }
      else if (document.querySelector(".workspace").dataset.panel !== "none") closePanel();
    }
  });
  new ResizeObserver(() => renderChart($("chart"), $("chart-subtitle"), state, (r) => matches(r))).observe($("chart-panel"));
}

async function refreshHealth() {
  try {
    state.health = await client.get("/health");
    $("connection").dataset.state = "connected";
    $("connection").innerHTML = `<i></i>${state.health.offline ? "Offline mode" : "API connected"}`;
    const w = state.health.worker;
    const msg = state.health.offline ? "Offline mode: nothing touches the network. Saved records and cached imagery stay available; uncached imagery and new data wait." :
      !w?.running ? "No data worker is running for this server: saved results are fully usable, but new jobs will wait until a worker starts." : "";
    $("worker-banner").textContent = msg;
    $("worker-banner").hidden = !msg;
  } catch (e) {
    $("connection").dataset.state = "error";
    $("connection").innerHTML = `<i></i>${describe(e).title}`;
    throw e;
  }
}

async function boot() {
  try {
    await refreshHealth();
    const [targets, caps, runs] = await Promise.allSettled([client.get("/targets"), client.get("/capabilities"), client.get("/runs")]);
    state.targets = list(targets.value?.targets);
    state.groups = list(targets.value?.constellations);
    state.capabilities = caps.value || null;
    state.runs = list(runs.value?.runs);
    if (targets.reason) throw targets.reason;
    await applyUrl(parse(INITIAL_SEARCH), { initial: true });
    state.booted = true;
    syncUrl(false);
    document.body.dataset.booted = "1";
    setInterval(() => { if (!document.hidden) refreshHealth().catch(() => {}); }, 30000);
  } catch (e) {
    const d = describe(e);
    if (d.kind === FAILURE.UNAUTHORIZED) {
      openDialog("Connect to HEIMDALL", `<form id="api-auth"><label for="api-token">API access token</label><input id="api-token" name="token" type="password" required autocomplete="off"><p class="compact">Kept only in this tab's memory; never written to links or storage.</p><div class="form-actions"><button class="primary" type="submit">Connect</button></div></form>`, "auth");
    }
    state.error = `${d.title}. ${d.action}`;
    document.body.dataset.booted = "error";
    render();
  }
}

bind();
onCamera(sky.view);
setPlane(2, { silent: true });
render();
wavelengths().then((v) => { state.wavelengths = v; setPlane(state.plane, { silent: true }); renderStrip(); }).catch(() => {});
boot();
