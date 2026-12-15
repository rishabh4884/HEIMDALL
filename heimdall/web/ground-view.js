import { details, facts, finite, h, number, para, table } from "./records.js";
import { date, nightPlot, offsetPlot, predictionPlot, scanPlot } from "./ground-plots.js";
import { mjdToDate } from "./timeline.js";

const why = {
  POSITION: "Outside 1″",
  COMPETING_DETECTIONS: "Nearby detection in same exposure",
  BAD_EPOCH: "Bad epoch · flag bit 15",
  CATALOGUE_FLAGS: "Additional catalogue flags",
  MAGNITUDE_OR_ERROR: "Missing magnitude or invalid error",
  BRIGHT_LIMIT: "Bright limit · saturation risk",
  NEAR_LIMIT: "Less than 0.5 mag above depth limit or missing limit",
  ZEROPOINT_SCATTER: "Uncertain zero point",
  PROFILE: "Profile χ or sharpness",
  EXPOSURE_QUALITY: "Airmass or exposure time",
};
const association = {
  POSITION_ONLY: "Position consistent · identity unconfirmed",
  CONFLICT: "Competing detection in the same exposure",
  PARTIAL_PATH: "Less than 80% of exposures on the expected track",
  OFFSET: "Outside the expected position",
};
export const perPage = 20;
const fmt = (n, d = 3) => number(n, d);
const pct = x => (finite(x) ? fmt(100 * x, 2) + "%" : "—");
const precise = v => (finite(v) ? v.toFixed(5) : "—");
const act = (key, text, value = "", extra = "", cls = "quiet") =>
  `<button type="button" class="${cls}" data-ztf="${key}" data-value="${h(value)}" ${extra}>${text}</button>`;
const active = on => `aria-pressed="${on}"`;
const option = (v, text, on) => `<option value="${h(v)}" ${on ? "selected" : ""}>${h(text)}</option>`;
const nightDate = n => (n ? date(n.mjd) : "—");
const step = (key, text, step, disabled) => act(key, text, step, disabled ? "disabled" : "");
const signed = n =>
  finite(n) ? (n > 0 ? "+" : "") + (Math.abs(n) < 1e-4 && n !== 0 ? n.toExponential(3) : fmt(n, 5)) : "—";

export function beginSeries(data, oid = data.default_oid) {
  const s = data.series?.find(s => s.oid === oid);
  if (!s) return null;
  const rows = new Map(s.rows.map(r => [r.expid, r]));
  const nights = new Map();
  s.nights.forEach((n, i) => n.exposures.forEach(id => nights.set(id, i)));
  const blocks = s.transfer?.blocks || [];
  const byNight = new Map();
  blocks.forEach((b, k) => b.indices.forEach((i, j) => byNight.set(i, { k, j })));
  const view = {
    s,
    rows,
    nights,
    blocks,
    byNight,
    night: null,
    expid: null,
    year: 0,
    errors: true,
    fold: s.transfer ? "gaia" : s.scan ? 0 : null,
    filter: "all",
    page: 0,
  };
  if (s.nights.length) chooseNight(view, blocks[0]?.indices[0] ?? 0);
  else if (s.rows.length) chooseRow(view, s.rows[0].expid);
  return view;
}

export function chooseRow(v, id) {
  if (!v.rows.has(id)) return false;
  v.expid = id;
  v.night = v.nights.get(id) ?? null;
  v.year = v.byNight.get(v.night)?.k ?? v.year;
  return true;
}

export function chooseNight(v, i) {
  const n = v.s.nights[i];
  return n ? chooseRow(v, n.representative) : false;
}

export function nearest(v, mjd) {
  if (!finite(mjd) || !v.s.nights.length) return null;
  return v.s.nights.reduce((best, n, i, ns) => (Math.abs(n.mjd - mjd) < Math.abs(ns[best].mjd - mjd) ? i : best), 0);
}

