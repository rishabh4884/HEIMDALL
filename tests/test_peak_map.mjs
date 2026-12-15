import { test } from "node:test";
import assert from "node:assert/strict";
import { belongsToView, gateCircle, startingImage } from "../heimdall/web/peak-map.js";
import { availableRuns, headline, interpret, peakDock, peakEntry, peakPreview, peakReadout, peakTable, rowSummary, studyName } from "../heimdall/web/peak-view.js";
import { parse, serialize } from "../heimdall/web/state.js";
import { savedFieldList, savedStudies } from "../heimdall/web/saved-fields.js";

const run="R20251224T112233-cafebabe", version="tinv:COORD-359.99999+0.00001:decafbad";
const base={mjd:60000.6,wavelength_um:1.2,ra_deg:359.99999,dec_deg:.00001,detector:2,radius_arcsec:7};
function fixture(){
  const point={det_id:"<peak>",separation_arcsec:3.66,snr:6.03,grade:"C",reasons:["LOW_SNR"]};
  const rows=[
    {state:"NO_PEAK",controls:[{index:0,n_peaks:0}]},
    {state:"REJECTED_ONLY",rejected:[{...point,snr:110,reasons:["MASKED_FRACTION_EXCEEDS_LIMIT"]}]},
    {state:"NEARBY",accepted:[point],controls:[{index:0,n_peaks:1,nearest:point}]},
    {excluded:"SATURATED"},
  ].map((r,i)=>({...base,obs_id:"obs"+i,sha256:String(i).repeat(64),accepted:[],rejected:[],...r}));
  const comparison={rows,grades:{C:1},n_requested:4,n_searchable:3,n_nearby:1,n_epochs:3,n_hit_epochs:1,n_rejected_only:1,
    controls:{radius_arcsec:112,n_repeated:1,n_equal_or_more:1,offsets:[{index:0,n_epochs:2,target_epochs:1,offset_epochs:1,n_shared:2}]}};
  const data={schema:"heimdall.peak_map/1",comparison,run_id:run,results_hash:"h",request:{version},data_origin:"REAL",
    solar:{queries:[]},gaia:{},support_hash:"s"};
  const study={investigation_id:version,data_origin:"REAL",measurements:rows,products:rows.map(({obs_id,sha256})=>({obs_id,sha256}))};
  return {data,rows,index:2,study,offset:null};
}

test("a peak display belongs to the same study, run, origin and individual image bytes",()=>{
  const {data,study,rows}=fixture();
  const state={doc:study};
  assert.ok(belongsToView(data,state,run));
  const field={doc:{run_id:run,results_hash:"h",data_origin:"REAL",observations:rows.map(r=>({obs_id:r.obs_id,product_checksum:r.sha256}))}};
  assert.ok(belongsToView(data,field,run));
  assert.ok(!belongsToView(data,{doc:{...field.doc,results_hash:"other"}},run));
  for(const doc of [{...study,investigation_id:version+"0"},{...study,data_origin:"SYNTHETIC"},{...study,products:study.products.slice(1)}])
    assert.ok(!belongsToView(data,{doc},run));
  assert.ok(!belongsToView(data,state,run+"bad"));
  rows[1].sha256="a".repeat(64);
  assert.ok(!belongsToView(data,state,run));
  rows[1]=rows[0];
  assert.ok(!belongsToView(data,state,run));
  rows.pop();
  assert.ok(!belongsToView(data,state,run));
});

test("a spherical gate keeps its true radius through either pole and the RA seam",()=>{
  const deg=Math.PI/180;
  for (const [a,b] of [[359.999,0],[0,-89.999],[179,90],[180,-90],[.01,70]]) {
    const pts=gateCircle(a,b,10);
    assert.equal(pts.length,73);
    for (const [x,y] of pts) {
      assert.ok(x>=0&&x<360&&Math.abs(y)<=90);
      const d=Math.sin((b-y)*deg/2)**2+Math.cos(b*deg)*Math.cos(y*deg)*Math.sin((a-x)*deg/2)**2;
      assert.ok(Math.abs(2*Math.asin(Math.sqrt(d))/deg*3600-10)<1e-6);
    }
  }
  assert.deepEqual(gateCircle(5,91,5),[]);
  assert.deepEqual(gateCircle(2,0,0),[]);
});

