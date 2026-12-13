import { empty, finite, h, list, number, table } from "./records.js";
import { DETECTOR_RANGE_UM } from "./bands.js";
import { seriesDetail, seriesSelector } from "./variability-view.js";
import { chartProbe } from "./chart-probe.js";
import { repeatChooser, repeatDetail, repeatModel } from "./repeat-view.js";

// Chart model (pure): every mark keeps its obs_id so map, chart, table and inspector share one identity.
// Fluxes are grouped by the backend's comparable series; points outside any series are never joined to it.
export function chartModel(state, matches, kind = state.chart, axis = state.axis) {
  if (kind === "repeats") return repeatModel(state,matches);
  const doc = state.doc || {};
  const an = doc.analyses || {};
  const measurements = new Map(list(doc.measurements).map(m => [m.obs_id, m]));
  const omitted = { nonfinite: 0, filtered: 0 };
  const keep = (p) => {
    if (!matches(p)) { omitted.filtered++; return false; }
    return true;
  };
  if (kind === "residuals") {
    const predicted = doc.reference?.status !== "COORDINATE_ONLY" && an.motion?.catalogue_comparison_available !== false;
    const points = [];
    for (const m of list(an.motion?.track).filter(keep)) {
      const residuals = predicted ? m.residual_arcsec : m.linear_residual_arcsec;
      for (const [axis,group] of ["East · circle","North · diamond"].entries()) {
        const y = residuals?.[axis];
        if (!finite(m.mjd) || !finite(y)) { omitted.nonfinite++; continue; }
        points.push({x:m.mjd,y,sigma:m.sigma_arcsec?.[axis],id:m.obs_id,cls:"observed",group,
          diamond:axis===1,detector:m.detector,wavelength:m.wavelength_um});
      }
    }
    return {kind,points,omitted,x:"Modified Julian Date",y:"Residual (arcsec)",
      note: `Measured position minus ${predicted ? "the catalogue prediction" : "the fitted line"}. Bars show position errors. ${predicted ? "A steady shift differs from drift over time." : "These visits also set the fitted line."}`};
  }
  if (kind === "motion") {
    const predicted = doc.reference?.status !== "COORDINATE_ONLY" && an.motion?.catalogue_comparison_available !== false;
    const track = list(an.motion?.track).filter(keep);
    const points = [];
    for (const m of track) {
      const y = m.measured_offset_arcsec?.[axis], e = m.expected_offset_arcsec?.[axis];
      if (finite(m.mjd) && finite(y)) points.push({ x: m.mjd, y, sigma: m.sigma_arcsec?.[axis], id: m.obs_id, cls: "observed", group: `Measured · D${m.detector ?? "?"}` });
      else omitted.nonfinite++;
      if (predicted && finite(m.mjd) && finite(e)) points.push({ x: m.mjd, y: e, id: m.obs_id, cls: "reference", group: "Catalogue expectation" });
    }
    // Excluded epochs have no admissible offset to plot; they are listed with their reasons instead of being drawn.
    const excludedNotes = list(an.motion?.excluded).filter(keep).map((x) => `${x.obs_id}: ${list(x.reasons).join(", ") || "excluded"}`);
    return { kind, points, excluded: [], excludedNotes, omitted, x: "Modified Julian Date", y: `${axis ? "North" : "East"} offset (arcsec)`, line: "reference",
      note: !predicted ? "Measured positions relative to the reference point. Bars show recorded 1σ uncertainties. Catalogue proper motion is unavailable." : "Measured centroid offsets vs the catalogue expectation at each real epoch. Bars: recorded 1σ. Registration is translation-only; offsets are angular, not physical." };
  }
  if (kind === "spectrum") {
    const source = list(doc.sources).find((s) => s.source_id === state.selection?.id);
    const raw = source ? list(source.spectrum?.points) : list(an.variability?.light_curve);
    const points = [], excluded = [];
    for (const p of raw.filter(keep)) {
      if (!(finite(p.wavelength_um) && finite(p.flux_ujy))) { omitted.nonfinite++; continue; }
      const width = p.bandwidth_um ?? measurements.get(p.obs_id)?.forced?.bandwidth_um;
      const mark = { x: p.wavelength_um, y: p.flux_ujy, sigma: p.flux_sigma_ujy > 0 ? p.flux_sigma_ujy : null, xerr: finite(width) && width > 0 ? width / 2 : null, id: p.obs_id,
        cls: p.usable === false ? "excluded" : "observed", group: `Detector ${p.detector ?? "?"}`, detector: p.detector, mjd: p.mjd, reasons: p.reasons, wsource: p.wavelength_source };
      (p.usable === false ? excluded : points).push(mark);
    }
    const coverage = source ? list(source.spectrum?.coverage) : list(an.variability?.spectrum?.coverage);
    return { kind, points, excluded, omitted, coverage, x: "Wavelength (µm)", y: "Flux density (µJy)",
      note: "Each point is one observation at its own calibrated wavelength (horizontal bar: bandwidth). Points are non-simultaneous and are never joined across detectors; shaded bands are detectors without coverage in this selection." };
  }
  if (kind === "cadence") {
    const points = [], excluded = [];
    const raw = list(an.variability?.light_curve);
    for (const p of (raw.length ? raw : list(doc.measurements)).filter(keep)) {
      const f = measurements.get(p.obs_id)?.forced || {};
      const wave = p.wavelength_um ?? f.wavelength_um;
      if (!(finite(p.mjd) && finite(wave) && wave > 0)) { omitted.nonfinite++; continue; }
      const width = p.bandwidth_um ?? f.bandwidth_um;
      const skip = p.usable !== true;
      (skip ? excluded : points).push({x: p.mjd, y: wave, yerr: finite(width) && width > 0 ? width/2 : null,
        id: p.obs_id, detector: p.detector, group: `Detector ${p.detector ?? "?"}`, cls: skip ? "excluded" : "observed",
        reasons: p.reasons?.length ? p.reasons : ["No recorded usable flux"]});
    }
    return {kind, points, excluded, omitted, x: "Modified Julian Date", y: "Wavelength (µm)",
      note: "Vertical bars span the filter bandwidth. Filled points have usable flux. Select a visit to inspect the original measurement."};
  }
  if (kind === "flux") {
    const v = an.variability || {};
    const seriesOf = new Map();
    for (const s of list(v.series)) for (const p of list(s.points)) seriesOf.set(p.obs_id, {s,p});
    const selected = list(v.series).find(s => s.series_id === state.series);
    const points = [], excluded = [];
    for (const p of list(v.light_curve)) {
      const band = seriesOf.get(p.obs_id);
      if (selected && band?.s !== selected || !keep(p)) continue;
      if (!(finite(p.mjd) && finite(p.flux_ujy))) { omitted.nonfinite++; continue; }
      const sigma = band?.p.flux_sigma_ujy ?? p.flux_sigma_ujy;
      const linked = band && list(band.s.points).length > 1;
      const mark = { x: p.mjd, y: p.flux_ujy, sigma: finite(sigma) && sigma > 0 ? sigma : null, id: p.obs_id, detector: p.detector, wavelength: p.wavelength_um,
        group: linked ? `D${band.s.detector} · ${number(band.s.wavelength_um, 4)} µm (${band.s.series_id})` : `D${p.detector ?? "?"} · Unpaired`,
        inSeries: !!linked, cls: p.usable === false ? "excluded" : "observed", reasons: p.reasons };
      (p.usable === false ? excluded : points).push(mark);
    }
    for (const u of selected ? [] : list(v.upper_limits).filter(keep)) {
      const y = u.upper_limit_3sigma_ujy ?? u.upper_limit_ujy ?? u.limit_ujy;
      if (finite(u.mjd) && finite(y)) points.push({ x: u.mjd, y, id: u.obs_id, cls: "limit",
        group: finite(u.upper_limit_3sigma_ujy) ? "Upper limits (3σ)" : "Upper limits (censored)", reasons: u.reasons });
    }
    const series = list(v.series).map((s) => ({ id: s.series_id, detector: s.detector, wavelength: s.wavelength_um, status: s.comparability?.status, test: s.test?.status }));
    return { kind, points, excluded, omitted, series, x: "Modified Julian Date", y: "Flux density (µJy)", line: "series",
      note: "Lines connect comparable visits only. Open triangles mark upper limits. A brightness difference across wavelengths alone cannot establish variability." };
  }
  return { kind: "observations" };
}