export function currentPeriod(v) {
  return v.fold === "gaia" ? v.s.transfer?.period_days : v.s.scan?.peaks[v.fold]?.period_days;
}

function seriesStrip(data, v) {
  const rows = data.series
    .map(s => option(s.oid, `${s.filtercode}  ·  ${s.n_nights} nights  ·  ${s.oid}`, s === v.s))
    .join("");
  const s = v.s;
  return `<div class="ztf-instrument"><label>Object · ${data.n_series} series<select data-ztf-series aria-label="ZTF object and filter">${rows}</select></label>
    <div><strong>${s.n_accepted} / ${s.n_rows}</strong><small>exposures kept</small></div>
    <div><strong>${fmt(s.span_days, 1)} d</strong><small>nightly span</small></div>
    <div><strong>${fmt(s.median_arcsec)}″</strong><small>median offset</small></div>
    <div><strong>${fmt(s.range_90_10_mag)}</strong><small>P90 − P10 · mag</small></div></div>`;
}

function periodSummary(data, v) {
  const t = v.s.transfer;
  if (!t)
    return para(
      v.s.n_nights
        ? data.next_check
        : "All exposures excluded in this series. Inspect positions, flags and other object IDs."
    );
  const scored = finite(t.relative_gain),
    pos = t.relative_gain > 0;
  const result = scored
    ? `${pct(Math.abs(t.relative_gain))} ${t.relative_gain === 0 ? "change in" : pos ? "less" : "more"} error`
    : "No reliable yearly fit";
  const note = scored
    ? `${t.improved_blocks} of ${t.n_blocks} years improved · ${t.n_used} nights · adjusted tail ${fmt(t.adjusted_tail, 4)}`
    : "";
  const title =
    t.status === "CHECK_AGREEMENT"
      ? "Agreement to review"
      : scored
        ? pos
          ? t.largest_phase_gap > 0.25
            ? "Coverage limits this fit"
            : "Mixed evidence"
          : "No predictive gain"
        : "Period test unavailable";
  const reasons = t.cautions?.length ? t.cautions : [t.reason];
  return `<section class="ztf-verdict"><div><span>Gaia ${h(t.gaia_band)} · ${fmt(t.period_days, 5)} d</span>
      <strong>${title}</strong></div><div><strong>${result}</strong><span>${note}</span></div></section>
    ${para(scored ? (pos ? reasons[0] : "The fixed period did not reduce error against independent yearly trends. Compare the years below.") : t.reason)}
    ${
      scored
        ? details(
            `Test details · ${t.cautions.length} caution${t.cautions.length === 1 ? "" : "s"}`,
            `<ul>${reasons.map(r => `<li>${h(r)}</li>`).join("")}</ul>` +
              facts([
                ["Original Gaia result", data.proposal.reason],
                ["Period", `${fmt(t.period_days, 8)} d · ${h(t.gaia_band)}`],
                ["Prediction error reduction", pct(t.relative_gain)],
                ["Largest phase gap", pct(t.largest_phase_gap)],
                [
                  "Phase rotations",
                  `${t.exceedances} / ${t.draws} equal or better · ${t.family} series · seed ${t.seed}`,
                ],
                ["Family-adjusted tail", fmt(t.adjusted_tail, 5)],
                ["Phase origin", `HJD ${fmt(t.phase_origin_hjd, 7)}`],
              ]) +
              para(
                "Each year supplies its own offset and linear trend. The remaining years set amplitude and phase. The error compares mean squared deviations, giving each year equal weight. A small tail under random yearly phases cannot establish identity."
              )
          )
        : ""
    }`;
}

