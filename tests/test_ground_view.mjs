import test from "node:test";
import assert from "node:assert/strict";
import {
  beginSeries,
  chooseNight,
  chooseRow,
  currentPeriod,
  filtered,
  groundView,
  nearest,
  plots,
  reading,
  yearPlot,
} from "../heimdall/web/ground-view.js";
import { tangentOffset, scanPlot } from "../heimdall/web/ground-plots.js";
import { drawGround } from "../heimdall/web/ground-tool.js";
import { surveyView } from "../heimdall/web/survey-view.js";

const id = "4550445492801848704";
const base = { name: "Unlabelled 1", query: { ra: 10, dec: 4 } };
const position = { ra_deg: 10, dec_deg: 4, mode: "FIXED_POSITION" };
const summary = {
  subject: position,
  reference: position,
  cone: { radius_arcsec: 3 },
  status: "COMPLETED",
  n_series: 1,
  gaia: { source: { source_id: id, identity: "SEPARATE_SOURCE", separation_arcsec: 6.25 } },
  proposal: { reason: "Check alias", period_days: 111.2, band: "G" },
};
function example() {
  const rows = Array.from({ length: 4 }, (_, i) => ({
    expid: "900719925474099" + i,
    mag: 15 + i / 5,
    magerr: 0.02,
    mjd: 59000 + i * 100,
    hjd: 2459000.5 + i * 100,
    catflags: i === 1 ? 32768 : 0,
    reasons: i === 1 ? ["BAD_EPOCH"] : [],
    ra: 10,
    dec: 4,
    expected_ra: 10,
    expected_dec: 4,
    separation_arcsec: 0,
  }));
  const nights = rows
    .filter(r => !r.reasons.length)
    .map(r => ({ ...r, exposures: [r.expid], n: 1, representative: r.expid, sigma: 0.03 }));
  const scan = {
    frequency_per_day: [0.007, 0.02, 0.05],
    power: [0, 0.033, 0.005],
    window: [0, 0.012, 0.007],
    peaks: [{ period_days: 50, power: 0.033, window: 0.012 }],
  };
  const transfer = {
    period_days: 111.2,
    status: "INCONCLUSIVE",
    gaia_band: "G",
    reason: "Missing phases",
    exceedances: 9999,
    draws: 9999,
    seed: 123,
    family: 1,
    cautions: ["Missing phases"],
    relative_gain: -0.02,
    n_blocks: 1,
    n_used: 2,
    improved_blocks: 0,
    adjusted_tail: 1,
    blocks: [
      {
        interval: 1,
        indices: [1, 2],
        gain_mag2: -0.000000311,
        baseline_mse: 0.002,
        observed_mag: [0.02, 0.01],
        predicted_mag: [0.14, 0.07],
      },
    ],
  };
  const s = {
    nights,
    rows,
    oid: "30045",
    filtercode: "zr",
    field: "99",
    ccdid: 1,
    qid: 2,
    transfer,
    scan,
    n_rows: 4,
    n_nights: 3,
    n_close: 4,
    n_accepted: 3,
    n_excluded: 1,
    reasons: { BAD_EPOCH: 1 },
    status: "POSITION_ONLY",
  };
  const data = { ...summary, series: [s], default_oid: s.oid };
  return { ...base, data, view: beginSeries(data) };
}

test("A position lookup, a failed reply and an actual empty result have different actions", () => {
  assert.match(surveyView(base), /ZTF DR24/);
  assert.doesNotMatch(surveyView({ disabled: "Synthetic", disabledCentre: true }), /ZTF/);
  const failed = groundView({
    ...base,
    data: { ...summary, status: "FAILED", archive: { n_expected: 512 }, reason: "timeout <err>" },
  });
  assert.match(failed, /512 measurements listed/);
  assert.match(failed, /Retry missing data/);
  assert.doesNotMatch(failed, /No released|<err>/);
  const ready = groundView({ ...base, data: { ...summary, status: "NOT_REQUESTED" } });
  assert.match(ready, /Collect ZTF measurements/);
  const empty = groundView({ ...base, data: { ...summary, series: [], next_check: "Try infrared" } });
  assert.match(empty, /No released measurements within 3″/);
  assert.match(empty, /Try infrared/);
});

test("An exploratory display fold cannot change or relabel the original Gaia result", () => {
  const state = example(),
    v = state.view;
  assert.equal(currentPeriod(v), 111.2);
  v.fold = 0;
  assert.equal(currentPeriod(v), 50);
  const html = groundView(state);
  assert.match(html, /Separate Gaia comparison/);
  assert.match(html, new RegExp(id));
  assert.match(html, /Phase · 50 d/);
  assert.match(html, /Gaia G · 111.2 d/);
  assert.match(html, /No predictive gain/);
  assert.match(html, /2% more error/);
  assert.match(html, /Error rose by 3.11e-7 mag²/);
  assert.doesNotMatch(html, /NaN|Infinity|undefined|-0 mag²/);
  assert.match(scanPlot(v.s, 50), /0\.1<\/text>/);
  assert.ok(yearPlot(v).includes("Predicted"));
});