const PALETTE = ["#90cfff", "#b4a7ff", "#829dff", "#d995df", "#92d4be", "#f3a3b2", "#c3c9dc"];

function extent(values) {
  const v = values.filter(finite);
  let lo = Math.min(...v), hi = Math.max(...v);
  if (!v.length) return [0, 1];
  if (lo === hi) { const pad = Math.abs(lo) * .05 || 1; return [lo - pad, hi + pad]; }
  const pad = (hi - lo) * .08;
  return [lo - pad, hi + pad];
}

function ticks(lo, hi, n = 5) {
  const step = Math.pow(10, Math.floor(Math.log10((hi - lo) / n)));
  const nice = [1, 2, 5, 10].map((m) => m * step).find((s) => (hi - lo) / s <= n) || step * 10;
  const out = [];
  const start = Math.ceil(lo / nice);
  for (let i = 0; i < n+2 && (start+i)*nice <= hi + nice*1e-9; i++) out.push(Number(((start+i)*nice).toPrecision(12)));
  return out;
}

function tableFor(model) {
  const rows = [...model.points, ...list(model.excluded)].sort((a, b) => a.x - b.x);
  return table([model.x, model.y, model.kind === "cadence" ? "Width (µm)" : "±1σ", "Group", "Observation", "State"], rows.map((p) => [number(p.x, 5), number(p.y, 4), finite(p.yerr) ? number(2*p.yerr, 5) : number(p.sigma, 4),
    h(p.group), `<button type="button" class="text-button" data-action="observation" data-id="${h(p.id)}">${h(p.id)}</button>`,
    h(p.cls === "excluded" ? `Excluded: ${list(p.reasons).join(", ") || "not usable"}` : p.cls === "limit" ? "Upper limit" : p.cls === "reference" ? "Expected" : "Usable")]));
}

