// Payloads come from saved investigations. Only the reference to the view stays in this browser.
import { parse, serialize } from "./state.js";

const PREFIX = "heimdall.deep-dive.v1.";
const rows = value => Array.isArray(value) ? value : [];
const clean = value => String(value || "").replaceAll("_", " ").toLowerCase();
const notes = {
  SATURATION_OR_NONLINEARITY_FLAGS: "Detector flags indicate saturation or a nonlinear response.",
  CENTROID_NOT_CONVERGED: "The position fit did not converge.",
  MASKED_FRACTION_EXCEEDS_LIMIT: "Too much of the image was masked for this measurement.",
  NOT_COVERED: "The exposure did not cover the target.",
};
const reasons = codes => rows(codes).map(code => notes[code] || clean(code)).filter(Boolean).join(" ");
const validPosition = p => p && Number.isFinite(p.ra_deg) && p.ra_deg >= 0 && p.ra_deg < 360 && Number.isFinite(p.dec_deg) && Math.abs(p.dec_deg) <= 90;
const cameraAt = (p, span) => validPosition(p) ? { ra: p.ra_deg, dec: p.dec_deg, span } : null;

export function reviewFindings(doc) {
  if (!doc) return [];
  const ref = doc.reference?.position_at_discovery_epoch;
  const camera = cameraAt(ref, .12) || cameraAt(doc.reference, .12) || cameraAt({ ra_deg: doc.target?.seed_ra_deg, dec_deg: doc.target?.seed_dec_deg }, .12);
  const measurements = new Map(rows(doc.measurements).map(m => [m.obs_id, m]));
  const observations = new Map();
  function flag(id, method, why) {
    if (!id) return;
    if (!observations.has(id)) {
      const measurement = measurements.get(id);
      const expected = cameraAt(measurement?.expected, .12);
      observations.set(id, { kind: "observation", id, camera: expected || camera, checks: [],
        anchor: expected ? { ra: expected.ra, dec: expected.dec, label: doc.reference?.status === "COORDINATE_ONLY" ? "Requested sky position" : "Predicted target position" } : null,
        detector: measurement?.detector, wavelength: measurement?.wavelength_um });
    }
    observations.get(id).checks.push({ method, why });
  }
  for (const x of rows(doc.analyses?.motion?.excluded)) flag(x.obs_id, "Motion fit", reasons(x.reasons) || "The saved fit excludes this exposure.");
  for (const x of rows(doc.analyses?.variability?.light_curve)) {
    if (x.usable === false) flag(x.obs_id, "Light curve", reasons(x.reasons) || "The saved light curve excludes this measurement.");
  }
  for (const x of rows(doc.observations)) {
    if (x.included === false) flag(x.obs_id, "Field reduction", reasons(x.exclusion_reasons) || "The field reduction excludes this exposure.");
  }
  const flags = [...observations.values()].map(x => ({ ...x, title: x.checks.length > 1 ? "Exposure excluded from multiple analyses" : `Exposure excluded · ${x.checks[0].method}`,
    detail: x.checks.map(check => `${check.method} · ${check.why}`).join(" ") }));
  const candidates = rows(doc.candidates).filter(c => c.candidate_id && ["ATTEND", "WATCH"].includes(c.candidate?.attention_level));
  candidates.sort((a, b) => (a.follow_up?.rank ?? Infinity) - (b.follow_up?.rank ?? Infinity));
  return [...candidates.map(c => ({ kind: "candidate", id: c.candidate_id, camera: cameraAt(c.position, .06),
    anchor: validPosition(c.position) ? { ra: c.position.ra_deg, dec: c.position.dec_deg, label: "Candidate position" } : null,
    title: `${c.candidate.attention_level === "ATTEND" ? "Priority review" : "Watch"} · ${clean(c.kind) || "candidate"}`,
    detail: c.candidate.attention_reason?.note || c.explanation || `Saved field assessment: ${clean(c.candidate.attention_level)}.` })), ...flags];
}

export function recordVersion(doc) {
  if (doc?.investigation_id) return { kind: "version", id: doc.investigation_id };
  if (doc?.run_id) return { kind: "run", id: doc.run_id };
  return null;
}

export function pinnedQuery(doc, view) {
  const record = recordVersion(doc);
  return record ? serialize({ ...view, record }) : null;
}

function validPin(pin) {
  if (typeof pin?.title !== "string" || typeof pin.query !== "string") return false;
  const parsed = parse(pin.query);
  return !parsed.problems.length && ["version", "run"].includes(parsed.record?.kind);
}

export function savedPins(storage) {
  const pins = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(PREFIX)) continue;
    try {
      const value = JSON.parse(storage.getItem(key));
      if (validPin(value)) pins.push({ ...value, key });
    } catch { /* Ignore a damaged entry without discarding other saved views. */ }
  }
  return pins.sort((a, b) => b.created - a.created);
}

export function savePin(storage, title, query) {
  const pin = { title, query, created: Date.now() };
  if (!validPin(pin)) throw new Error("Open a saved investigation or field run first.");
  if (savedPins(storage).some(p => p.query === query && p.title === title)) return;
  storage.setItem(PREFIX + crypto.randomUUID(), JSON.stringify(pin));
}

export const reviewScopes = { full: "Full exposure review", image_fit: "Image fits", motion_sampling: "Motion sampling" };

export const fitMethods = { ROBUST_TREND: "Local S/N trend", MATCHED_MEDIAN: "Median selected by held-out stars", POOLED_MEDIAN:"Matched median · five or more stars", NEAREST_THREE: "Three nearest in S/N" };

