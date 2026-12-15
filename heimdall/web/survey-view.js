// Render the survey record as returned. No new photometric tests or interpolated observations here.
import { details, empty, facts, finite, group, h, label, list, number, para, svg, table } from "./records.js";
import { mjdToDate } from "./timeline.js";

const date = mjd => mjdToDate(mjd)?.toISOString().slice(0, 10) || "—";
const bands = ["W1", "W2"];
const mag = n => number(n, 3);
const reasons = {
  upper_limit: "Upper limit", saturation_or_unknown: "Saturation or unknown fraction", frame_quality: "Frame quality or SAA",
  profile_fit: "Poor or missing profile fit", missing_photometry: "Missing flux or error", moon_mask: "Moon mask",
  low_snr: "Low or missing S/N", blending: "Blend", competing_source: "Competing source", artifact: "Image artefact",
  photometric_quality: "Photometric quality", read_mode: "Read mode", minor_planet: "Minor planet flag",
};
const rejected = value => list(value?.reasons).map(r => reasons[r] || label(r)).join(" · ");
const button = (name, text, attributes = "", cls = "text-button") =>
  `<button type="button" class="${cls}" data-history="${name}" ${attributes}>${text}</button>`;

export function historyPlot(visits) {
  if (!visits.length) return "";
  const lo = visits[0].mjd, hi = visits.at(-1).mjd;
  const x = v => lo === hi ? 248 : 62 + 375 * (v.mjd - lo) / (hi - lo);
  const parts = [];
  let top = 6;
  for (const b of bands) {
    const points = visits.map(v => v.bands[b]).filter(p => finite(p.median_mag));
    if (!points.length) continue;
    const low = Math.min(...points.map(p => p.median_mag - p.review_scale_mag));
    const high = Math.max(...points.map(p => p.median_mag + p.review_scale_mag));
    const y = m => top + 12 + 63 * (m - low) / Math.max(.0001, high - low);
    const marks = visits.map(v => {
      const p = v.bands[b], cx = x(v);
      if (!finite(p.median_mag)) return `<path class="lost" d="M${cx - 2} ${top + 73}l4 4m0 -4l-4 4"/>`;
      return `<line class="scale" x1="${cx}" x2="${cx}" y1="${y(p.median_mag - p.review_scale_mag)}" y2="${y(p.median_mag + p.review_scale_mag)}"/>
        <circle cx="${cx}" cy="${y(p.median_mag)}" r="3.25" class="${p.eligible ? "solid" : "sparse"}"/>`;
    }).join("");
    const line = value => `<line class="guide" x1="58" x2="444" y1="${y(value)}" y2="${y(value)}"/><text x="50" y="${y(value)+4}" text-anchor="end">${number(value, 2)}</text>`;
    parts.push(`<g class="series-${b}">${line(low)}${line(high)}<text x="14" y="${top+48}" class="band">${b}</text>${marks}</g>`);
    top += 94;
  }
  if (!parts.length) return "";
  const ticks = visits.filter((v, i) => i === 0 || i === visits.length - 1 || i % Math.ceil(visits.length/4) === 0 &&
    x(v) < x(visits.at(-1)) - 49 && x(v) > x(visits[0]) + 49);
  const hit = visits.map((v, i) => {
    const left = i ? (x(v) + x(visits[i-1])) / 2 : x(v) - 7;
    const right = i + 1 < visits.length ? (x(v) + x(visits[i+1])) / 2 : x(v) + 7;
    const desc = bands.map(b => `${b} ${mag(v.bands[b].median_mag)} mag, ${v.bands[b].n} retained`).join(", ");
    return `<g class="visit-hit" role="button" tabindex="-1" data-history="visit" data-index="${i}" aria-label="${date(v.mjd)}, ${h(desc)}">
      <title>${date(v.mjd)} · ${h(desc)}</title><rect x="${left}" y="2" width="${Math.max(.1, right-left)}" height="${top-6}"/>
      <line x1="${x(v)}" x2="${x(v)}" y1="2" y2="${top-5}"/></g>`;
  }).join("");
  return `<svg class="history-plot" viewBox="0 0 456 ${top+19}" role="group" aria-label="NEOWISE visit magnitudes. Brighter is higher. Select a visit or use the time slider.">
    ${parts.join("")}${ticks.map(v => `<text x="${x(v)}" y="${top+10}" text-anchor="middle">${date(v.mjd).slice(0,4)}</text>`).join("")}${hit}</svg>`;
}

function coverageStrip(visits) {
  if (!visits.length) return "";
  const size = Math.max(1, ...visits.map(v => v.n_frames));
  return `<div class="visit-coverage" aria-label="Number of matched records per visit">${visits.map((v, i) =>
    button("visit", `<svg aria-hidden="true"><rect width="100%" height="${Math.max(5, Math.round(v.n_frames*100/size))}%"/></svg>`,
      `data-index="${i}" aria-label="${date(v.mjd)} · ${v.n_frames} matched records" title="${date(v.mjd)} · ${v.n_frames} records"`, "visit-bar")).join("")}</div>`;
}

