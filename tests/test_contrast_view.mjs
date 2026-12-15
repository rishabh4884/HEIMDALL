import { test } from "node:test";
import assert from "node:assert/strict";
import { cellText, colour, levelLabel, moveCell, outcome, probeCell, sameExperiment, selectedSite, signalView } from "../heimdall/web/contrast-view.js";

function sample() {
  const r={obs_id:"obs-1",state:"NO_PEAK",mjd:60712,detector:3,wavelength_um:2.33,sha256:"h",controls:[{index:0}]};
  const data={schema:"heimdall.contrast_response/1",run_id:"R1",source_hash:"s",version:"tinv:NASA-01:one",
    data_origin:"REAL",results_hash:"results",obs_id:r.obs_id,sha256:r.sha256,status:"COMPLETED",
    match_radius_px:1.5,n_pixels:400,levels:[3,5],fluxes_ujy:[6,10],threshold:5,common:1,n_supported:1,
    field:{},summary:{},sites:[],scope:"<No detection>"};
  const ctx={data:{run_id:"R1",data_origin:"REAL",results_hash:"results",request:{version:data.version,source_hash:"s"}},
    rows:[r],index:0,offset:null};
  const site={x:15.1,y:20.75,sigma_ujy:2,ra_deg:315,dec_deg:70,modes:{},patch:{width:7,left:12,bottom:18}};
  for (const k of ["field","plane","paired","spread"]) {
    const t={peak:2,centre:1,occupied:false,new_peak:[false,true],peak_cells:[null,null,24]};
    if (k==="paired") site.paired=t;
    else {
      site.modes[k]=t;
      site.patch[k]={before:Array(49).fill(k==="plane"?-1:1),per_ujy:Array(49).fill(.5)};
      site.patch[k].before[0]=null;
    }
    data.field[k]={positive:3,negative:1,mad_scale:1.2};
    data.summary[k]={tested:1,common_recovered:[0,1]};
  }
  data.target=site;
  data.sites=[{...structuredClone(site),index:0}];
  return {ctx,data,site};
}

test("signal window is bound to the exact sky version, run, image bytes, origin, offset order and result hash",()=>{
  const {ctx,data}=sample();
  assert(sameExperiment(ctx,data));
  for (const k of ["version","source_hash","run_id","schema","results_hash","sha256","obs_id","data_origin","status"])
    assert(!sameExperiment(ctx,{...data,[k]:"unrelated"}),k);
  assert(!sameExperiment(ctx,{...data,sites:[{index:1}]}));
  assert.equal(selectedSite(data,null),data.target);
  assert.equal(selectedSite(data,0),data.sites[0]);
  assert.equal(selectedSite(data,23),undefined);
});

test("probes preserve sign, upward detector y, subpixel centre, zero addition and masks",()=>{
  const {site}=sample();
  const p=probeCell(site,"paired",10,24);
  assert.equal(p.x,15);
  assert.equal(p.y,21);
  assert.deepEqual(p.score,{before:1,after:6,change:5});
  assert.deepEqual(p.other,{before:-1,after:4,change:5});
  assert.equal(probeCell(site,"plane",0,24).score.after,-1);
  assert.match(cellText(probeCell(site,"plane",200,0)),/No filter support/);
  assert.equal(moveCell(24,"ArrowUp"),31);
  assert.equal(moveCell(24,"ArrowDown"),17);
  assert.equal(moveCell(6,"ArrowRight"),6);
  assert.equal(moveCell(7,"ArrowLeft"),7);
  assert.equal(moveCell(45,"Home"),24);
  assert.equal(moveCell(24,"Tab"),null);
  assert.equal(colour(null),null);
  assert.notEqual(colour(5),colour(-5));
  assert.equal(colour(50),colour(75));
});

test("a field peak cannot be counted again when it already occupied the site",()=>{
  const {ctx,data,site}=sample();
  assert.match(levelLabel(data,1),/6 µJy/);
  assert.match(outcome(site,"paired",1),/No new/);
  assert.match(outcome(site,"paired",2),/New peak/);
  Object.assign(site.modes.field,{occupied:true,new_peak:null,peak_cells:[24,null,null]});
  Object.assign(site.paired,{occupied:false,new_peak:null,peak_cells:[null,null,null]});
  assert.match(outcome(site,"paired",2),/excluded/);
  const html=signalView(ctx,data,{level:2,mode:"paired",cell:24});
  assert.match(html,/misses the local-plane threshold/);
  assert.match(html,/Test an offset/);
  assert.doesNotMatch(html,/<No detection>|NaN|undefined/);
  assert.match(html,/data-grid="sky"/);
  assert.match(html,/data-grid="sim"/);
});

test("unusable and empty fields provide paths forward without inventing support",()=>{
  const {ctx,data}=sample();
  data.common=0;
  delete data.summary.spread;
  const view=()=>signalView(ctx,data,{level:2,mode:"field",cell:24});
  assert.match(view(),/No offset/);
  assert.doesNotMatch(view(),/data-code="spread"|\/0<|NaN/);
  ctx.offset=0;
  data.sites[0]={index:0,excluded:"PASSBAND"};
  assert.match(view(),/Different passband/);
  assert.doesNotMatch(view(),/signal-grid/);
  Object.assign(data,{status:"EXCLUDED",target:null,sites:null,reason:"SATURATED"});
  assert.match(view(),/unsaturated visit/);
  assert.match(view(),/Original measurements/);
});
