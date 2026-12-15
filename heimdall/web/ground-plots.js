// A single selection follows the same measured night through all projections.
// Every date in the plots is taken from the catalogue. No gaps are filled.
import { finite, h, number } from "./records.js";
import { phaseAt } from "./optical-view.js";
import { mjdToDate } from "./timeline.js";

export const date = t => mjdToDate(t)?.toISOString().slice(0, 10) || "—";
const px = v => v.toFixed(2);
const band = filter => ({ zg: "g", zr: "r", zi: "i" })[filter] || filter;
const view = (title, caption, body, kind) => `<figure class="ztf-chart">
  <figcaption><strong>${title}</strong><span>${caption}</span></figcaption>
  <svg viewBox="0 0 480 185" role="group" aria-label="${h(title)}. Choose a night or use the night slider." data-ztf-plot="${kind}">${body}</svg></figure>`;
const tag = (x, y, s, a = "middle") => `<text text-anchor="${a}" x="${px(x)}" y="${px(y)}">${h(s)}</text>`;
const axis = (x1, y1, x2, y2, cls = "axis") => `<path class="${cls}" d="M${px(x1)} ${px(y1)}L${px(x2)} ${px(y2)}"/>`;
const tip = (n, i) => `${date(n.mjd)} · ${n.mag.toFixed(4)} ± ${n.sigma.toFixed(4)} mag · night ${i + 1}`;
const halo = (x, y) =>
  `<circle class="ztf-halo" aria-hidden="true" pointer-events="none" r="6.2" cx="${px(x)}" cy="${px(y)}"/>`;

function point(i, x, y, info, active, radius = 2.55) {
  return `<circle data-ztf-night="${i}" class="ztf-dot" role="button" tabindex="${active ? 0 : -1}"
    aria-pressed="${active}" aria-label="${h(info)}" cx="${px(x)}" cy="${px(y)}" r="${radius}"><title>${h(info)}</title></circle>`;
}

function graphFrame(low, high, start, end, labels) {
  const x = t => (end === start ? 254 : 57 + (396 * (t - start)) / (end - start));
  const y = v => 14 + (139 * (v - low)) / (high - low);
  const marks =
    [low, (low + high) / 2, high]
      .map(v => axis(55, y(v), 456, y(v)) + tag(49, y(v) + 4, number(v, 3), "end"))
      .join("") + labels.map(([t, l]) => axis(x(t), 157, x(t), 161) + tag(x(t), 177, l)).join("");
  return { x, y, marks };
}

function timeLabels(first, last) {
  const a = date(first.mjd),
    b = date(last.mjd);
  if (first === last) return [[first.hjd, a]];
  return [
    [first.hjd, a],
    [last.hjd, b],
  ].map(([t, label], i) => [t, label.slice(0, a.slice(0, 4) === b.slice(0, 4) ? 10 : 7)]);
}

export function nightPlot(s, selected, period = null, errors = true) {
  const ns = s.nights;
  if (!ns.length) return "";
  const first = ns[0],
    last = ns.at(-1),
    lo = Math.min(...ns.map(n => n.mag - (errors ? n.sigma : 0)));
  const hi = Math.max(...ns.map(n => n.mag + (errors ? n.sigma : 0))),
    pad = Math.max(0.003, 0.055 * (hi - lo));
  const frame = period
    ? [0, 1, [0, 0.25, 0.5, 0.75, 1].map(p => [p, p])]
    : [first.hjd, last.hjd, timeLabels(first, last)];
  const { x, y, marks } = graphFrame(lo - pad, hi + pad, ...frame);
  const place = n => x(period ? phaseAt(n.hjd, period, first.hjd) : n.hjd);
  const bars = errors
    ? ns.map(n => `M${px(place(n))} ${px(y(n.mag - n.sigma))}V${px(y(n.mag + n.sigma))}`).join("")
    : "";
  const dots = ns
    .map((n, i) => point(i, place(n), y(n.mag), tip(n, i), selected === i, ns.length > 350 ? 2 : 2.8))
    .join("");
  const yearly = period
    ? ""
    : Array.from({ length: Math.floor((last.hjd - first.hjd) / 365.25) }, (_, i) =>
        axis(x(first.hjd + (i + 1) * 365.25), 9, x(first.hjd + (i + 1) * 365.25), 154, "year")
      ).join("");
  const gap = period === s.transfer?.period_days ? s.transfer?.phase_coverage : null;
  const shade = (a, b) =>
    `<rect class="ztf-missing" x="${px(x(a))}" y="9" width="${px(x(b) - x(a))}" height="145"/>`;
  const gapMarkup = gap
    ? shade(gap.from_phase, Math.min(1, gap.from_phase + gap.width)) + (gap.wraps ? shade(0, gap.to_phase) : "")
    : "";
  const plot =
    gapMarkup +
    marks +
    yearly +
    (bars ? `<path class="uncertainty" d="${bars}"/>` : "") +
    dots +
    (ns[selected] ? halo(place(ns[selected]), y(ns[selected].mag)) : halo(-100, -100));
  return view(
    period ? `Phase · ${number(period, 4)} d` : `${h(band(s.filtercode))} · nightly mag`,
    period ? "HJD · first night at phase 0" : "Brighter ↑ · UTC dates",
    plot,
    period ? "phase" : "time"
  );
}

