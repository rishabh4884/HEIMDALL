import { test } from "node:test";
import assert from "node:assert/strict";
import { activeRepeat, repeatModel, repeatDetail, repeatChooser, repeatSummary } from "../heimdall/web/repeat-view.js";
import { repeatLocations } from "../heimdall/web/repeat-sky.js";
import { parse, serialize } from "../heimdall/web/state.js";

function fixture() {
  const rows=[-4,5].map((f,i)=>({obs_id:"obs"+i,mjd:61000+i*40,epoch_index:i,wavelength_um:1.2,
    flux_ujy:f,formal_sigma_ujy:6,sigma_ujy:7,individual_limit:true,alternate:{flux_ujy:f-2,sigma_ujy:4}}));
  const band={detector:2,band_id:"RPT:D2:002",release:"dr1",pipeline_version:"r",status:"CONDITIONAL_LIMIT",
    reasons:["constant flux only"],rows,n_individual_limits:2,n_epochs:2,minimum_um:1.2,maximum_um:1.2,
    estimate:{flux_ujy:.5,sigma_ujy:4.95,snr:.1,conditional_limit_ujy:17,observation_weights:[.5,.5],
      omitted:rows.map((r,i)=>({without_epoch:i,flux_ujy:rows[1-i].flux_ujy,sigma_ujy:7,snr:.1})),
      matched_sky:{n:1,total:24,minimum:8,radius_arcsec:112,positions:[{index:1,flux_ujy:2.1}]}}};
  return {chart:"repeats",series:band.band_id,doc:{investigation_id:"tinv:NASA-02:bb49dd0f",analyses:{variability:{signed_repeats:{bands:[band]}}}}};
}
test("saved repeated band is distinct from ordinary light-curve series",()=>{
  const s=fixture();
  assert.equal(parse(serialize(s)).series,s.series);
  assert.equal(parse(serialize({...s,chart:"flux"})).series,undefined);
  assert.equal(parse(serialize({...s,series:"TGT:D2:001"})).series,undefined);
  assert.match(repeatSummary(s.doc),/2 individual limits/);
  const model=repeatModel(s,()=>true);
  assert.deepEqual(model.points.map(p=>p.y),[-4,-6,5,3]);
  assert.match(repeatChooser(s,model),/3σ bound 17/);
  assert.match(repeatDetail(s,model),/Remove one epoch/);
  assert.equal(model.mean.flux_ujy,.5);
});
test("a display filter cannot present a full saved fit on partial inputs",()=>{
  const s=fixture();
  const m=repeatModel(s,r=>r.obs_id==="obs1");
  assert.equal(m.mean,undefined);
  assert.equal(m.omitted.filtered,1);
  assert.doesNotMatch(repeatChooser(s,m),/3σ bound/);
  assert.doesNotMatch(repeatDetail(s,m),/Remove one epoch/);
  assert.match(repeatDetail(s,m),/Clear filters/);
  const b=activeRepeat(s.doc);
  delete b.estimate;
  b.rows[0].held=["TEST_HELD"];
  b.status="WITHHELD";
  const held=repeatModel(s,()=>true);
  assert.equal(held.excluded.length,2);
  assert.equal(held.points.length,0);
  assert.equal(held.excluded[0].reasons[0],"Test held");
});
test("only locations in all matched exposures appear, using the coordinates of this visit",()=>{
  const b=activeRepeat(fixture().doc);
  const m={obs_id:"obs0",local_scene:{sky_controls:{positions:[{index:0,ra_deg:58,dec_deg:1,flux_ujy:9},
    {index:1,ra_deg:359.98,dec_deg:0,flux_ujy:-1}]}}};
  const [shown]=repeatLocations(b,m);
  assert.equal(shown.id,"1");
  assert.equal(shown.ra,359.98);
  assert.equal(shown.visit,-1);
  assert.equal(shown.flux,2.1);
  assert.equal(repeatLocations(b,{...m,obs_id:"other"}).length,0);
  m.local_scene.sky_controls.positions[1].excluded="EDGE";
  assert.equal(repeatLocations(b,m).length,0);
});
