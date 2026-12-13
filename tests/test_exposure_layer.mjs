import { test } from "node:test";
import assert from "node:assert/strict";
import { currentExposure, cropKey, decodeLayer, nativeLayer } from "../heimdall/web/exposure-layer.js";

const a={obs_id:"first",detector:1,mjd:61000,product_checksum:"a".repeat(64),forced:{x:15,y:7}};
const b={obs_id:"second",detector:2,mjd:61000,product_checksum:"b".repeat(64)};
const c={obs_id:"third",detector:2,mjd:61005,product_checksum:"c".repeat(64)};
const fixture=()=>({plane:18,selection:{kind:"observation",id:a.obs_id}, doc:{investigation_id:"version",measurements:[a,b,c]}});
function response(m) {
  return {
    schema:"heimdall.sky_image/1.0",obs_id:m.obs_id,detector:m.detector,sha256:m.product_checksum,synthetic:false,
    width:2,height:1,left:15,bottom:7,unit:"MJy/sr",mesh_cells:2,icrs_deg:Array(9).fill([55,-12]),
    stretch:[-1,0,2],brightness_f32le:btoa(String.fromCharCode(0,0,0,192,0,0,192,63)),mask_u8:btoa("\x00\x01"),
  };
}
const all=()=>true;

test("exposure follows exact selection within a visit, then detector, filters and product identity",()=>{
  const state=fixture();
  assert.equal(currentExposure(state,all).obs_id,a.obs_id);
  state.frame="t"; state.frameIds=[a.obs_id,b.obs_id];
  assert.equal(currentExposure(state,all).obs_id,a.obs_id);
  assert.equal(currentExposure(state,m=>m!==a).obs_id,b.obs_id);
  state.frameIds=[c.obs_id];
  assert.equal(currentExposure(state,all).obs_id,c.obs_id);
  assert.equal(currentExposure(state,m=>m!==c),null);
  state.doc.products=[{obs_id:c.obs_id,sha256:a.product_checksum}];
  assert.equal(currentExposure(state,all),null);
  state.loading=true;
  assert.equal(currentExposure(state,all),null);
  state.loading=false; state.doc={observations:[{...c,meta:{detector:2,mjd_avg:61005}}],measurements:[]};
  assert.equal(currentExposure(state,all).sha256,c.product_checksum);
});

test("decoded pixels retain sign, mask and identity and refuse damaged data",()=>{
  const row=currentExposure(fixture(),all);
  const image=response(a);
  const data=decodeLayer(image,row);
  assert.deepEqual([...data.data],[-2,1.5]);
  assert.deepEqual([...data.mask],[0,1]);
  for (const invalid of [{synthetic:true},{obs_id:"third"},{detector:2},{unit:"Jy"},{width:257},{height:2},
    {mask_u8:btoa("xx")},{mesh_cells:8},{icrs_deg:Array(9).fill([0,91])},{stretch:[0,1,1/2]},{bottom:null}]) {
    assert.throws(()=>decodeLayer({...image,...invalid},row));
  }
  assert.notEqual(cropKey(row),cropKey({...row,x:row.x+1}));
  assert.notEqual(cropKey(row),cropKey({...row,x:row.y,y:row.x}));
});

test("a late FITS response cannot replace the current observation or a chosen mosaic",async()=>{
  const fields={};
  const root={dataset:{},querySelector(name){ return fields[name]??={setAttribute(){}}; },addEventListener(){}};
  const sky={requestDraw(){},canvas:{addEventListener(){}}};
  const pending=[];
  const state=fixture();
  const tool=nativeLayer({root,state,sky,matches:all,client:{get:()=>new Promise(resolve=>pending.push(resolve))}});
  tool.sync();
  const first=tool.ready();
  state.selection.id=c.obs_id;
  tool.sync();
  pending[1](response(c)); await tool.ready();
  pending[0](response(a)); await first;
  const status=()=>fields['[data-native="state"]'].textContent;
  assert.match(status(),/^third/);
  state.selection.id=b.obs_id;
  tool.sync();
  const last=tool.ready();
  tool.mosaic();
  pending[2](response(b)); await last;
  assert.match(status(),/^Survey mosaic · second/);
  state.doc=null; tool.sync();
  assert.ok(root.hidden);
  assert.equal(tool.current(),undefined);
});