test("Night, exposure, phase and omitted-year selections keep the same raw IDs", () => {
  const { view: v } = example();
  assert.equal(v.night, 1);
  assert.equal(v.expid, "9007199254740992");
  assert.match(reading(v), /observed \/ predicted/);
  assert.equal(nearest(v, 59100), 0);
  assert.equal(nearest(v, 59101), 1);
  assert.equal(nearest(v, NaN), null);
  assert.ok(chooseNight(v, 2));
  assert.equal(v.expid, "9007199254740993");
  assert.equal(plots(v).match(/class="ztf-halo"/g).length, 2);
  assert.ok(!chooseRow(v, "unknown"));
  assert.ok(chooseRow(v, "9007199254740991"));
  assert.equal(v.night, null);
  assert.match(reading(v), /Excluded exposure/);
  assert.doesNotMatch(reading(v), /observed \/ predicted/);
  v.filter = "BAD_EPOCH";
  assert.deepEqual(
    filtered(v).map(r => r.expid),
    [v.expid]
  );
  v.filter = "retained";
  assert.equal(filtered(v).length, 3);
  assert.equal(chooseNight(v, -1), false);
  assert.equal(v.night, null);
});

test("A single retained night and an entirely rejected series stay inspectable", () => {
  const state = example(),
    d = state.data,
    s = d.series[0];
  s.transfer = null;
  s.scan = null;
  s.nights = s.nights.slice(0, 1);
  s.n_nights = 1;
  state.view = beginSeries(d);
  assert.doesNotMatch(groundView(state), /NaN|Infinity|data-ztf="fold"/);
  s.nights = [];
  s.n_nights = 0;
  s.rows = [s.rows[1]];
  state.view = beginSeries(d);
  const html = groundView(state);
  assert.match(html, /Excluded exposure/);
  assert.match(html, /Locate on sky/);
  assert.doesNotMatch(html, /data-ztf-slider/);
});

test("Map coordinates are measured, the expected marker and the rejected state stay distinct", () => {
  const { view: v } = example();
  const [e, n] = tangentOffset({ ra: 0.0001, expected_ra: 359.9999, dec: 60, expected_dec: 60 });
  assert.ok(Math.abs(e - 0.36) < 1e-6 && Math.abs(n) < 1e-5);
  const ctx = new Proxy({ measureText: () => ({ width: 100 }) }, { get: (o, k) => o[k] || (() => {}) });
  const map = { ctx, points: [], xy: (a, d) => [a * 5, d * 5] };
  chooseRow(v, v.s.rows[1].expid);
  drawGround(map, { left: 0, right: 500, top: 0, bottom: 500 }, v);
  assert.equal(map.points[0].item.id, "ztf:9007199254740991");
  assert.match(map.points[0].item.label, /excluded/);
  assert.equal(map.points[0].item.ra, 10);
});

test("The coverage view separates excluded exposures from absent observations and only shades the Gaia fold", () => {
  const st = example(),
    v = st.view;
  v.s.transfer.phase_origin_hjd = 2459000.5;
  v.s.transfer.largest_phase_gap = 0.55;
  v.s.transfer.phase_coverage = {
    width: 0.55,
    gap_days: 61.16,
    from_phase: 0.91,
    to_phase: 0.46,
    wraps: true,
    next_check: "Look at the bright limit.",
    n_excluded: 1,
    exposures: [v.s.rows[1].expid],
    bins: [{ from_phase: 0, to_phase: 0.0625, exposures: 1, excluded: 1, used: 0, nights: 0 }],
  };
  const content = groundView(st);
  assert.match(content, /55% of the cycle/);
  assert.match(content, /1 of 1 exposures excluded/);
  assert.equal(plots(v).match(/class="ztf-missing"/g).length, 2);
  v.fold = 0;
  assert.doesNotMatch(plots(v), /ztf-missing/);
  v.filter = "gap";
  assert.deepEqual(filtered(v), [v.s.rows[1]]);
  v.filter = "phase-0";
  assert.deepEqual(filtered(v), [v.s.rows[0]]);
});
test("Only a failed online download offers the longer IRSA wait", () => {
  const d = {
    ...summary,
    status: "FAILED",
    archive: { stage: "light curves", n_expected: 150, error_code: "ARCHIVE_TIMEOUT" },
  };
  assert.match(groundView({ ...base, data: d }), /7-minute/);
  assert.doesNotMatch(groundView({ ...base, data: d, offline: true }), /7-minute/);
  d.archive.error_code = "DATA_MALFORMED";
  assert.doesNotMatch(groundView({ ...base, data: d }), /7-minute/);
});