test("preserve selected exposures, distinguish weak, rejected, absent and masked peaks",()=>{
  const ctx=fixture(),{rows}=ctx;
  assert.equal(startingImage(rows),2);
  assert.equal(startingImage(rows,"obs1"),1);
  assert.equal(startingImage(rows.slice(3)),0);
  assert.match(rowSummary(rows[1]),/Rejected peak.*110σ.*masked/);
  assert.match(rowSummary(rows[0]),/No accepted peak/);
  assert.match(rowSummary(rows[3]),/Saturation/);
  assert.match(peakReadout(ctx),/Nearby peak.*Grade C.*Low signal/);
  assert.match(peakReadout({...ctx,offset:0}),/S01.*target 1 \/ 2.*here 1 \/ 2/);
  assert.match(peakReadout({...ctx,index:3,offset:0}),/unavailable.*Saturation/);
  assert.match(studyName(ctx),/RA 359.99999° · Dec \+0.00001°/);
  assert.match(peakDock({...ctx,rows:rows.slice(0,3)},false),/Showing 3 of 4/);
  const html=peakTable(ctx,"rejected");
  assert.match(html,/data-peak="row" data-idx="1"/);
  assert.doesNotMatch(html,/data-peak="row" data-idx="2"/);
  assert.match(html,/&lt;peak&gt;/);
  assert.doesNotMatch(html,/<peak>/);
  assert.match(html,/Test recovery/);
  assert.match(html,/1 of 24|1 of 1/);
});

test("coverage and recovery limits give a specific next action and keep jobs explicit",()=>{
  const ctx=fixture(),c=ctx.data.comparison;
  c.n_searchable=c.n_nearby=c.n_hit_epochs=0;
  c.excluded={SATURATED:4};
  assert.match(headline(c),/No position/);
  assert.match(interpret(c),/saturation/);
  assert.match(peakTable(ctx),/Survey history/);
  const req={version,source_hash:"sha"};
  const state={doc:ctx.study,runs:[{run_id:run,replay:req,data_origin:"SYNTHETIC"}]};
  assert.equal(availableRuns(state).length,0);
  assert.match(peakEntry(state),/peak-preview/);
  state.runs[0].data_origin="REAL";
  assert.match(peakEntry(state),/peak-open/);
  assert.equal(availableRuns(state,"RPT:D1:000").length,0);
  const preview={request:req,detectors:[2],obs_ids:["a"],n_images:1,missing:[{id:"a",reason:"MISSING"}]};
  assert.doesNotMatch(peakPreview(preview),/peak-start/);
  assert.match(peakPreview({...preview,missing:[]}),/peak-start/);
  assert.doesNotMatch(peakPreview({...preview,missing:[],prior:{run_id:run}}),/peak-start/);
});

test("shared links retain offset zero, reject ambiguous or unrelated records and bound the offset index",()=>{
  const view={record:{kind:"version",id:version},peaks:run,peakWide:true,peakOffset:0};
  const args=serialize(view),p=parse("?"+args);
  assert.equal(p.peaks,run);assert.equal(p.peakOffset,0);assert.ok(p.peakWide);
  assert.equal(parse("?"+args.replace("offset=0","offset=24")).peakOffset,undefined);
  assert.ok(!parse("?target=NASA-02&peaks="+run).peaks);
  assert.ok(!parse("?run="+run+"&peaks="+run.replace("ca","aa")).peaks);
  assert.ok(!parse("?"+args+"&review=auto:exposure-review/2").peaks);
  assert.equal(parse("?run="+run+"&peaks="+run).peaks,run);
});

test("the field library keeps the full study distinct from later, partial and simulated searches",()=>{
  const {study}=fixture();
  const r={run_id:run,replay:{version},data_origin:"REAL",peak_counts:{n_requested:3,n_searchable:2,n_nearby:1},
    status:{execution:"COMPLETED"}};
  const state={doc:study,runs:[
    {...r,run_id:run.replace("ca","01"),replay:{version,band_id:"RPT:D1:000"}},
    {...r,run_id:run.replace("ca","02"),status:{execution:"PARTIAL"}},r,
    {...r,run_id:run.replace("ca","03"),data_origin:"SYNTHETIC"},
  ]};
  const groups=savedStudies(state);
  assert.equal(groups.length,2);
  assert.equal(groups[0].best.run_id,run);
  assert.equal(availableRuns(state)[0].run_id,run);
  const html=savedFieldList(state,"RPT:D1");
  assert.match(html,/Trace on sky/);
  assert.match(html,/1\/2 searchable/);
  assert.doesNotMatch(html,/simulation/);
  assert.match(savedFieldList(state,"359.99"),/simulation/);
  assert.match(savedFieldList(state,"unknown"),/No fields match/);
});
