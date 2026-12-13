import test from "node:test";
import assert from "node:assert/strict";
import { motionView } from "../heimdall/web/motion-view.js";
import { chartModel } from "../heimdall/web/charts.js";
import { pointReading } from "../heimdall/web/chart-probe.js";
import { parse, serialize } from "../heimdall/web/state.js";

const doc = {reference:{catalogue:"Gaia DR3",status:"RESOLVED"},analyses:{motion:{status:"COMPLETED",n_usable:8,baseline_days:250,
  fitted_velocity_arcsec_yr:{total:4.,east:0.,north:4.,sigma_east:.1,sigma_north:.07}, catalogue_velocity_arcsec_yr:{total:4.1},
  motion_detection_sigma:7.,thresholds:{detect_sigma:5.},catalogue_check:{status:"POSITION_OFFSET",reason:"A constant shift aligns the positions.",offset_arcsec:[.5,-.7]},
  visit_check:{n_retained:1,n_tested:2,speed_range_arcsec_yr:[2,4],flagged_epochs:[1],visits:[
    {epoch_index:0,obs_ids:["a","b"],mjd_start:61005.12,motion_sigma:6.,above_threshold:true},
    {epoch_index:1,obs_ids:["c"],mjd_start:61010.,motion_sigma:1.,above_threshold:false}]},
  track:[{obs_id:"a",mjd:61005.12,residual_arcsec:[.5,-.7],linear_residual_arcsec:[-.1,.2],sigma_arcsec:[.07,.06]}]}}};

test("show exact omission and prediction scope without conflating offsets with velocity", () => {
  const html = motionView(doc);
  assert.match(html,/1 of 2 refits remain above 5σ/);
  assert.match(html,/A constant shift/);
  assert.match(html,/data-id="residuals"/);
  assert.match(html,/data-id="b"/);
  assert.equal((html.match(/class="omission-bar"/g)||[]).length,2);
  assert.doesNotMatch(html,/NaN|undefined/);
  assert.equal(parse(serialize({chart:"residuals"})).chart,"residuals");
  const m = chartModel({doc},()=>true,"residuals");
  assert.deepEqual(m.points.map(p=>p.y),[.5,-.7]);
  assert.match(pointReading(m,m.points[0])[0],/0.5 ± 0.07 ″/);
  assert.deepEqual(chartModel({doc},()=>false,"residuals").points,[]);
});

test("unlabelled and archived coordinates never borrow a fixed catalogue prediction", () => {
  const input = structuredClone(doc);
  input.reference.status = "COORDINATE_ONLY";
  const m = chartModel({doc:input},()=>true,"residuals");
  assert.deepEqual(m.points.map(p=>p.y),[-.1,.2]);
  assert.doesNotMatch(motionView(input),/A constant shift|Predicted ·/);
  delete input.analyses.motion.track[0].linear_residual_arcsec;
  assert.deepEqual(chartModel({doc:input},()=>true,"residuals").points,[]);
  assert.doesNotMatch(motionView(input),/data-id="residuals"/);
});