function coverage(v) {
  const a = v.s.transfer?.phase_coverage;
  if (!a) return "";
  const top = Math.max(1, ...a.bins.map(b => b.exposures));
  const body = a.bins
    .map((b, i) => {
      const high = (40 * b.exposures) / top,
        used = (40 * (b.exposures - b.excluded)) / top;
      const range = `Phase ${b.from_phase}–${b.to_phase} · ${b.exposures} exposures, ${b.excluded} excluded · ${b.used} of ${b.nights} nights in test`;
      return act(
        "reason",
        `<svg aria-hidden="true" viewBox="0 0 18 41" preserveAspectRatio="none">
      <rect y="${40 - high}" width="18" height="${high - used}"/><rect class="kept" y="${40 - used}" width="18" height="${used}"/></svg>`,
        `phase-${i}`,
        `aria-label="${range}" title="${range}" ${b.exposures ? "" : "disabled"}`,
        "ztf-bin"
      );
    })
    .join("");
  const focus = `<div class="ztf-coverage"><div><strong>${pct(a.width)} of the cycle outside the fit</strong>
    ${para(`No tested night between phases ${fmt(a.from_phase)} and ${fmt(a.to_phase)}${a.wraps ? " across phase zero" : ""} (${fmt(a.gap_days, 2)} d). ${a.next_check}`)}
    ${a.exposures.length ? act("reason", `Inspect gap · ${a.n_excluded} of ${a.exposures.length} exposures excluded`, "gap", "", "text-button") : ""}
    </div><div><small>At the Gaia period · <b class="ztf-actual">retained</b> / <b class="ztf-expect">excluded</b></small>
    <div class="ztf-hist">${body}</div><div class="ztf-ends"><span>0</span><span>Phase</span><span>1</span></div></div></div>`;
  return a.width > 0.25 ? focus : details(`Phase coverage · largest gap ${pct(a.width)}`, focus);
}

function nightTools(v) {
  const ns = v.s.nights,
    n = ns[v.night];
  if (!ns.length) return "";
  const selected = v.night ?? 0;
  return `<div class="ztf-scrub"><div class="ztf-actions">
    ${step("move", "Previous night", -1, v.night === 0)}${step("move", "Next night", 1, v.night === ns.length - 1)}
    <label>Nearest <input type="date" aria-label="Find closest observing night (UTC)" data-ztf-date value="${n ? nightDate(n) : ""}" min="${nightDate(ns[0])}" max="${nightDate(ns.at(-1))}"></label>
    ${act("extreme", "Brightest", "min")}${act("extreme", "Faintest", "max")}
    <label><input type="checkbox" data-ztf-errors ${v.errors ? "checked" : ""}> Error bars</label>
    </div><div class="ztf-track"><input type="range" aria-label="ZTF night" min="0" max="${ns.length - 1}" value="${selected}" step="1" data-ztf-slider ${ns.length < 2 ? "disabled" : ""}>
    <output data-ztf-count>${n ? selected + 1 : "—"} / ${ns.length}</output></div></div>`;
}

export function reading(v) {
  const r = v.rows.get(v.expid),
    n = v.s.nights[v.night];
  if (!r) return "";
  const b = v.byNight.get(v.night),
    t = b ? v.blocks[b.k] : null;
  const stamp = mjdToDate(r.mjd).toISOString().replace("T", " ").slice(0, 19);
  const summary = n
    ? `<div><span>${nightDate(n)} · ${n.n} exposure${n.n === 1 ? "" : "s"}</span><strong>${fmt(n.mag, 4)} ± ${fmt(n.sigma, 4)} mag</strong></div>`
    : `<div><span>Excluded exposure · ${date(r.mjd)}</span><strong>${fmt(r.mag, 4)} mag</strong></div>`;
  const predicted = b
    ? `<div><span>Year ${t.interval + 1} · observed / predicted Δmag</span>
    <strong>${signed(t.observed_mag[b.j])} / ${signed(t.predicted_mag[b.j])}</strong></div>`
    : `<div><span>${n ? "Nightly median" : "Exposure"}</span><strong>HJD ${fmt(n?.hjd ?? r.hjd, 6)}</strong></div>`;
  const members =
    n?.exposures.length > 1
      ? `<select aria-label="Exposure in this night" data-ztf-member>${n.exposures
          .map(id => option(id, `${id} · ${fmt(v.rows.get(id).mag, 4)} mag`, id === r.expid))
          .join("")}</select>`
      : "";
  return `<div class="ztf-readout">${summary}${predicted}<div><span>Offset · ${h(r.expid)}</span>
    <strong>${fmt(r.separation_arcsec, 4)}″</strong></div>${act("locate", "Locate on sky")}</div>
    <div class="ztf-exposure-info">${members}${stamp} UTC · ${fmt(r.mag, 4)} ± ${fmt(r.magerr, 4)} mag · depth ${fmt(r.limitmag, 2)} mag · airmass ${fmt(r.airmass, 2)}
      ${r.reasons.length ? `<strong>${h(r.reasons.map(code => why[code] || code).join(" · "))}</strong>` : ""}</div>`;
}