export function frameSummary(row) {
  return Object.entries(row.bands).map(([name, b]) => `${name} ${b.accepted ? mag(b.mag) + " ± " + mag(b.sigma) : rejected(b)}`).join(" · ");
}

export function visitDetail(v, records, chosen) {
  const data = records.filter(r => r.visit === v.index);
  const science = b => {
    const p = v.bands[b];
    return `<span><b>${b}</b> ${p.n ? `${mag(p.median_mag)} mag · ${p.n}${p.eligible ? "" : " sparse"}` : "No usable frames"}</span>`;
  };
  return `<div class="visit-epoch"><strong>${date(v.mjd)}</strong><span>MJD ${number(v.mjd, 4)}</span><span>${v.n_frames} frames</span></div>
    <div class="visit-bands">${bands.map(science).join("")}</div>
    <details class="record-detail visit-table"><summary>Individual exposures and exclusions</summary>
      <p class="compact">Select an ID to mark its measured position. Magnitudes are Vega, errors are catalogue uncertainties.</p>
      ${table(["Exposure / MJD", "W1", "W2", "Offset"], data.map(row => [
        button("frame", `${h(row.id)}<small>${number(row.mjd, 6)}</small>`, `data-index="${h(row.id)}" aria-pressed="${row.id === chosen}"`, "frame-id"),
        ...bands.map(b => row.bands[b].accepted ? `${mag(row.bands[b].mag)} ± ${mag(row.bands[b].sigma)}` : h(rejected(row.bands[b]))),
        `${number(row.separation_arcsec, 3)}″`]))}
    </details>`;
}

function timeline(w) {
  const visits = list(w.visits), plot = historyPlot(visits);
  if (!visits.length) return "";
  return `<div class="history-timeline">
    ${plot ? plot + para("Vega magnitudes · brighter ↑ · scales differ. Bars show the review scale. Hollow points have fewer than three frames. × means none passed.") :
      coverageStrip(visits) + para("Matched frames per visit. None passed the brightness checks. Select a visit to inspect the flags.")}
    <div class="visit-controls">
      ${button("back", svg("prev"), 'aria-label="Previous infrared visit"', "quiet")}
      ${button("play", "Play", 'aria-label="Play observed infrared visits"', "quiet")}
      ${button("next", svg("next"), 'aria-label="Next infrared visit"', "quiet")}
      <input type="range" data-visit min="0" max="${visits.length-1}" step="1" value="0" aria-label="NEOWISE visit">
      <output data-count></output>
    </div>
    <div data-visit-detail></div>
  </div>`;
}

function massPanel(c) {
  const point = c.matches?.[0];
  if (!point) return para("No 2MASS counterpart within the position cut. This search uses a source catalogue, so there is no image-based flux limit.");
  return `<div class="visit-epoch"><strong>${date(point.mjd)}</strong>${button("mass", `Mark 2MASS ${h(point.id)} ↗`)}</div>` +
    facts(Object.entries(point.bands).map(([b, v]) => [b, v.accepted ? `${mag(v.mag)} ± ${mag(v.sigma)} mag` : rejected(v)]).concat([
      ["Offset", `${mag(point.separation_arcsec)}″`], ["J − Ks", c.colour ? `${mag(c.colour.j_minus_ks_mag)} ± ${mag(c.colour.sigma_independent_mag)} mag` : null]]));
}

function checks(w) {
  const screen = w.screen;
  if (!screen) return "";
  const pairs = bands.map(b => {
    const c = screen.by_band[b], p = c.strongest;
    return `<h4>${b} · ${c.eligible_visits} eligible visits</h4>` + (p ?
      `${para(`${c.flagged_pairs} of ${c.pairs} pairs flagged. Largest scaled change ${mag(p.delta_mag)} mag over ${number(p.days, 1)} days.`)}
        <div class="history-actions">${[p.first, p.last].map(i => button("visit", date(w.visits[i].mjd), `data-index="${i}"`)).join("")}</div>`
      : para("Three visits with at least three good frames each are needed for the pair screen."));
  }).join("");
  const rows = bands.flatMap(b => Object.entries(w.bands[b].exclusions).sort((a,b) => b[1]-a[1]).map(([k,n]) => [b, h(reasons[k] || label(k)), number(n)]));
  return details(`Visit comparisons · ${screen.pair_count} pairs`, pairs + para(screen.interpretation)) +
    (rows.length ? details("Why frames were excluded", para("A frame can fail several checks in one band and still be usable in the other.") +
      table(["Band", "Reason", "Frames"], rows)) : "");
}