export function comparisonWarning(fit) {
  if (!fit) return "";
  const notes=[];
  if (fit.method_disagreement) notes.push("The nearest three stars give a different flag.");
  const check=fit.peer_check, n=rows(check?.changes).length;
  if (n) notes.push(`The flag changes in ${n} of ${check.n_eligible} supported star omissions.`);
  return notes.join(" ");
}

// A target that could not be fitted can still have stars on the same image worth inspecting.
export function reviewStars(report, doc, obsId, selected=null) {
  if (!report || report.investigation_id !== doc?.investigation_id) return null;
  const fit = rows(report.image_fit?.ranked).find(r => r.obs_id === obsId);
  if (fit) {
    const controlIds=new Set(rows(fit.controls).map(c=>c.gaia_source_id));
    const pool=rows(fit.prediction_peers).filter(s=>!controlIds.has(s));
    const source=rows(doc.measurements).find(m=>m.obs_id===obsId);
    const stars=new Map(rows(source?.control_fluxes).map(c=>[String(c.gaia_source_id).trim().replace(/^Gaia\s+DR3\s+/i,""),c]));
    const more=pool.filter(s=>stars.has(s));
    const controls=rows(fit.controls).slice();
    if (more.includes(selected)) controls.push({...stars.get(selected),gaia_source_id:selected});
    return {...fit,more,controls:controls.map(c=>({...c,
      omission:rows(fit.peer_check?.trials).find(t=>t.star===c.gaia_source_id),
      changes:rows(fit.peer_check?.changes).includes(c.gaia_source_id)}))};
  }
  const check = rows(report.image_fit?.learning?.field_checks).find(r => r.obs_id === obsId);
  if (!check) return null;
  const source = rows(doc.measurements).find(m => m.obs_id === obsId);
  const stars = new Map(rows(source?.control_fluxes).map(c => [String(c.gaia_source_id).trim().replace(/^Gaia\s+DR3\s+/i, ""), c]));
  const controls = rows(check.stars).slice().sort((a,b) => b.log_ratio - a.log_ratio).filter(s => stars.has(s.star))
    .slice(0, 3).map(s => ({ ...stars.get(s.star), gaia_source_id: s.star, logRatio: s.log_ratio }));
  return controls.length ? { controls, field: true } : null;
}

export function reportFinding(report, doc, obsId) {
  if (!doc || report.investigation_id !== doc.investigation_id) return null;
  const m = rows(doc.measurements).find(x => x.obs_id === obsId);
  if (!m) return null;
  const fit = rows(report.image_fit?.ranked).find(x => x.obs_id === obsId);
  const check = rows(report.image_fit?.learning?.field_checks).find(x => x.obs_id === obsId);
  const gap = report.motion_sampling;
  const inGap = gap?.from_obs === obsId || gap?.to_obs === obsId;
  const skipped = rows(report.image_fit?.skipped).find(x => x.obs_id === obsId);
  if (!fit && !inGap && !skipped && !check) return null;
  const expected = cameraAt(m.expected, .12);
  const detail = [];
  if (fit) {
    const base = fit.predicted_chi2_red ?? fit.control_median_chi2_red;
    const reason = fit.bracketed === false ? "The comparison stars lie on one side in S/N. Ratio only." :
      fit.flagged ? "Inspect the target profile against the local stars." : "Below the review criteria.";
    detail.push(`Reduced χ² ${fit.target_chi2_red.toFixed(2)} vs ${base.toFixed(2)} · ${fitMethods[fit.prediction_method] || fitMethods.NEAREST_THREE}. ${reason}`);
    const warning=comparisonWarning(fit);
    if (warning) detail.push(warning);
  }
  if (check && (!fit || check.flagged)) detail.push(`${check.higher} of ${check.matched} stars fit worse than in their other images. Median χ² ratio ${check.ratio.toFixed(2)}×.${check.flagged ? " Check for a shared image effect." : ""}`);
  if (inGap) detail.push(`${gap.from_obs === obsId ? "Last fitted exposure before" : "First fitted exposure after"} the ${gap.gap_days.toFixed(1)}-day gap in the motion track.`);
  if (skipped) detail.push(skipped.reason + ".");
  return { kind: "observation", id: obsId, title: inGap ? "Motion-track gap" : fit ? "Point-source fit review" : check ? "Repeated field stars" : "Image-fit comparison unavailable",
    detail: detail.join(" "), camera: expected, detector: m.detector, wavelength: m.wavelength_um,
    anchor: expected ? { ra: expected.ra, dec: expected.dec, label: doc.reference?.status === "COORDINATE_ONLY" ? "Requested sky position" : "Predicted target position" } : null };
}

export function firstReviewExposure(report) {
  const fit = rows(report.image_fit?.ranked);
  const checks = rows(report.image_fit?.learning?.field_checks);
  return fit.find(x => x.flagged)?.obs_id || checks.find(c => c.flagged)?.obs_id || report.motion_sampling?.to_obs ||
    fit.find(x => x.bracketed !== false)?.obs_id || fit[0]?.obs_id || checks.slice().sort((a, b) => b.matched - a.matched)[0]?.obs_id || null;
}

export function comparisonStars(fit, coordinates, version, observation) {
  const same = coordinates?.investigation_id === version && coordinates?.obs_id === observation;
  const positions = new Map((same ? rows(coordinates.positions) : []).map(p => [p.gaia_source_id, p]));
  return rows(fit?.controls).map((control, i) => {
    const position = positions.get(control.gaia_source_id);
    return { ...control, letter: String.fromCharCode(65 + i), position: validPosition(position) ? position : null };
  });
}
