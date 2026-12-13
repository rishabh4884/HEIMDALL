// Render the stored test. Selecting a band changes the plot, never the analysis.
import { action, details, facts, finite, group, h, label, list, number, para, stack, table } from "./records.js";

const seriesName = s => `D${s.detector} · ${number(s.wavelength_um, 4)} µm`;
const tested = s => s.test?.status === "COMPLETED";

function rankPlot(s) {
  const test = s.test, r = test.control_comparison, chi = test.reduced_chi2;
  const stars = list(r?.controls).filter(c => finite(c.reduced_chi2) && c.reduced_chi2 >= 0);
  if (!stars.length || !finite(chi) || chi < 0) return "";
  const max = Math.max(1, chi, ...stars.map(c => c.reduced_chi2));
  const at = v => 12 + 276 * Math.log1p(v) / Math.log1p(max);
  const x = at(chi);
  // Stack identical and very close values instead of making a crowded region look like one star.
  const bins = Array(28).fill(0);
  for (const star of stars) bins[Math.min(27, Math.floor((at(star.reduced_chi2) - 12) / 10))]++;
  const height = 42 / Math.max(...bins);
  const bars = bins.map((n, i) => n ? `<rect x="${12 + i * 10}" y="${66 - n*height}" width="7" height="${n*height}">
    <title>${n} ${n === 1 ? "star" : "stars"}</title></rect>` : "").join("");
  const caption = `Target χ²/ν ${number(chi, 3)}. ${r.exceedances} of ${r.matched_stars} matched stars at or above the target.`;
  return `<figure class="scatter-rank"><svg viewBox="0 0 300 88" role="img" aria-label="${h(caption)}">
    <path d="M12 66H288" stroke="var(--muted)"/><g fill="var(--track)">${bars}</g>
    <path d="M${x} 19V69" stroke="var(--ink)" stroke-width="1.5"/>
    <text x="${x}" y="13" text-anchor="${x > 150 ? "end" : "start"}" fill="var(--ink)">Target ${number(chi, 3)}</text>
    <text x="12" y="82">0</text><text x="150" y="82" text-anchor="middle">χ²/ν · log(1 + x)</text>
    <text x="288" y="82" text-anchor="end">${number(max, 2)}</text></svg>
    <figcaption>Scatter among ${stars.length} field stars on these exposures</figcaption></figure>`;
}

function comparison(s) {
  const t = s.test, r = t?.control_comparison;
  if (!r) return "";
  const stars = list(r.controls);
  const exact = facts([["Series", s.series_id], ["Formal significance", `${number(t.sigma_equivalent, 3)}σ`],
    ["χ² / degrees of freedom", `${number(t.chi2, 2)} / ${number(t.dof,0)}`],
    ["Excluding largest residual", finite(t.leave_one_out_sigma) ? `${number(t.leave_one_out_sigma, 3)}σ` : "Unavailable"],
    ["Error scale applied", `×${number(t.error_scale_applied, 3)}`],
    ["Rank before adjustment", number(r.reference_rank, 5)], ["Bands tested", r.tests],
    ["Adjusted rank", number(r.adjusted_rank, 5)], ["Rank threshold", number(r.limit, 4)],
    ["Minimum stars", r.minimum_stars]]) +
    para("Each star must cover all visits in the same band. The rank counts the target and accounts for all bands tested. Shared noise and colour differences limit its interpretation.") +
    (stars.length ? table(["Gaia DR3 source", "Reduced χ²"], stars.slice().sort((a,b) => b.reduced_chi2 - a.reduced_chi2)
      .map(c => [h(c.gaia_source_id), number(c.reduced_chi2, 6)])) : "") +
    facts(Object.entries(r.excluded || {}).map(([k,v]) => [label(k),v]));
  return `<div class="series-check"><h4>${h(seriesName(s))} · ${h(s.n_epochs)} epochs</h4>
    ${rankPlot(s)}${para(r.reason)}${details("Inspect the calculation and stars", exact)}</div>`;
}

export function seriesEvidence(doc) {
  const v = doc.analyses?.variability, rows = list(v?.series);
  if (!v || (!rows.length && !list(v.upper_limits).length)) return "";
  const eligible = rows.filter(tested);
  const best = eligible.find(s => s.series_id === v.verdict_series_id);
  const summary = `${eligible.length} of ${rows.length} bands tested for brightness changes` +
    (v.n_upper_limits ? ` · ${v.n_upper_limits} upper ${v.n_upper_limits === 1 ? "limit" : "limits"}` : "");
  const buttons = [action("Inspect wavelength by visit", "chart", "cadence", "Check whether later visits cover the same part of the spectrum")];
  if (best) buttons.unshift(action("Isolate this light curve", "series", best.series_id, seriesName(best)));
  else if (v.n_upper_limits || eligible.length) buttons.push(action("Inspect flux and upper limits", "chart", "flux"));
  return group("Brightness sampling", para(summary) + (best ? comparison(best) : "") + stack(buttons));
}

export function seriesSelector(v, id) {
  const rows = list(v?.series);
  const current = rows.find(s => s.series_id === id);
  if (rows.length < 2) return "";
  const sorted = rows.slice().sort((a,b) => Number(tested(b)) - Number(tested(a)) || b.n_epochs-a.n_epochs || b.n_points-a.n_points);
  return `<label class="band-choices">Passband<select data-series-picker>
    <option value="">All ${rows.length} bands</option>
    ${sorted.map(s => `<option value="${h(s.series_id)}" ${s === current ? "selected" : ""}>${h(seriesName(s))} · ${h(s.n_points)} pts · ${h(s.n_epochs)} epochs${tested(s) ? " · tested" : ""} · ${h(s.series_id)}</option>`).join("")}
    </select></label>`;
}
export function seriesDetail(v, id) {
  const s = list(v?.series).find(row => row.series_id === (id || v.verdict_series_id));
  if (!s) return "";
  const info = tested(s) ? comparison(s) : para(`${s.n_points} usable readings across ${s.n_epochs} epochs. This band has too few comparable visits for a change test.`);
  return info ? para("The saved test uses the full series. Display filters affect only the plot and table.") + info : "";
}
