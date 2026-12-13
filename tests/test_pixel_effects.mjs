import { test } from "node:test";
import assert from "node:assert/strict";
import { pixelEffects, pixelEffectText } from "../heimdall/web/pixel-effects.js";
import { repeatFindings, tracePlan } from "../heimdall/web/trace-plan.js";
import { scenePatch } from "../heimdall/web/exposure-layer.js";
import { pixelSummary, repeatModel, repeatChooser, repeatDetail } from "../heimdall/web/repeat-view.js";

const stamp={left:22, bottom:17, size:2, data_mjy_sr:[1,4,null,2], fitted_mjy_sr:[1,3,null,3],
  pixel_flags:[0,0,32,0], residual_sigma:[0,1,null,-1]};
const omitted={method:"joint_pixel_omissions/1",n:3,flux_ujy:[4,5,null,3.5],sigma_ujy:[1,2,null,1.1],max_loss_index:1};
const measurement={obs_id:"second",product_checksum:"b".repeat(64),mjd:61000,detector:1,
  wavelength_um:.81,expected:{ra_deg:12,dec_deg:35},local_scene:{stamp,snr:4,formal_sigma_ujy:1,flux_ujy:4,
    most_influential_pixel:{index:1,max_change_sigma:1,flux_without_ujy:5,sigma_without_ujy:2},pixel_omissions:omitted}};
const ref={snr:5.4,flux_ujy:5.4,sigma_ujy:1,chi2:.2,dof:1,inflation:1};
const inspect={...ref,obs_id:"second",index:3,shift_sigma:.5,information_loss:.174,snr:2.9};
const row={obs_id:"second",n_tests:3,coverage:"ALL_PIXELS",snr_by_pixel:[5.65,5.3,null,2.9],weakest:inspect};
const testResult={coverage:"COMPLETE",reference:ref,inspect,n_tests:3,n_at_or_above:2,n_below:1,
  weakest:inspect,strongest:{snr:5.65},exposures:[row]};
const band={n_epochs:2,band_id:"match",rows:[{...measurement,obs_id:"first"},measurement],detector:1,
  minimum_um:.81,maximum_um:.81,status:"CHECK_PIXELS",estimate:{...ref,pixel_stress:testResult}};
const doc={investigation_id:"v",measurements:band.rows,analyses:{variability:{signed_repeats:{bands:[band]}}}};

test("signed pixel effects keep a single image distinct from a repeated band",()=>{
  const local=pixelEffects({},measurement);
  assert.equal(local.combined,false);
  assert.equal(local.values[1],2.5);
  assert.equal(local.loss[1],.75);
  assert.equal(local.change[2],null);
  assert.deepEqual(local.crosses,[1]);
  const p=pixelEffects(doc,measurement);
  assert.equal(p.combined,true);
  assert.equal(p.original,5.4);
  assert.equal(p.weakest,3);
  assert.equal(p.strongest,0);
  assert.equal(p.highlight,3);
  assert.deepEqual(p.crosses,[3]);
  assert.match(pixelEffectText(p,3),/Band S\/N.*2\.9/);
  assert.equal(pixelEffectText(p,2),"");
});

test("no projection of a corrupt omission grid, changed stamp or excluded pixel",()=>{
  for (const corrupt of [{n:4},{sigma_ujy:[1,0,null,1.1]},{flux_ujy:[4,5,0,3.5]},{method:"unknown"}]) {
    const m=structuredClone(measurement);
    Object.assign(m.local_scene.pixel_omissions,corrupt);
    assert.equal(pixelEffects(doc,m),null);
  }
  const wrong=structuredClone(doc);
  wrong.analyses.variability.signed_repeats.bands[0].estimate.pixel_stress.exposures[0].snr_by_pixel[2]=1;
  assert.equal(pixelEffects(wrong,measurement).combined,false);
  const layer={obs_id:"second",sha256:measurement.product_checksum,left:22,bottom:17,width:2,height:2,mask:[0,1,2,0]};
  const patch=scenePatch(layer,measurement,"omission",doc);
  assert.equal(patch.values[1],null);
  assert.equal(patch.values[2],null);
  assert.equal(patch.values[3],2.9-5.4);
  assert.equal(scenePatch({...layer,sha256:"x"},measurement,"omission",doc),null);
});

test("direct tracing uses the selected visit and conditional pixel, independent of the largest residual",()=>{
  const flag=repeatFindings(doc)[0];
  assert.equal(flag.id,"second");
  const plan=tracePlan(doc,{flag});
  const step=plan.find(s=>s.overlay==="omission");
  assert.equal(step.pixel.x,23);
  assert.equal(step.pixel.y,18);
  assert.equal(plan.find(s=>s.overlay==="residual").pixel.y,17);
  assert.match(step.detail,/1 of 3/);
  assert.match(pixelSummary(band),/Combined S\/N was below 3 in 1 of 3 tests/);
  const state={doc,series:"match"};
  const filtered=repeatModel(state,x=>x.obs_id!=="second");
  assert.doesNotMatch(repeatChooser(state,filtered),/Trace pixel/);
  assert.doesNotMatch(repeatDetail(state,filtered),/pixel-distribution/);
});
