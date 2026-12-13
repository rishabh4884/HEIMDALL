import test from "node:test";
import assert from "node:assert/strict";
import { samplingView } from "../heimdall/web/views.js";

test("allocation distinguishes listed, selected, measured, unavailable and product-only exposures", () => {
  const html = samplingView({
    selection: {n_available: 7, n_selected: 3, n_duplicate_ids: 2, n_missing_time: 1,
      priority_order: ["a", "<b>", "c"], groups: [{epoch: 0, detector: 3, n_available: 4, obs_ids: ["a", "<b>", "c"]}]},
    coverage: {epochs: [{index: 0, mjd_start: 61987.325}], n_measured: 1},
    products: [{obs_id: "a"}, {obs_id: "c"}], measurements: [{obs_id: "a", status: "MEASURED"}]
  });
  assert.match(html, /7 listed · 3 selected · 1 measured/);
  assert.match(html, /61987.33/);
  assert.match(html, /D3 · 3\/4/);
  assert.match(html, /2 duplicate entries and 1 entry without dates/);
  assert.match(html, /&lt;b&gt; · Unavailable/);
  assert.equal((html.match(/data-action="observation"/g) || []).length, 2);
  assert.match(html, /data-id="a".*Measured/);
  assert.match(html, /data-id="c".*Product only/);
  assert.doesNotMatch(html, /<b>|NaN|undefined/);
});

test("pre-allocation results have no invented selection or order", () => {
  assert.equal(samplingView({}), "");
  assert.doesNotMatch(samplingView({selection:{n_available: 20,n_selected: 8}}), /Selection order|measured|undefined/);
});

test("coverage differentiates predicted misses, edge fallbacks and actual measurement counts",()=>{
  const page=samplingView({selection:{n_available:4,n_selected:2,priority_order:["centre","edge"],
    footprint_check:{n_interior:1,n_edge:1,n_outside:1,n_unknown:1,n_selected_edge:1,exceptions:[
      {obs_id:"edge",margin_arcsec:15,guard_arcsec:40,status:"EDGE"},
      {obs_id:"<outside>",margin_arcsec:-174,guard_arcsec:40,status:"OUTSIDE"}
    ]}},coverage:{n_measured:1}});
  assert.match(page,/1 measured · 1 likely outside/);
  assert.match(page,/1 edge image selected/);
  assert.match(page,/&lt;outside&gt;/);
  assert.match(page,/-174/);
  assert.doesNotMatch(page,/NaN|undefined|<outside>/);
});