export function foldTools(v) {
  const t = v.s.transfer,
    scan = v.s.scan;
  if (!scan && !t) return "";
  return `<div class="ztf-actions ztf-fold"><span>Display phase at</span>
    ${t ? act("fold", `Gaia · ${fmt(t.period_days, 3)} d`, "gaia", active(v.fold === "gaia")) : ""}
    ${(scan?.peaks || []).map((p, i) => act("fold", `ZTF · ${fmt(p.period_days, 3)} d${p.boundary ? " · edge" : ""}`, i, active(v.fold === i))).join("")}
    </div>`;
}

export function plots(v) {
  const p = currentPeriod(v);
  return `<div class="ztf-pair">${nightPlot(v.s, v.night, null, v.errors)}${p ? nightPlot(v.s, v.night, p, v.errors) : ""}</div>
    ${foldTools(v)}
    ${v.fold !== null && v.fold !== "gaia" && v.s.transfer ? para(`Only the phase display changed. The test stays at the Gaia period of ${fmt(v.s.transfer.period_days, 4)} d.`) : ""}`;
}

function blockList(v) {
  const top = Math.max(...v.blocks.map(b => Math.abs(b.gain_mag2)), 1e-15);
  return `<div class="ztf-years"><h3>Error change by year</h3><small>Left · worse &nbsp; / &nbsp; Right · better</small>
    ${v.blocks
      .map((b, k) => {
        const amount = (41 * Math.abs(b.gain_mag2)) / top,
          better = b.gain_mag2 > 0;
        const change = b.baseline_mse > 1e-14 ? pct(b.gain_mag2 / b.baseline_mse) : "—";
        const caption = `Year ${b.interval + 1}, from ${date(v.s.nights[b.indices[0]].mjd)}, ${b.indices.length} nights, error reduction ${change}`;
        return act(
          "year",
          `<span>${b.interval + 1} · ${date(v.s.nights[b.indices[0]].mjd).slice(0, 7)}</span>
        <svg viewBox="0 0 90 15" aria-hidden="true"><path d="M45 1V14"/><rect x="${better ? 45 : 45 - amount}" y="4" height="7" width="${amount}" class="${better ? "gain" : "loss"}"/></svg>
        <strong>${change}</strong>`,
          k,
          active(v.year === k) + ` title="${h(caption)}" aria-label="${h(caption)}"`,
          "ztf-year"
        );
      })
      .join(
        ""
      )}${para("Bar length shows absolute error reduction in mag². Labels give the change relative to that year’s trend.")}</div>`;
}

export function yearPlot(v) {
  const block = v.blocks[v.year];
  if (!block) return "";
  const nights = block.indices.map(i => v.s.nights[i]);
  const change =
    block.gain_mag2 === 0
      ? "Error unchanged"
      : `Error ${block.gain_mag2 > 0 ? "fell" : "rose"} by ${Math.abs(block.gain_mag2).toPrecision(3)} mag²`;
  return (
    predictionPlot(v.s, block, v.night) +
    para(
      `${nightDate(nights[0])} – ${nightDate(nights.at(-1))} · ${nights.length} nights · local trend removed. ${change}.`
    )
  );
}