function otherPositions(w) {
  if (!w.other_positions?.length) return "";
  return group("Other positions in the field", para("These separate locations recur in at least eight frames across three visits. Select one to mark it, then open its own search.") +
    `<div class="nearby-positions">${w.other_positions.map((p, i) => button("nearby",
      `<b>${i+1}</b><span>${number(p.ra_deg, 6)}°, ${number(p.dec_deg, 6)}°<small>${p.n_frames} frames · ${p.visits} visits · ${number(p.distance_from_cone_centre_arcsec,1)}″ from cone centre</small></span>`,
      `data-index="${i}"`, "position-choice")).join("")}</div>
    <div data-position-action hidden>${button("branch", "Open selected position", "", "quiet")} ${button("field", "Investigate in SPHEREx")}</div>`);
}

export function surveyView(s) {
  const d = s.data, c = d?.catalogues || {}, w = c.neowise, m = c["2mass"];
  const messages = { COLLECTING: `Reading ${d?.active === "2mass" ? "2MASS" : "NEOWISE"}…`,
    UNAVAILABLE: "No usable archive response", NOT_REQUESTED: "No saved survey history", PARTIAL: "One survey is available" };
  const ready = d?.status === "COMPLETED";
  const querying = d?.status === "COLLECTING";
  const canCollect = d && !querying && !ready && d.status !== "BUSY";
  const context = `<div class="history-actions">${button("centre", "Use map centre")}${s.override ? button("return", "Return to selection") : ""}
    ${w?.matches?.length || m?.matches?.length || w?.other_positions?.length ? button("fit", "Frame infrared positions") : ""}
    ${d?.created_at ? button("export", "Infrared record ↓") : ""}</div>`;
  const body = `<h3>${h(s.name)}</h3>${context}${s.query ? `<section class="gaia-tool">
    <button type="button" data-optical="toggle" aria-expanded="false"><strong>Gaia DR3 · Optical</strong><small></small></button>
    <div data-optical-content hidden></div></section>
    ${button("ground","<strong>ZTF DR24 · Ground</strong><small>Light curves at this position ↗</small>","","ztf-open")}` : ""}`;
  if (s.disabled) return (s.disabledCentre ? `<h3>${h(s.name)}</h3>` : body) + para(s.disabled);
  if (s.error) return body + empty(s.error, true) + button("reload", "Reload local status");
  if (!d) return body + empty("Reading local history…");
  const prep = ready ? "" : `<div class="history-request" role="status">
    <strong>${h(messages[d.status] || d.reason || label(d.status))}</strong>
    ${querying ? '<progress aria-label="Archive request in progress"></progress>' + para("You can keep inspecting the sky. Completed queries are cached locally.") :
      para(s.offline ? "Offline mode uses previously cached catalogues." : "Collecting sends sky coordinates to NASA/IPAC IRSA. Only missing tables are requested.")}
    ${canCollect ? button("collect", d.status === "NOT_REQUESTED" ? "Collect survey data" : "Retry missing data", "", "primary") : ""}
    ${d.status === "BUSY" ? button("reload", "Reload status") : ""}</div>`;
  const why = d.interpretation?.association_note || (d.reference.mode === "PROPAGATED" ? "Follow the recorded motion to each observation date." :
    "Search at a fixed sky position. Moving objects may leave the search radius.");
  const failed = c => c && c.status !== "COMPLETED" ? empty(c.reason || "Catalogue unavailable.", true) : "";
  const wise = w?.status === "COMPLETED" ? `<div class="visit-epoch"><strong>NEOWISE</strong><span>${w.n_usable_frames} of ${w.n_matched_frames} frames usable</span></div>
    ${timeline(w)}${para(d.interpretation?.next_check)}${checks(w)}` : w ? group("NEOWISE", failed(w)) : "";
  const mass = m ? group("2MASS · earlier near-infrared record", m.status === "COMPLETED" ? massPanel(m) : failed(m)) : "";
  const provenance = details("Catalogue queries and selection", para(d.interpretation?.scope) + facts([
    ["Method", d.method_version], ["Direction", `${number(d.reference.ra_deg, 8)}°, ${number(d.reference.dec_deg, 8)}°`],
    ["Reference", d.reference.source_id || "Fixed position"], ["Version", d.reference.investigation_id]]) +
    Object.values(c).map(x => facts([["Table", x.table], ["Status", x.status], ["Rows", x.n_rows], ["Search radius", x.cone ? x.cone.radius_arcsec + "″" : null],
      ["Match radius", x.radius_arcsec ? x.radius_arcsec + "″" : null], ["Retrieved", x.fetched_at], ["SHA-256", x.sha256]])).join(""));
  return `${body}${para(why)}${prep}${!w && !m ? para("Look for an earlier 2MASS position and J, H, Ks photometry. Check repeated NEOWISE W1 and W2 measurements within each band.") : ""}
    ${wise}<div data-marker-info hidden></div>${mass}${w ? otherPositions(w) : ""}${provenance}`;
}
