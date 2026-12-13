import test from "node:test";
import assert from "node:assert/strict";
import { magnitudePlot, opticalSummary, opticalView, phaseAt, powerPlot } from "../heimdall/web/optical-view.js";

const source = { source_id: "821718389289123432", identity: "SEPARATE_SOURCE", g_mean_mag: 11.3, separation_arcsec: 0 };
const field = { status: "COMPLETED", sources: [source] };
const visits = [1650, 1675, 1775].map((time, i) => ({ time, median_mag: 13, transit_ids: [String(i)] }));

test("Gaia field direction, time-series identity and photometric status remain distinct", () => {
  const f = { field, radius: 3, selected: source.source_id, series: { status: "NOT_REQUESTED" } };
  const view = opticalView(f);
  assert.match(view, /Separate source/);
  assert.match(view, /821718389289123432/);
  assert.match(view, /Collect Gaia transits/);
  assert.doesNotMatch(view, /Candidate cycle|Saved Gaia reference/);
  assert.match(opticalView({field: {...field,sources:[]}, radius:3}), /Try 12′/);
  assert.doesNotMatch(opticalView({ field: {status:"FAILED",reason:"No response"} }), /no Gaia DR3 time series/);
  assert.match(opticalView({field:{status:"NOT_REQUESTED"},offline:true}), /Offline/);
  assert.doesNotMatch(opticalView({error:"<b>bad</b>"}), /<b>bad/);
});

test("only an exact reference can put its optical candidate in the target summary", () => {
  const screen = { status:"REVIEW",best:{period_days: 211.61} };
  const series = {status:"COMPLETED",source,transits:[{},{}],analysis:{bands:{RP:{screen}}}};
  assert.match(opticalSummary({series}), /Separate source/);
  series.source = {...source, identity:"SAVED_REFERENCE"};
  assert.match(opticalSummary({series}), /RP candidate 211.6 d/);
  screen.status = "MODEL_SENSITIVE";
  assert.doesNotMatch(opticalSummary({series}), /candidate/);
});

test("folding uses actual barycentric times and wraps gaps without interpolation", () => {
  assert.equal(phaseAt(1625, 100, 1650), .75);
  assert.equal(phaseAt(1675, 100, 1650), phaseAt(1775, 100, 1650));
  const chart = magnitudePlot(visits,"G",100,1,{ gap_from_phase:.85,largest_phase_gap:.3 });
  assert.equal((chart.match(/class="phase-gap"/g) || []).length,2);
  assert.equal((chart.match(/class="gaia-visit"/g) || []).length,3);
  assert.doesNotMatch(chart, /NaN|Infinity|UTC|<polyline/);
  assert.doesNotMatch(magnitudePlot([visits[0]],"BP",null,0), /NaN|undefined|Infinity/);
  assert.equal(magnitudePlot([],"RP",null,0), "");
  const spectrum = powerPlot({ spectrum:{frequency_per_day:[.01,.02],power:[.04,.4],window_power:[.1,.7]} },80);
  assert.match(spectrum, /sampling window/);
  assert.match(spectrum, /selected-frequency/);
  assert.doesNotMatch(spectrum, /NaN|Infinity/);
});
