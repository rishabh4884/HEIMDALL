import { test } from "node:test";
import assert from "node:assert/strict";
import { imageTransform,imagePixel } from "../heimdall/web/image-mesh.js";

function mesh(skew=false) {
  const grid=[];
  // A rotated native detector footprint straddling 0 degrees.
  for(let y=0;y<=4;y++) for(let x=0;x<=4;x++) grid.push([(359.998+y*.001)%360,68+x*.001+(skew&&x===1&&y===3?.001:0)]);
  return {width:64,height:32,left:7,bottom:14,mesh_cells:4,icrs_deg:grid,mask:new Uint8Array(64*32),data:new Float32Array(64*32)};
}
const project=(ra,dec)=>[500-((ra+180)%360-180)*8000,260-(dec-68)*16000];
test("a rotated image crossing RA zero is accurate at edges and native pixel centres",()=>{
  const frame=mesh(), t=imageTransform(frame,project);
  assert.ok(t.aligned && t.maxError<1e-6);
  const [x,y]=t.pxToSky(32,0);
  assert.ok(Math.abs(x-516)<1e-6 && Math.abs(y-228)<1e-6);
  frame.data[1]= -2.5;
  const point=t.pxToSky(1.5,.5);
  assert.deepEqual(imagePixel(frame,t,...point),{x:8,y:14,value:-2.5,mask:0});
  frame.mask[1]=2;
  assert.equal(imagePixel(frame,t,...point).value,null);
  assert.equal(imagePixel(frame,t,...t.pxToSky(1,-1)),null);
});
test("refuse projection seams, singular meshes and distorted overlays",()=>{
  const frame=mesh();
  assert.equal(imageTransform(frame, (ra,dec)=>[ra,dec]).aligned,false);
  assert.equal(imageTransform(frame, ()=>[0,0]),null);
  assert.equal(imageTransform(mesh(true),project).aligned,false);
  assert.equal(imageTransform(frame,()=>[NaN,1]),null);
  assert.equal(imagePixel(frame,{aligned:false},5,5),null);
});
