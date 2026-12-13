import test from "node:test";
import assert from "node:assert/strict";
import { chartModel } from "../heimdall/web/charts.js";
import { pointReading } from "../heimdall/web/chart-probe.js";
import { seriesDetail, seriesEvidence, seriesSelector } from "../heimdall/web/variability-view.js";
import { parse, serialize } from "../heimdall/web/state.js";

const p = (id,mjd,usable=true) => ({ obs_id: id, mjd, detector: 3, flux_ujy: 24, flux_sigma_ujy: 2, wavelength_um: 1.8, usable });
const samples = [p("a", 60000),p("b",60011),p("c",60019),p("d",60070,false)];
const band = { series_id: "TGT:D3:001", n_epochs: 3, detector: 3, wavelength_um: 1.8, n_points: 3,
  points: samples.slice(0,3).map(q => ({...q, flux_sigma_ujy:3})), test: {status: "COMPLETED", reduced_chi2: 8, sigma_equivalent: 7,
    control_comparison: {status: "TOO_FEW_STARS", reason: "2 of at least 19 stars.", matched_stars: 2, tests: 1, minimum_stars: 19,
      adjusted_rank: 1/3, exceedances: 0, controls: [{gaia_source_id: "<test>",reduced_chi2:0},{gaia_source_id: "2",reduced_chi2:1}]}} };
const v = {series: [band, {...band,series_id:"TGT:D4:002",detector:4,points:[],test:{}}], n_upper_limits:1,
  verdict_series_id:band.series_id, light_curve:samples, upper_limits:[{obs_id:"d",mjd:60070,upper_limit_3sigma_ujy:33}]};
const doc = {measurements: samples.map(m=>({...m,forced:{bandwidth_um:.06}})), analyses: {variability:v}};

test("keep the 3σ limit, censored reading and the scaled errors separate", () => {
  const model = chartModel({doc}, () => true, "flux");
  assert.deepEqual(model.points.map(p=>p.cls),["observed","observed","observed","limit"]);
  assert.equal(model.points[0].sigma,3);
  assert.equal(model.points[3].y,33);
  assert.equal(model.excluded[0].y,24);
  const focused = chartModel({doc,series:band.series_id},q=>q.obs_id!=="a","flux");
  assert.deepEqual(focused.points.map(p=>p.id),["b","c"]);
  assert.deepEqual(focused.excluded,[]);
  assert.equal(focused.omitted.filtered,1);
  assert.equal(v.light_curve[0].flux_sigma_ujy,2);
});

test("cadence chart plots wavelength coverage and never substitutes the flux or an uncertainty", () => {
  const model = chartModel({doc}, () => true, "cadence");
  assert.equal(model.points[0].y,1.8);
  assert.equal(model.points[0].yerr,.03);
  assert.equal(model.points[0].sigma,undefined);
  assert.match(pointReading(model,model.points[0]).join(" "),/1.8 µm · width 0.06 µm.*UTC/);
  assert.match(pointReading(model,model.excluded[0])[0],/Excluded/);
  assert.equal(model.excluded[0].id,"d");
  assert.equal(model.line,undefined);
  assert.equal(parse(serialize({chart:"cadence"})).chart,"cadence");
  assert.equal(parse(serialize({chart:"flux",series:band.series_id})).series,band.series_id);
  assert.equal(parse("?chart=flux&series=<script>").series,undefined);
});

test("matched-star chart exposes ranks, exact comparisons and sample limits", () => {
  const html = seriesEvidence(doc);
  assert.match(html,/1 of 2 bands/);
  assert.match(html,/2 of at least 19/);
  assert.match(html,/0\.33333/);
  assert.match(html,/&lt;test&gt;/);
  assert.match(html,/scatter-rank/);
  assert.doesNotMatch(html,/<test>|NaN|undefined|false.alarm/i);
  assert.match(seriesSelector(v,band.series_id),/TGT:D3:001" selected/);
  assert.match(seriesDetail(v,"TGT:D4:002"),/too few/);
  assert.equal(seriesEvidence({}),"");
  assert.doesNotMatch(seriesEvidence({analyses:{variability:{series:[{...band,test:{status:"COMPLETED"}}]}}}),/Target χ|matched stars/i);
});
