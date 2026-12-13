import { test } from "node:test";
import assert from "node:assert/strict";
import { sceneIndex, scenePixel, scenePanel } from "../heimdall/web/scene-view.js";

test("the image probe flips the detector row exactly once and preserves masks and negative residuals", () => {
  const stamp = { size: 2, left: 41, bottom: 17, data_mjy_sr:[0, null, .3, -2.1], fitted_mjy_sr:[1,null,.1,0],
    residual_sigma:[-1,null,.2,-3.5],pixel_flags:[0,5,0,8] };
  assert.deepEqual(scenePixel(stamp,3),{ x:42,y:18,u:1.5,v:.5,data:-2.1,fitted:0,residual:-3.5,flags:8 });
  assert.equal(scenePixel(stamp,1).data,null);
  assert.equal(scenePixel(stamp,1).v,1.5);
  assert.equal(scenePixel(stamp,8),null);
});

test("a withheld reading links to its own exposure without rendering surrogate pixels", () => {
  const m = {obs_id:"<off>",wavelength_um:2.3,detector:3};
  const r = {obs_id:m.obs_id,status:"WITHHELD",snr:-7,held:["EXTREME_NEGATIVE_FLUX"],reasons:["Extreme negative <value>"],flags:[]};
  const doc = {measurements:[m],analyses:{variability:{image_checks:{n_withheld:1,n_limits_withheld:1,rows:[r]}}}};
  assert.match(sceneIndex(doc),/data-id="&lt;off&gt;"/);
  const panel = scenePanel(doc,m);
  assert.match(panel,/Extreme negative &lt;value&gt;/);
  assert.doesNotMatch(panel,/data-stamp/);
  assert.equal(sceneIndex({}),"");
  assert.equal(scenePanel({},{}),"");
});
