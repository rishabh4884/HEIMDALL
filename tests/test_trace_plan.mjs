import { test } from "node:test";
import assert from "node:assert/strict";
import { scenePatch } from "../heimdall/web/exposure-layer.js";
import { sightline, separation, repeatFindings, tracePlan } from "../heimdall/web/trace-plan.js";

const stamp={size:2,left:5,bottom:7,data_mjy_sr:[-3,1,null,2],fitted_mjy_sr:[0,1,0,4],
  residual_sigma:[-5,0,0,-3],pixel_flags:[0,0,2,0]};
const a={obs_id:"first",product_checksum:"9".repeat(64),expected:{ra_deg:359.999,dec_deg:45},mjd:60900,detector:1,
  wavelength_um:.81,pixel_scale_arcsec:6.2,local_scene:{stamp,flux_ujy:3,formal_sigma_ujy:1,chi2_red:1,
    most_influential_pixel:{index:3,max_change_sigma:2.5,flux_without_ujy:1.2,sigma_without_ujy:1.6}}};
const b={...a,obs_id:"second",mjd:60927,expected:{ra_deg:.001,dec_deg:45}};
const band={band_id:"RPT:D1:000",minimum_um:.81,maximum_um:.8105,n_epochs:2,rows:[a,b],reasons:["Check the sky."],detector:1,status:"REVIEW"};
const doc={investigation_id:"v",measurements:[a,b],reference:{status:"COORDINATE_ONLY"},analyses:{variability:{signed_repeats:{bands:[band]}}}};

test("a coordinate-only trace distinguishes a real measurement, fit, pixel and predicted point",()=>{
  const flags=repeatFindings(doc);
  assert.equal(flags.length,1);
  assert.match(flags[0].anchor.label,/Requested sky/);
  const plan=tracePlan(doc,{flag:flags[0]});
  assert.deepEqual(plan.map(x=>x.name),["Position","Observed","Model","Residual","Repeats"]);
  assert.equal(plan[3].pixel.x,6);
  assert.equal(plan[3].pixel.y,8);
  assert.equal(plan[3].pixel.residual,-3);
  assert.match(plan[3].detail,/2.5σ/);
  assert.match(plan[3].detail,/1\.2\d* ± 1\.6\d* µJy/);
  assert.equal(plan[4].band,band.band_id);
  assert.ok(!plan.some(s=>s.name==="Gap"||s.star));
  assert.deepEqual(tracePlan(doc,{flag:flags[0],report:{investigation_id:"other"}}),[]);
  assert.deepEqual(repeatFindings({}),[]);
});

test("no fabricated layer or source when an older record lacks stamps and sky positions",()=>{
  const old={...doc,measurements:[{...a,local_scene:null},b]};
  const flag={id:"first",kind:"observation",detail:"Low signal"};
  const focus={flag,stars:[{letter:"A",position:null},{letter:"B",position:{ra_deg:.0001,dec_deg:45}}],
    report:{investigation_id:"v",motion_sampling:{from_obs:"first",to_obs:"second",gap_days:27}}};
  const steps=tracePlan(old,focus);
  assert.deepEqual(steps.map(s=>s.name),["Position","Star B","Repeats","Gap"]);
  assert.equal(steps.at(-1).pair.a,"first");
  assert.match(steps.at(-1).detail,/Marker only/);
  assert.equal(steps[1].star.letter,"B");
  assert.deepEqual(tracePlan({measurements:[]},{flag}),[]);
});

test("native patch follows exact FITS identity, detector axes, common stretch and mask",()=>{
  const layer={width:3,height:3,left:4,bottom:6,sha256:a.product_checksum,obs_id:a.obs_id,mask:new Uint8Array(9)};
  layer.mask[5]=1;
  const obs=scenePatch(layer,a,"observed"), model=scenePatch(layer,a,"model"), resid=scenePatch(layer,a,"residual");
  assert.deepEqual([obs.u,obs.v,obs.scale,model.scale,resid.scale],[1,1,4,4,5]);
  assert.deepEqual(obs.values,[-3,null,null,2]);
  assert.deepEqual(model.values,[0,null,null,4]);
  assert.deepEqual(resid.values,[-5,null,null,-3]);
  for (const wrong of [{sha256:"a"},{obs_id:"second"},{left:6},{height:2}]) {
    assert.equal(scenePatch({...layer,...wrong},a,"model"),null);
  }
  assert.equal(scenePatch(layer,a,"arbitrary"),null);
  assert.equal(scenePatch(layer,null,"observed"),null);
});

test("only the camera interpolates, on the shorter great circle through the RA seam",()=>{
  const start={ra:359.5,dec:80,span:.1},end={ra:.5,dec:80,span:.004};
  const middle=sightline(start,end,.5);
  assert.ok(middle.ra<.0001 || middle.ra>359.9999);
  assert.ok(middle.dec>80 && middle.dec<80.01);
  assert.ok(Math.abs(separation(start,middle)-separation(middle,end))<1e-6);
  assert.ok(Math.abs(middle.span-.02)<1e-10);
  assert.deepEqual(sightline(start,end,1),end);
  assert.deepEqual(sightline({...start,span:360},end,.1),end);
  assert.ok(Object.values(sightline({ra:0,dec:90,span:1},{ra:180,dec:-90,span:2},.5)).every(Number.isFinite));
});