function analysis(v) {
  const scan = v.s.scan;
  if (!v.s.n_nights) return "";
  const years = v.blocks.length
    ? `<section class="ztf-check">${blockList(v)}<div data-ztf-year-plot>${yearPlot(v)}</div></section>`
    : "";
  const alternatives = scan
    ? `<div class="ztf-pair"><div data-ztf-scan>${scanPlot(v.s, currentPeriod(v))}</div>
    <div><h3>Exploratory ZTF periods</h3>${table(
      ["Fold · days", "Power", "Window"],
      scan.peaks.map((p, i) => [
        act("fold", fmt(p.period_days, 5) + (p.boundary ? " · edge" : ""), i, "", "text-button"),
        fmt(p.power, 5),
        fmt(p.window, 5),
      ])
    )}
    ${para("Sampling peaks can mimic a period. These fits have no significance test. The dashed vertical line marks the Gaia period when in range.")}</div></div>`
    : para(
        "An exploratory scan needs 36 retained nights across 120 days with measurable variation. Inspect the nights directly."
      );
  return years + alternatives;
}

export function filtered(v) {
  const t = v.s.transfer;
  if (v.filter === "gap" && t?.phase_coverage) return t.phase_coverage.exposures.map(id => v.rows.get(id));
  if (v.filter.startsWith("phase-") && t?.phase_coverage) {
    const i = Number(v.filter.slice(6));
    return v.s.rows.filter(r => {
      const f = (r.hjd - t.phase_origin_hjd) / t.period_days;
      return Math.floor((f - Math.floor(f)) * 16) % 16 === i;
    });
  }
  return v.s.rows.filter(
    r =>
      v.filter === "all" ||
      (v.filter === "retained"
        ? !r.reasons.length
        : v.filter === "excluded"
          ? r.reasons.length
          : r.reasons.includes(v.filter))
  );
}

export function exposureTable(v) {
  const selected = filtered(v);
  const pages = Math.ceil(selected.length / perPage);
  const start = v.page * perPage;
  const whyOptions = [
    ["all", "All exposures"],
    ["retained", "Retained"],
    ["excluded", "All excluded"],
    ...(v.s.transfer?.phase_coverage ? [["gap", "Largest gap at Gaia period"]] : []),
    ...(v.filter.startsWith("phase-") ? [[v.filter, `Gaia phase bin ${Number(v.filter.slice(6)) + 1} / 16`]] : []),
    ...Object.keys(v.s.reasons).map(k => [k, why[k] || k]),
  ];
  return `<div class="ztf-actions"><label>Show <select aria-label="Filter ZTF exposures" data-ztf-filter>${whyOptions.map(([k, l]) => option(k, l, v.filter === k)).join("")}</select></label>
    ${step("page", "Earlier", -1, !v.page)}<span>${selected.length ? start + 1 : 0}–${Math.min(start + perPage, selected.length)} of ${selected.length}</span>
    ${step("page", "Later", 1, v.page + 1 >= pages)}${act("reveal", "Find selection")}</div>
    ${table(
      [
        "Exposure",
        "UTC",
        "Mag",
        "Error",
        "Offset ″",
        "Flags",
        "Decision",
        "MJD",
        "HJD",
        "RA °",
        "Dec °",
        "Expected RA °",
        "Expected Dec °",
        "Limit",
        "Airmass",
        "χ",
        "Sharp",
        "ZP",
        "ZP RMS",
        "Colour",
        "Colour err",
        "Time s",
        "Program",
        "File day",
      ],
      selected
        .slice(start, start + perPage)
        .map(r => [
          act("exposure", h(r.expid), r.expid, active(v.expid === r.expid), "text-button"),
          date(r.mjd),
          precise(r.mag),
          precise(r.magerr),
          fmt(r.separation_arcsec, 4),
          r.catflags,
          r.reasons.length ? h(r.reasons.map(k => why[k] || k).join(" · ")) : "Retained",
          fmt(r.mjd, 7),
          fmt(r.hjd, 7),
          ...[r.ra, r.dec, r.expected_ra, r.expected_dec].map(n => fmt(n, 8)),
          ...[r.limitmag, r.airmass, r.chi, r.sharp, r.magzp, r.magzprms, r.clrcoeff, r.clrcounc, r.exptime].map(n =>
            fmt(n, 6)
          ),
          h(r.programid),
          h(r.filefracday),
        ])
    )}`;
}

