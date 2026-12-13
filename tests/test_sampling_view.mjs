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