export function predictionPlot(s, block, selected) {
  if (!block) return "";
  const points = block.indices.map((i, j) => ({
    i,
    n: s.nights[i],
    a: block.observed_mag[j],
    p: block.predicted_mag[j],
  }));
  const first = points[0].n,
    last = points.at(-1).n;
  const width = 1.09 * Math.max(0.003, ...points.flatMap(v => [Math.abs(v.a), Math.abs(v.p)]));
  const { x, y, marks } = graphFrame(-width, width, first.hjd, last.hjd, timeLabels(first, last));
  const residuals = points
    .map(
      ({ n, a, p }) =>
        axis(x(n.hjd), y(a), x(n.hjd), y(p), "resid") + axis(x(n.hjd) - 2.9, y(p), x(n.hjd) + 2.9, y(p), "forecast")
    )
    .join("");
  const dots = points
    .map(({ i, n, a, p }) =>
      point(
        i,
        x(n.hjd),
        y(a),
        `${date(n.mjd)} · observed deviation ${number(a, 4)}, predicted ${number(p, 4)} mag`,
        selected === i
      )
    )
    .join("");
  const focus = points.find(p => p.i === selected);
  return view(
    `Year ${block.interval + 1} · Δmag`,
    '<b class="ztf-actual">● Measured</b> <b class="ztf-expect">━ Predicted</b>',
    marks + residuals + dots + (focus ? halo(x(focus.n.hjd), y(focus.a)) : halo(-100, -100)),
    "year"
  );
}

// Angular offset in the tangent basis at the expected direction. The x axis
// increases to the left as in a north-up astronomical image, including at RA 0.
export function tangentOffset(r) {
  const rad = Math.PI / 180,
    delta = (r.ra - r.expected_ra) * rad,
    d = r.dec * rad,
    ref = r.expected_dec * rad;
  const e = Math.cos(d) * Math.sin(delta),
    n = Math.cos(ref) * Math.sin(d) - Math.sin(ref) * Math.cos(d) * Math.cos(delta);
  const c = Math.sin(ref) * Math.sin(d) + Math.cos(ref) * Math.cos(d) * Math.cos(delta);
  const a = Math.hypot(e, n),
    factor = a > 0 ? (Math.atan2(a, c) * 3600) / (rad * a) : 0;
  return [e * factor, n * factor];
}

export function offsetPlot(s, expid) {
  if (!s.rows.length) return "";
  const xy = s.rows.map(tangentOffset);
  const focus = xy[s.rows.findIndex(r => r.expid === expid)];
  const r = Math.max(1.2, ...s.rows.map(row => row.separation_arcsec * 1.08));
  const scale = 87 / r;
  const dots = xy
    .map(([e, n], i) => {
      const m = s.rows[i],
        ok = !m.reasons.length;
      const label = `${date(m.mjd)} · ${number(m.separation_arcsec, 3)}″ · ${ok ? "retained" : "excluded"} · ${m.expid}`;
      return `<circle data-ztf-exposure="${h(m.expid)}" class="ztf-dot ${ok ? "" : "discard"}" tabindex="${m.expid === expid ? 0 : -1}"
      role="button" aria-pressed="${m.expid === expid}" aria-label="${h(label)}" cx="${px(118 - e * scale)}" cy="${px(108 - n * scale)}" r="2.15"><title>${h(label)}</title></circle>`;
    })
    .join("");
  return `<figure class="ztf-chart ztf-offset"><figcaption><strong>Position offsets</strong><span>1″ radius</span></figcaption>
    <svg viewBox="0 0 236 223" role="group" aria-label="Direction relative to expected position. Hollow points are excluded." data-ztf-plot="offset">
    ${axis(28, 108, 208, 108) + axis(118, 18, 118, 198)}<circle class="accept-radius" cx="118" cy="108" r="${px(scale)}"/>
    ${tag(118, 12, "N") + tag(14, 112, "E") + tag(118, 218, `±${number(r, 2)}″`)}${dots}${focus ? halo(118 - focus[0] * scale, 108 - focus[1] * scale) : halo(-100, -100)}</svg></figure>`;
}

export function scanPlot(s, fold) {
  const scan = s.scan;
  if (!scan) return "";
  const f = scan.frequency_per_day;
  const from = f[0],
    to = f.at(-1);
  const top = Math.min(1, Math.max(0.01, Math.ceil(11 * Math.max(...scan.window, ...scan.power)) / 10));
  const x = t => 49 + (391 * (t - from)) / (to - from),
    y = p => 151 - (135 * p) / top;
  const marks =
    [0, top / 2, top].map(t => axis(47, y(t), 445, y(t)) + tag(38, y(t) + 4, number(t, 3), "end")).join("") +
    [from, (from + to) / 2, to].map(v => tag(x(v), 177, number(v, 4))).join("");
  const line = (series, cls) =>
    `<polyline class="${cls}" points="${series.map((p, i) => `${px(x(f[i]))},${px(y(p))}`).join(" ")}"/>`;
  const rule = (period, cls) =>
    finite(period) && 1 / period >= from && 1 / period <= to ? axis(x(1 / period), 9, x(1 / period), 156, cls) : "";
  const pins = scan.peaks
    .map(
      (p, i) => `<circle data-ztf="fold" data-value="${i}" class="ztf-pin" role="button" tabindex="0"
    aria-label="Fold at ${number(p.period_days, 4)} days" cx="${px(x(1 / p.period_days))}" cy="${px(y(p.power))}" r="4"><title>${number(p.period_days, 4)} d · power ${number(p.power, 4)} · window ${number(p.window, 4)}</title></circle>`
    )
    .join("");
  return `<figure class="ztf-chart"><figcaption><strong>Period search · d⁻¹</strong><span><b class="ztf-actual">Power</b> · <b class="ztf-expect">Sampling</b></span></figcaption>
    <svg viewBox="0 0 480 185" role="group" aria-label="Select an exploratory ZTF peak to fold the nightly measurements">
      ${marks}${line(scan.window, "sampling")}${line(scan.power, "power")}${rule(fold, "fold")}${rule(s.transfer?.period_days, "gaia")}${pins}
    </svg></figure>`;
}