export function chosenDetail(v) {
  const r = v.rows.get(v.expid);
  return !r
    ? ""
    : facts([
        ["Exposure", r.expid],
        ["Measured ICRS", `${fmt(r.ra, 8)}°, ${fmt(r.dec, 8)}°`],
        ["Expected ICRS", `${fmt(r.expected_ra, 8)}°, ${fmt(r.expected_dec, 8)}°`],
        ["MJD / HJD", `${fmt(r.mjd, 8)} / ${fmt(r.hjd, 8)}`],
        ["Flags", `${r.catflags} · 0x${r.catflags.toString(16)}`],
        ["Competing IDs", r.competitors?.join(", ")],
      ]);
}

function quality(v) {
  const s = v.s;
  return `<section class="ztf-check">${offsetPlot(s, v.expid)}<div><h3>${h(association[s.status] || s.status)}</h3>
    ${para(`${s.n_close} / ${s.n_rows} exposures within 1″. Hollow marks are excluded. Each filter and object ID stays separate.`)}
    <div data-ztf-position>${chosenDetail(v)}</div>${
      s.n_excluded
        ? `<div class="ztf-actions">${Object.entries(s.reasons)
            .map(([k, n]) => act("reason", `${h(why[k] || k)} · ${n}`, k, "", "text-button"))
            .join("")}</div>`
        : para("No exclusions in this series.")
    }
    </div></section><details class="record-detail" data-ztf-table><summary>Exposures · ${s.n_rows} rows · ${s.n_excluded} excluded · field ${h(s.field)}, CCD ${s.ccdid}, quadrant ${s.qid}</summary>
    <div data-ztf-rows>${exposureTable(v)}</div></details>`;
}

function provenance(d) {
  const a = d.archive;
  if (!a) return "";
  const count = a.objects
    ? table(
        ["Object ID", "Filter", "RA °", "Dec °", "Field", "CCD", "Quadrant", "DR24 count"],
        Object.values(a.objects).map(o => [
          h(o.oid),
          h(o.filtercode),
          fmt(o.ra, 8),
          fmt(o.dec, 8),
          h(o.field),
          o.ccdid,
          o.qid,
          o.nobsrel,
        ])
      )
    : "";
  return details(
    "Archive counts, methods and checksums",
    count +
      facts([
        ["Source", d.subject.source_id],
        ["Version", d.reference.investigation_id],
        ["Method", d.method_version],
        ["Time", d.time_system],
        ["Photometry", d.magnitude_system],
        ["Match radius", `${d.match_radius_arcsec}″`],
        ["Object inventory", a.inventory?.query],
        ["Inventory SHA-256", a.inventory?.sha256],
        ["Query", a.query],
        ["Retrieved", a.fetched_at],
        ["SHA-256", a.sha256],
        ["Gaia record hash", d.gaia?.record_sha256],
        ["Result hash", d.record_sha256],
      ]) +
      para(d.scope) +
      para(
        "Zwicky Transient Facility · Palomar Observatory · NASA/IPAC IRSA · DR24. See CREDITS.md for publication acknowledgements."
      )
  );
}

