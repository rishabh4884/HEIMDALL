// Plot published Gaia epochs on their own time scale. Phase is a display
// transform of the selected band's visits, never a new measurement.
import { details, empty, facts, finite, h, label, number, para, table } from "./records.js";

const bands = ["G", "BP", "RP"];
const button = (name, text, id = "", cls = "text-button", attrs = "") =>
  `<button type="button" class="${cls}" data-optical="${name}" data-value="${h(id)}" ${attrs}>${text}</button>`;
const idText = { SAVED_REFERENCE: "Saved Gaia reference", POSSIBLE_REFERENCE: "Possible reference · ambiguous", SEPARATE_SOURCE: "Separate source" };
const reasons = { variability_pipeline: "Gaia variability rejection", noisy_ccd_scatter: "High CCD scatter",
  few_ccds: "Under 5 CCDs", unavailable: "Unavailable", photometry_pipeline: "Gaia photometry rejection",
  missing_time_or_magnitude: "Missing or invalid time or magnitude", missing_flux_or_error: "Missing or invalid flux or error", low_snr: "S/N below 5" };
const explain = r => reasons[r] || label(r);
const fmt = (n, d = 3) => number(n, d);
const pct = n => fmt(n * 100, 1) + "%";
const when = t => fmt(t, 6);
const scale = (x, a, b) => (x-a) / (b === a ? 1 : b-a);
const axis = (x1, y1, x2, y2) => `<line class="guide" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;

export function phaseAt(time, period, origin) {
  return ((time-origin)/period % 1 + 1) % 1;
}

export function magnitudePlot(visits, band, period, chosen, gap) {
  if (!visits.length) return "";
  const time = visits.map(v => v.time), mag = visits.map(v => v.median_mag);
  const lower = Math.min(...mag), upper = Math.max(...mag);
  const pad = Math.max(.01, .06 * (upper-lower));
  const y = m => 13 + 110 * scale(m, lower-pad, upper+pad);
  const x = v => period ? 54 + 379 * phaseAt(v.time, period, time[0]) :
    visits.length === 1 ? 244 : 54 + 379 * scale(v.time, time[0], time.at(-1));
  const caption = period ? `Phase · ${fmt(period, 2)} days` : "BJD (TCB) − 2455197.5 · days";
  const ticks = period ? [0,.25,.5,.75,1] : visits.length === 1 ? [time[0]] : [time[0], (time[0]+time.at(-1))/2, time.at(-1)];
  const tick = t => period ? 54 + 379*t : x({ time: t });
  const gapFill = (from, to) => `<rect class="phase-gap" x="${54 + 379*from}" y="12" width="${379*(to-from)}" height="112"/>`;
  let shade = "";
  if (period && gap) {
    const start = gap.gap_from_phase, end = start + gap.largest_phase_gap;
    shade = gapFill(start, Math.min(1,end)) + (end > 1 ? gapFill(0, end-1) : "");
  }
  const dots = visits.map((v, i) => {
    const cx = x(v), cy = y(v.median_mag);
    const description = `Visit ${i+1} · ${when(v.time)} d · ${band} ${fmt(v.median_mag, 5)} mag · ${v.transit_ids.length} transits`;
    return `<g data-optical="visit" data-value="${i}" class="gaia-visit" tabindex="${i === chosen ? 0 : -1}" role="button" aria-pressed="${i === chosen}" aria-label="${h(description)}">
        <title>${h(description)}</title><circle cx="${cx}" cy="${cy}" r="8" class="hit-zone"/><circle cx="${cx}" cy="${cy}" r="3.4"/></g>`;
  });
  return `<figure class="gaia-chart"><figcaption>${h(band)} · brighter ↑<span>${caption}</span></figcaption>
    <svg viewBox="0 0 460 151" class="history-plot" role="group" aria-label="${caption}">
      ${shade}${[lower-pad, upper+pad].map(m => axis(51,y(m),438,y(m)) + `<text x="44" y="${y(m)+4}" text-anchor="end">${fmt(m,2)}</text>`).join("")}
      ${ticks.map(t => `<text x="${tick(t)}" y="143" text-anchor="middle">${fmt(t, period ? 2 : 1)}</text>`).join("")}
      ${dots.join("")}
    </svg></figure>`;
}

export function powerPlot(screen, period) {
  const data = screen.spectrum;
  if (!data) return "";
  const f = data.frequency_per_day;
  const x = a => 37 + 392 * scale(a, f[0], f.at(-1));
  const y = a => 119 - 105*a;
  const series = values => values.map((p,i) => `${x(f[i]).toFixed(2)},${y(p).toFixed(2)}`).join(" ");
  const ticks = [f[0], (f[0]+f.at(-1))/2, f.at(-1)];
  return `<figure class="gaia-chart"><figcaption>Power · <span class="window-label">sampling window</span><span>Frequency · d⁻¹</span></figcaption>
    <svg class="history-plot power-spectrum" viewBox="0 0 460 146" role="img" aria-label="Lomb–Scargle power and observing window">
      ${[0,.5,1].map(a => axis(36, y(a), 432, y(a)) + `<text x="28" y="${y(a)+4}" text-anchor="end">${a}</text>`).join("")}
      ${ticks.map(t => `<text x="${x(t)}" y="139" text-anchor="middle">${fmt(t,4)}</text>`).join("")}
      <polyline class="spectral-window" points="${series(data.window_power)}"/>
      <polyline class="power" points="${series(data.power)}"/>
      <line class="selected-frequency" x1="${x(1/period)}" x2="${x(1/period)}" y1="6" y2="120"/>
    </svg></figure>`;
}

function diagnostics(screen) {
  if (!screen.best) return "";
  const best = screen.best;
  const noise = table(["Decay (days)", "Smooth tail", "Mixed tail", "Mixed GLS power"], screen.correlated_trials.map(t =>
    [fmt(t.decay_days,1), fmt(t.adjusted_tail), fmt(t.mixed_adjusted_tail), fmt(t.gls_power)]));
  return details("Peak tests and alternative explanations", facts([
    ["Strongest peak", fmt(best.period_days,2) + " d"], ["Power / sampling window", fmt(best.power) + " / " + fmt(best.window_power)],
    ["Trial frequencies", screen.n_grid], ["Cycles observed", fmt(best.cycles,2)], ["Largest phase gap", pct(screen.largest_phase_gap)],
    ["One visit removed · stable", `${screen.stable_deletions} / ${screen.n_visits}`], ["10–90% range", fmt(screen.contrast_mag) + " mag"],
    ["Shuffled maxima ≥ peak", `${screen.trial_exceedances} / 999`], ["Adjusted shuffle tail", fmt(screen.adjusted_tail)]]) +
    noise + para("999 trials per model. Each tail accounts for the frequency scan and three bands. Smooth uses exponential covariance. Mixed adds independent noise and refits by generalised least squares.") +
    screen.cautions.slice(1).map(para).join(""));
}

export function visitInfo(s) {
  const d = s.series, v = d.analysis.bands[s.band].visits[s.visit];
  if (!v) return "";
  return `<strong>Visit ${s.visit+1} / ${d.analysis.bands[s.band].visits.length}</strong>
    <span>${when(v.time)} d · ${fmt(v.median_mag, 5)} mag · ${v.transit_ids.length} transit${v.transit_ids.length === 1 ? "" : "s"}</span>`;
}

function transits(s, band) {
  const rows = s.series.transits;
  const why = Object.entries(band.reasons);
  return details(`All ${rows.length} transits · flags and uncertainties`,
    para("Band-specific times in BJD (TCB) − 2455197.5. The magnitude error is propagated from the flux. Rejected rows remain visible.") +
    (why.length ? table(["Exclusion", "Times flagged"], why.map(([key,n]) => [h(explain(key)), n])) : "") +
    table(["Transit ID", "Time (d)", s.band+" (mag)", "Flux (e⁻/s)", "Screen"], rows.map(r => {
      const b = r.bands[s.band], idx = band.visits.findIndex(v => v.transit_ids.includes(r.transit_id));
      return [idx === -1 ? h(r.transit_id) : button("visit", h(r.transit_id), idx, "frame-id"),
        when(b.time), fmt(b.mag,5) + (finite(b.sigma_mag) ? ` ± ${fmt(b.sigma_mag,5)}` : ""),
        fmt(b.flux,4) + " ± " + fmt(b.flux_error,4), h(b.accepted ? "Retained" : b.reasons.map(explain).join(" · "))];
    })));
}

function seriesView(s) {
  const d = s.series, a = d.analysis, b = a.bands[s.band];
  const screen = b.screen, best = screen.best, period = s.period || best?.period_days;
  const status = { REVIEW: "Candidate cycle", MODEL_SENSITIVE: "Peak depends on noise model", INCONCLUSIVE: "Inconclusive peak" };
  const count = b.visits.length;
  const fixed = a.bands[a.default_band]?.screen?.best;
  const ztf = button("ground", `<strong>Check this star in ZTF ↗</strong><small>${fixed ?
    `Test Gaia ${h(a.default_band)} · ${fmt(fixed.period_days,3)} d` : "Inspect ground-based nights"}${s.period || s.band!==a.default_band ? " · original Gaia selection" : ""}</small>`, "", "ztf-open");
  const selector = bands.map(name => button("band", `${name} <small>${a.bands[name].accepted} / ${d.transits.length}</small>`,
    name, "quiet", `aria-pressed="${s.band === name}"`)).join("");
  const charts = `<div class="optical-plots">${magnitudePlot(b.visits, s.band, null, s.visit)}
    ${best ? magnitudePlot(b.visits,s.band,period,s.visit,!s.period && screen) : ""}</div>`;
  const info = `<strong>${best ? `${status[screen.status]} · ${fmt(best.period_days,1)} d` : "Visit coverage"}</strong>
    <span>${count} visit${count === 1 ? "" : "s"} · ${fmt(screen.span_days,1)} d span</span>${para(screen.reason)}`;
  const alternatives = best && screen.alternatives.length ? `<div class="period-controls"><span>Fold at</span>${[best,...screen.alternatives].map((p,i) =>
    button("period", `${fmt(p.period_days,1)} d`, i, "quiet", `aria-pressed="${period === p.period_days}" title="Power ${fmt(p.power)}"`)).join("")}</div>` : "";
  return `<div class="band-selection" role="group" aria-label="Gaia band and retained transit counts">${selector}</div>
    <div class="gaia-outcome">${info}</div>${ztf}${charts}
    ${count ? `<div class="optical-choice"><div data-optical-current>${visitInfo(s)}</div>
      <input type="range" min="0" max="${count-1}" value="${s.visit}" step="1" aria-label="Optical visit" data-optical-slider ${count < 2 ? "disabled" : ""}></div>` : ""}
    ${best ? alternatives + para(s.period ? "Alternative fold for inspection. Statistics refer to the strongest peak." :
      `Shading marks the largest phase gap (${pct(screen.largest_phase_gap)}). Phase zero is the first retained visit.`)
      + powerPlot(screen, period) + diagnostics(screen) + para(a.scope) : ""}
    ${transits(s, b)}
    ${details("Gaia archive and time scale", facts([["Source ID",d.source.source_id],["Method",d.method_version],["Time",a.time_system],
      ["Photometry",a.magnitude_system], ["ESA SHA-256",d.field_archive.sha256],["CDS SHA-256",d.archive.sha256],["Retrieved",d.archive.fetched_at]]) +
      para("Gaia epochs refer to the Solar System barycentre. Map markers use catalogue positions at J2016.0. No per-transit sky coordinates are inferred."))}
    ${button("export", "Export Gaia series ↓")}`;
}

export function opticalSummary(s) {
  const f = s.field, d = s.series;
  if (d?.status === "COMPLETED") {
    const peak = Object.entries(d.analysis.bands).find(([,b]) => b.screen.status === "REVIEW");
    if (d.source.identity === "SAVED_REFERENCE" && peak)
      return `${d.transits.length} transits · ${peak[0]} candidate ${fmt(peak[1].screen.best.period_days,1)} d`;
    return `${d.transits.length} transits · ${idText[d.source.identity]}`;
  }
  if (f?.status === "COMPLETED") return `${f.sources.length}${f.more ? "+" : ""} time series in ${s.radius}′`;
  if (f?.status === "COLLECTING") return "Searching the field…";
  if (f && f.status !== "NOT_REQUESTED" || s.error) return "Check archive status";
  return "Check optical coverage";
}

function request(s, data, source) {
  if (!data) return para("Checking local records…");
  if (data.status === "COLLECTING") return `<progress aria-label="Loading Gaia data"></progress>` + para(source ?
    "Reading transits and testing visit times against simulated noise…" : "Searching ESA for Gaia DR3 sources with published time series…");
  const msg = s.offline ? "Offline mode reads previously cached responses." : source ?
    "This requests one Gaia DR3 ID from CDS VizieR at CfA." : "Search ESA for published Gaia DR3 time series at this direction.";
  return `<div class="history-request">${data.reason ? empty(data.reason, true) : ""}${para(msg)}
    ${button(source ? "collect" : "search", source ? "Collect Gaia transits" : `Search ${s.radius}′ field`, "", "quiet")}</div>`;
}

export function opticalView(s) {
  const f = s.field, d = s.series;
  if (s.error) return empty(s.error, true) + button("retry", "Reload local Gaia records");
  const tools = `<div class="history-actions">${button("radius", s.radius === 3 ? "Wider field · 12′" : "Narrow field · 3′")}
    ${f?.sources?.length ? button("fit","Frame Gaia sources") : ""}${f?.archive?.sha256 ? button("field-export","Field record ↓") : ""}</div>`;
  if (f?.status !== "COMPLETED") return tools + request(s,f,false);
  if (!f.sources.length) return tools + para(`ESA lists no Gaia DR3 time series inside ${s.radius}′. ${s.radius === 3 ?
    "Try 12′ to inspect nearby objects." : "Try another position or the infrared catalogues."} This leaves the source brightness unconstrained.`);
  const source = f.sources.find(x => x.source_id === s.selected);
  const choices = f.sources.map((p,i) => button("source",
    `<b>G${i+1}</b><span>${h(p.source_id)}<small>${idText[p.identity]} · ${fmt(p.separation_arcsec,2)}″ · G ${fmt(p.g_mean_mag,2)}</small></span>`,
    p.source_id, "position-choice", `aria-pressed="${source === p}"`)).join("");
  const list = source ? details(`Change source · ${f.sources.length}${f.more ? "+" : ""} in ${s.radius}′`, choices) :
    para("Select a Gaia DR3 source. Offsets refer to the search centre at J2016.0. Proximity alone cannot identify a counterpart.") + choices;
  if (!source) return tools + list;
  const selected = `<div class="gaia-source"><strong>G${f.sources.indexOf(source)+1} · ${idText[source.identity]}</strong>
    <span>${h(source.source_id)} · ${fmt(source.separation_arcsec,3)}″</span></div>
    ${source.identity !== "SAVED_REFERENCE" ? para("This light curve belongs to the selected Gaia source. It cannot establish a change in the original target.") : ""}
    ${list}`;
  return `${tools}${selected}${d?.status === "COMPLETED" ? seriesView(s) : request(s,d,true)}
    ${button("field", "Investigate this Gaia position in SPHEREx ↗")}`;
}
