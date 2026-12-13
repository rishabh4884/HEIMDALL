import { test } from "node:test";
import assert from "node:assert/strict";
import { camera, decodePlanes, gridPoint, identityCamera, predictedPoint, rankPairs, readPixel, screenPoint, skyPoint, zoomAt } from "../heimdall/web/twin-pixels.js";
import { TwinView } from "../heimdall/web/twin.js";
import { twinHTML } from "../heimdall/web/twin-view.js";

const a={obs_id:"file1",detector:2,sha256:"a",mjd:60800,wavelength_um:1.2,bandwidth_um:.04,release:"dr1"};
const b={...a,obs_id:"file2",sha256:"b",mjd:60900,wavelength_um:1.201};
const c={...a,obs_id:"file3",sha256:"c",mjd:60803,wavelength_um:1.202};
const other={...b,obs_id:"file4",sha256:"d",mjd:60804,detector:5};
const cols=[a,b,c,other];
const grid={npix:97,ra_deg:359.999,dec_deg:80,pixel_arcsec:2.5,difference_mask_bits:{1:"excluded",8:"filter",16:"PSF"}};

test("zoom is pointer anchored and the screen, sky and sample transforms agree",()=>{
  const zoomed=zoomAt(identityCamera(),3,.23,.68);
  assert.deepEqual(gridPoint(zoomed,.23,.68,97),gridPoint(identityCamera(),.23,.68,97));
  for(const cam of [identityCamera(),zoomed,camera(21,1.2,-3)])
    for (let p=0;p<97;p+=4) assert.deepEqual(gridPoint(cam,...screenPoint(cam,p,96-p,97),97),[p,96-p]);
  assert.deepEqual(camera(.2,50,-1).zoom,1);
  const [ra,dec]=skyPoint(grid,48,48);
  assert.ok(Math.abs(ra-359.999)<1e-10 && Math.abs(dec-80)<1e-10);
  assert.ok(skyPoint(grid,47,48)[0]<.01 && skyPoint(grid,48,47)[1]>80);
  assert.deepEqual(predictedPoint(grid,{expected_arcsec:[10,5],sample_offset_arcsec:[0,0]}),[44,46]);
  assert.deepEqual(predictedPoint(grid,{expected_arcsec:[10,5],sample_offset_arcsec:[10,5]}),[48,48]);
  assert.deepEqual(skyPoint(grid,44,46),skyPoint(grid,48,48,[10,5]));
});

test("acquisition-based suggestion ignores flux, release mismatches, duplicate data and absent bandwidth",()=>{
  const candidates=[{...other,wavelength_um:a.wavelength_um}, {...b,release:"qr3",wavelength_um:1.2},
    {...b,obs_id:"copy",sha256:a.sha256}, {...b,obs_id:"unknown",sha256:"5",bandwidth_um:null},
    {...b,obs_id:"simultaneous",sha256:"6",mjd:a.mjd},a,c];
  for(const flux of [0,-120,1e7]) {
    const rows=rankPairs(candidates.map(row=>({...row,flux})),{first:a.obs_id});
    assert.deepEqual(rows.filter(r=>r.compatible).map(r=>r.b.obs_id),[c.obs_id]);
    assert.ok(rows.every(r=>r.b.obs_id!=="copy"));
  }
  assert.deepEqual(rankPairs(cols,{first:"file1",within:new Set(["file2","file3"])})[0].b,b);
  assert.equal(rankPairs(cols,{first:"file2",within:new Set(["file1"])})[0].a,b);
});

const uint=v=>Buffer.alloc(97**2,v).toString("base64");
const float=v=>{
  const bytes=Buffer.alloc(97**2*4);
  for(let k=0;k<97**2;k++) bytes.writeFloatLE(v,k*4);
  return bytes.toString("base64");
};
function pair(mask=0) {
  const sample={brightness_f32le:float(-4.5),sigma_f32le:float(.2),wavelength_um_f32le:float(1.2),
    bandwidth_um_f32le:float(.04),display:{engine_mask:uint(0),own:uint(77),common:uint(15),own_stretch:[-1,1]}};
  const diff={pixels:uint(0),mask_u8:uint(mask),delta_f32le:float(mask?NaN:4.3),sigma_f32le:float(.31),
    limitations:[],preparation:[],backgrounds_mjy_sr:[0,1],field_check:{width_sigma:1,n_locations:23}};
  return {grid, images:[{...a,...sample},{...b,...sample}],difference:diff,psf_difference:null,
    alignment:{mode:"sky",available:["sky"],constraints:[],frames:[{sample_offset_arcsec:[0,0]},{sample_offset_arcsec:[10,5]}]},
    common_stretch:[0,1],comparability:{tolerance_fraction:.5,reasons:[],limitations:[],n_valid:100}};
}

test("probe retains signed brightness, per-exposure coordinates and combined reasons",()=>{
  const data=pair(25),planes=decodePlanes(data),r=readPixel(data,planes,[48,48],"raw");
  assert.equal(r.images[0].value,-4.5);
  assert.notDeepEqual(r.images[0].sky,r.images[1].sky);
  assert.deepEqual(r.reasons,["excluded","filter","PSF"]);
  assert.ok(Number.isNaN(r.delta));
  assert.ok(Math.abs(r.images[0].sigma-.2)<1e-6);
  assert.equal(planes.images[0].common[0],15);
});

function mock() {
  const t=Object.create(TwinView.prototype);
  Object.assign(t,{opts:{frame:"sky",mode:"difference",method:"raw",size:240,follow:true},ctx:{candidates:cols,centre:{}},
    generation:0,pair:{a:"file1",b:"file2"},data:pair(1),history:[],render(){},point:[21,3],checked:[]});
  t.planes=decodePlanes(t.data);
  return t;
}

test("withheld centre provides a direct action, preserves original and requires a fresh acknowledgement",async()=>{
  const t=mock();
  const markup=twinHTML(t,false);
  assert.match(markup,/Centre · excluded/);
  assert.ok(markup.indexOf("Find clear centre")<markup.indexOf("twin-views"));
  t.fetchPair=async()=>pair();
  await t.findClear();
  assert.deepEqual(t.previous,{a:"file1",b:"file2"});
  assert.deepEqual(t.pair,{a:"file1",b:"file3"});
  assert.deepEqual(t.point,[48,48]);
  assert.equal(t.checked.length,1);
  assert.equal(t.opts.mode,"difference-ack");
  assert.match(twinHTML(t,false),/Restore original pair/);
});

test("late results never replace a newer pair, cancelled search, or a different record",async()=>{
  const t=mock(), original=t.data;
  let resolve;
  t.fetchPair=()=>new Promise(r=>{resolve=r;});
  const pending=t.findClear();
  t.cancelSearch(); resolve(pair());
  await pending;
  assert.equal(t.data,original);
  assert.equal(t.loading,false);
  const load=t.load();
  t.generation++;
  t.data=original;
  resolve(pair());
  await load;
  assert.equal(t.data,original);
});

test("lack of support keeps the current pair, reports every check, and never falls back to another frame",async()=>{
  const t=mock(),original=t.data;
  t.opts.frame="track";
  t.fetchPair=async()=>pair();
  await t.findClear();
  assert.equal(t.data,original);
  assert.deepEqual(t.checked.map(c=>c.why),["frame unavailable","frame unavailable"]);
  assert.match(t.searchNote,/Kept the original/);
});