function notices(s) {
  const d = s.data;
  if (s.error) return para(s.error) + act("reload", "Retry local read");
  if (!d) return para("Reading local records…");
  if (d.status === "COLLECTING") {
    const text =
      d.active === "nightly fits"
        ? "Grouping exposures and checking yearly predictions…"
        : d.active === "light curves"
          ? `Reading ${d.n_expected} released measurements in ${d.n_objects} objects…`
          : "Checking the DR24 object list and release counts…";
    return `<section class="ztf-notice" role="status"><strong>${text}</strong><progress aria-label="Reading ZTF"></progress>${para(d.long_wait ? "One extended read, up to 7 minutes. You can keep working on the sky." : "You can keep working on the sky. Completed data will be available here.")}</section>`;
  }
  const n = d.archive?.n_expected,
    ready = d.status === "NOT_REQUESTED";
  const headline = ready
    ? "Ground-based light curves"
    : d.status === "BUSY"
      ? "Archive queue busy"
      : d.status === "OFFLINE_NOT_CACHED"
        ? "No local copy"
        : n
          ? `${n} measurements listed · download incomplete`
          : "Archive check incomplete";
  const why = ready
    ? `Search within ${d.cone.radius_arcsec}″ using the public DR24 object catalogue. ${
        d.proposal
          ? `Keep the original Gaia ${d.proposal.band} period of ${fmt(d.proposal.period_days, 4)} d fixed and check it against separate observing years.`
          : "Inspect one object and filter at a time, including rejected exposures."
      }`
    : d.reason;
  return `<section class="ztf-notice" role="status"><h2>${h(headline)}</h2>${para(why)}
    ${para(s.offline ? "Offline mode uses the existing archive cache." : "Only missing data will be requested. The field position and public ZTF IDs go to NASA/IPAC IRSA.")}
    ${d.status === "BUSY" ? act("reload", "Check local status") : act("collect", s.offline ? "Check local cache" : ready ? "Collect ZTF measurements" : "Retry missing data", "", "", "primary")}
    ${!s.offline && d.archive?.stage === "light curves" && ["ARCHIVE_TIMEOUT", "ARCHIVE_UNREACHABLE", "RETRIEVAL_FAILED"].includes(d.archive.error_code) ? act("extend", "Allow one 7-minute read") : ""}
    ${act("surveys", "Open survey history", "", "", "text-button")}</section>`;
}

export function groundView(s) {
  const d = s.data,
    v = s.view,
    source = d?.gaia?.source;
  const heading = source ? `Gaia DR3 ${source.source_id}` : s.name;
  const context = source
    ? `${source.identity === "SAVED_REFERENCE" ? "Saved Gaia reference" : "Separate Gaia comparison"} · ${fmt(source.separation_arcsec, 2)}″ from ${s.name}`
    : "";
  const coordinates = d?.subject
    ? `${fmt(d.subject.ra_deg, 7)}°, ${fmt(d.subject.dec_deg, 7)}° · ${d.subject.mode === "PROPAGATED" ? "motion applied" : "fixed direction"}`
    : "";
  const tools = `<header class="ztf-head"><div><small>ZTF DR24 · PALOMAR</small><h2>${h(heading)}</h2>
    ${context ? `<p>${h(context)}</p>` : ""}<p>${h(coordinates)}</p></div>
    <div class="ztf-actions">${source ? act("field", "Original field") : ""}${d?.record_sha256 ? act("export", "Record ↓") : ""}${act("close", "Close")}</div></header>`;
  if (s.disabled) return tools + para(s.disabled);
  if (s.error || d?.status !== "COMPLETED") return tools + notices(s) + (d ? provenance(d) : "");
  if (!v)
    return (
      tools +
      `<section class="ztf-notice"><h2>No released measurements within ${d.cone.radius_arcsec}″</h2>
    ${para(d.next_check)}${act("surveys", "Inspect other surveys")}${act("locate", "Locate on sky")}</section>` +
      provenance(d)
    );
  const go = v.s.n_nights ? `<section data-ztf-plots>${plots(v)}</section>${nightTools(v)}` : "";
  return (
    tools +
    seriesStrip(d, v) +
    periodSummary(d, v) +
    coverage(v) +
    go +
    `<section class="ztf-reading" data-ztf-reading>${reading(v)}</section>` +
    analysis(v) +
    quality(v) +
    provenance(d)
  );
}