export function renderChart(root, subtitle, state, matches) {
  const kind = state.chart;
  if (kind === "observations") {
    const rows = list(state.doc?.measurements || state.doc?.observations || state.coverage?.observations);
    const shown = rows.filter(matches);
    subtitle.textContent = `${shown.length} of ${rows.length} observation records match the current filters.`;
    root.innerHTML = table(["Observation", "Detector", "MJD", "λ (µm)", "State"], shown.map((o) => [
      `<button class="text-button" type="button" data-action="observation" data-id="${h(o.obs_id)}">${h(o.obs_id)}</button>`,
      h(o.detector ?? o.meta?.detector ?? "—"), number(o.mjd ?? o.meta?.mjd_avg ?? o.t_min_mjd, 5), number(o.wavelength_um, 4),
      h(o.status ?? (o.included == null ? "Indexed" : o.included ? "Included" : "Excluded"))]));
    return;
  }
  const model = chartModel(state, matches);
  const variability = state.doc?.analyses?.variability;
  const chooser = kind === "flux" ? seriesSelector(variability, state.series) : kind==="repeats"?repeatChooser(state,model):"";
  const detail = kind === "flux" ? seriesDetail(variability, state.series) : kind==="repeats"?repeatDetail(state,model):"";
  const omittedText = [model.omitted.filtered ? `${model.omitted.filtered} hidden by filters` : "", model.omitted.nonfinite ? `${model.omitted.nonfinite} without a finite value` : "",
    list(model.excluded).length ? `${model.excluded.length} excluded (hollow, with reasons)` : ""].filter(Boolean).join(" · ");
  subtitle.textContent = model.note;
  const plotted = [...model.points, ...list(model.excluded)];
  if (kind==="repeats" && !plotted.length) { root.innerHTML=chooser+detail; return; }
  if (!plotted.length) {
    root.innerHTML = chooser + empty(state.doc?.run_id && kind === "spectrum" ? "Select a field source on the map to view its spectrum."
      : state.doc?.run_id ? "Field runs record per-source measurements: select a source."
      : kind === "residuals" && !model.omitted.filtered ? "No usable residuals were recorded. Inspect the positions and their quality flags."
      : `No ${kind} measurements in this record${omittedText ? ` (${omittedText})` : ""}.`)
      + `<button class="text-button" type="button" data-action="chart" data-id="observations">See observation records</button>`;
    return;
  }
  if (state.tableView) { root.innerHTML = `${chooser}<p class="compact">${h(omittedText)}</p>${tableFor(model)}${list(model.excludedNotes).length ? `<p class="compact">Excluded from the motion fit: ${h(model.excludedNotes.join("; "))}</p>` : ""}${detail}`; return; }
  const width = Math.max(300, root.clientWidth - 24);
  const companion = root.ownerDocument.body.classList.contains("measurement-window");
  const vh = root.ownerDocument.defaultView.innerHeight;
  const height = Math.round(Math.max(220, Math.min(companion ? 570 : 350, vh * (companion ? .5 : .35))));
  const plot = { left: width < 460 ? 59 : 72, right: width - 22, top: 12, bottom: height - 48 };
  const [x0, x1] = extent([...plotted.flatMap((p) => [p.x - (p.xerr || 0), p.x + (p.xerr || 0)]), ...(kind === "spectrum" ? list(model.coverage).flatMap((c) => c.state !== "MEASURED" ? [] : []) : [])]);
  const mean=model.mean;
  const [y0, y1] = extent([...plotted.flatMap((p) => [p.y - (p.sigma || p.yerr || 0), p.y + (p.sigma || p.yerr || 0)]),
    ...(mean ? [mean.flux_ujy-mean.sigma_ujy,mean.flux_ujy+mean.sigma_ujy] : []),
    ...(kind === "residuals" || (kind==="repeats" && (!mean || Math.abs(mean.snr)<6)) ? [0] : [])]);
  const px = (x) => plot.left + (x - x0) / (x1 - x0) * (plot.right - plot.left);
  const py = (y) => plot.bottom - (y - y0) / (y1 - y0) * (plot.bottom - plot.top);
  const groups = [...new Set(plotted.map((p) => p.group))];
  const colour = (g = "") => g === "Catalogue expectation" ? "#b4a7ff" : g.startsWith("Upper") ? "#d5bcff" : PALETTE[groups.indexOf(g) % PALETTE.length];
  let under = "";
  if (mean) {
    const y=py(mean.flux_ujy),top=py(mean.flux_ujy+mean.sigma_ujy);
    under=`<rect x="${plot.left}" y="${top}" width="${plot.right-plot.left}" height="${2*(y-top)}" fill="#94c8ff" opacity=".11"/>
      <path d="M${plot.left} ${y}H${plot.right}" stroke="#c7e2ff" stroke-width="1.4" stroke-dasharray="6 3"/>`;
  }
  if (kind === "spectrum") {
    for (const [det, [lo, hi]] of Object.entries(DETECTOR_RANGE_UM)) {
      if (hi < x0 || lo > x1) continue;
      const cov = list(model.coverage).find((c) => Number(c.detector) === Number(det));
      const a = px(Math.max(lo, x0)), b = px(Math.min(hi, x1));
      if (!cov || cov.state !== "MEASURED") under += `<rect class="nocov" x="${a}" y="${plot.top}" width="${Math.max(0, b - a)}" height="${plot.bottom - plot.top}"><title>Detector ${det}: ${h(cov?.state || "no coverage")}</title></rect>`;
      under += `<path class="det-edge" d="M ${px(Math.max(lo, x0))} ${plot.top} V ${plot.bottom}"/><text class="det-label" x="${a + 3}" y="${plot.top + 10}">D${det}</text>`;
    }
  }
  const xt = ticks(x0, x1, width < 460 ? 3 : 5), yt = ticks(y0, y1);
  const grid = yt.map((t) => `<path class="grid" d="M ${plot.left} ${py(t)} H ${plot.right}"/><text x="${plot.left - 6}" y="${py(t) + 4}" text-anchor="end">${number(t, 3)}</text>`).join("")
    + xt.map((t) => `<path class="grid" d="M ${px(t)} ${plot.top} V ${plot.bottom}"/><text x="${px(t)}" y="${plot.bottom + 16}" text-anchor="middle">${number(t, kind === "spectrum" ? 2 : 1)}</text>`).join("")
    + (y0 < 0 && y1 > 0 ? `<path class="zero" d="M ${plot.left} ${py(0)} H ${plot.right}"/>` : "");
  let lines = "";
  if (model.line) {
    for (const g of groups) {
      if (model.line === "series" && !plotted.some((p) => p.group === g && p.inSeries)) continue;
      if (model.line === "reference" && g !== "Catalogue expectation") continue;
      const pts = model.points.filter((p) => p.group === g && p.cls !== "limit").sort((a, b) => a.x - b.x);
      if (pts.length > 1) lines += `<polyline fill="none" stroke="${colour(g)}" stroke-width="1.2" ${g === "Catalogue expectation" ? 'stroke-dasharray="4 4"' : ""} points="${pts.map((p) => `${px(p.x)},${py(p.y)}`).join(" ")}"/>`;
    }
  }
  const active = new Set([state.selection?.id, ...(state.frameIds || [])].filter(Boolean));
  const marks = plotted.map((p,i) => {
    const x = px(p.x), y = py(p.y), c = colour(p.group);
    const title = `${p.id} · ${p.group} · ${number(p.x, 5)}, ${number(p.y, 4)}${finite(p.sigma) ? ` ± ${number(p.sigma, 4)}` : ""}${p.yerr ? ` · width ${number(2*p.yerr,5)} µm` : ""}${p.cls === "excluded" ? ` · excluded: ${list(p.reasons).join(", ")}` : ""}`;
    const span = p.sigma ?? p.yerr;
    const bars = (finite(span) ? `<path stroke="${c}" d="M ${x-4} ${py(p.y - span)} h8 m-4 0 V ${py(p.y + span)} m-4 0 h8"/>` : "") + (finite(p.xerr) ? `<path stroke="${c}" d="M ${px(p.x - p.xerr)} ${y} H ${px(p.x + p.xerr)}"/>` : "");
    const r = active.has(p.id) ? 6.5 : 4.2;
    const shape = p.cls === "limit" ? `<path d="M ${x - 5} ${y - 4} L ${x} ${y + 4} L ${x + 5} ${y - 4} Z" fill="none" stroke="${c}"/>`
      : p.diamond ? `<rect x="${x-r*.8}" y="${y-r*.8}" width="${r*1.6}" height="${r*1.6}" transform="rotate(45 ${x} ${y})" fill="${c}" stroke="${c}"/>`
      : p.cls === "reference" ? `<rect x="${x - 3.5}" y="${y - 3.5}" width="7" height="7" fill="none" stroke="${c}"/>`
      : `<circle cx="${x}" cy="${y}" r="${r}" fill="${p.cls === "excluded" ? "var(--paper)" : c}" stroke="${c}" stroke-width="${active.has(p.id) ? 2.5 : 1.2}"/>`;
    return `<g tabindex="${p.cls === "reference" ? -1 : 0}" role="button" aria-label="${h(title)}" class="chart-point ${p.cls}" data-action="observation" data-index="${i}" data-id="${h(p.id)}">${shape}${bars}</g>`;
  }).join("");
  root.innerHTML = `${chooser}<div class="chart-legend">${groups.map((g) => `<span><i class="legend-dot" data-c="${h(colour(g))}"></i>${h(g)}</span>`).join("")}
      ${kind === "motion" ? `<button type="button" class="text-button" data-action="axis" data-id="${state.axis ? 0 : 1}">Show ${state.axis ? "east" : "north"} offset</button>` : ""}</div>
    <svg class="chart" viewBox="0 0 ${width} ${height}" role="group" aria-label="${h(model.y)} versus ${h(model.x)}, ${plotted.length} points. A table view is available.">${under}${grid}${lines}${marks}
      <g class="probe-mark" visibility="hidden" aria-hidden="true"><path/><circle r="9"/></g>
      <text x="${(plot.left + plot.right) / 2}" y="${height - 8}" text-anchor="middle">${h(model.x)}</text>
      <text transform="translate(12 ${(plot.top + plot.bottom) / 2}) rotate(-90)" text-anchor="middle">${h(model.y)}</text></svg>
    <button type="button" class="chart-probe" data-action="observation"><span></span><small></small><small></small></button>
    ${omittedText ? `<p class="compact">${h(omittedText)}</p>` : ""}
    ${list(model.excludedNotes).length ? `<p class="compact">Excluded from the motion fit (not plotted): ${h(model.excludedNotes.join("; "))}</p>` : ""}
    ${detail}
    ${list(model.points).some((p) => p.wsource && p.wsource !== "CWAVE_CBAND") ? `<p class="compact">Some wavelengths are not the calibrated CWAVE/CBAND values (see the table's source column).</p>` : ""}`;
  for (const dot of root.querySelectorAll(".legend-dot[data-c]")) dot.style.background = dot.dataset.c; // CSSOM (CSP-safe)
  chartProbe(root, model, plotted, active, px, py, plot);
}
