// Native FITS display. Selection and epoch change together, late replies never repaint a different visit.
import { imageTransform, imagePixel } from "./image-mesh.js";
import { finite, list, number, productFor } from "./records.js";
import { formatEpoch } from "./timeline.js";
import { sceneColor } from "./scene-view.js";
import { pixelEffects, pixelEffectText } from "./pixel-effects.js";

const bytes = s => Uint8Array.from(atob(s), ch => ch.charCodeAt(0));

export function decodeLayer(response, row) {
  const {width,height,mesh_cells:n,icrs_deg:mesh} = response;
  if (response.schema !== "heimdall.sky_image/1.0" || response.sha256 !== row.sha256 || response.obs_id !== row.obs_id ||
      response.synthetic !== row.synthetic || (row.detector && row.detector !== response.detector) ||
      ![width,height].every(x => Number.isInteger(x) && x>0 && x<=256) ||
      !Number.isInteger(n) || n<2 || n>64 || n%2 || ![response.left,response.bottom].every(Number.isInteger) ||
      !Array.isArray(mesh) || mesh.length !== (n+1)**2 || response.unit!=="MJy/sr" ||
      !mesh.every(pair=>Array.isArray(pair) && pair.length===2 && pair.every(finite) && Math.abs(pair[1])<=90) ||
      !Array.isArray(response.stretch) || response.stretch.length!==3 || !response.stretch.every(finite) ||
      !(response.stretch[0]<=response.stretch[1] && response.stretch[1]<=response.stretch[2] && response.stretch[0]<response.stretch[2]))
    throw new Error("The stored image does not match this exposure.");
  const buffer=bytes(response.brightness_f32le), mask=bytes(response.mask_u8);
  if (buffer.length!==width*height*4 || mask.length!==width*height) throw new Error("Incomplete pixel grid.");
  const view = new DataView(buffer.buffer);
  const data = Float32Array.from({length:width*height}, (_,i) => view.getFloat32(i*4,true));
  if (!data.every(finite) || mask.some(m=>m>2)) throw new Error("Invalid native pixels or mask.");
  return {...response,data,mask};
}

export function currentExposure(state,matches) {
  if (state.loading || !state.doc || state.error) return null;
  const rows = state.doc.measurements?.length ? state.doc.measurements : state.doc.observations;
  const selected=state.selection?.kind==="observation" ? state.selection.id : null;
  const eligible = list(rows).filter(m => matches(m) && (state.frame ? state.frameIds?.includes(m.obs_id) : m.obs_id === selected));
  const detector = Math.ceil(state.plane/17);
  const m = eligible.find(m => m.obs_id===selected) || eligible.find(m=>(m.detector??m.meta?.detector)===detector) || eligible[0];
  if (!m) return null;
  const sha = productFor(state,m.obs_id)?.sha256 || m.product_checksum;
  if (!/^[a-f0-9]{64}$/.test(sha) || (m.product_checksum && m.product_checksum !== sha)) return null;
  return {obs_id:m.obs_id, detector:m.detector ?? m.meta?.detector, wavelength:m.wavelength_um, mjd:m.mjd ?? m.meta?.mjd_avg,
    synthetic:state.doc.data_origin==="SYNTHETIC", sha256:sha, x:m.forced?.x, y:m.forced?.y};
}

function bitmap(layer, scale, mask) {
  const {width,height,data}=layer, [lo,mid,hi]=scale;
  const canvas=document.createElement("canvas");
  canvas.width=width; canvas.height=height;
  const ctx=canvas.getContext("2d");
  const rgba=ctx.createImageData(width,height);
  const range=Math.max(hi-lo,1e-20), soft=Math.max(.004*range,(mid-lo)*1.2,1e-22);
  const a=Math.asinh((lo-mid)/soft), b=Math.asinh((hi-mid)/soft);
  for (let i=0; i<data.length; i++) {
    const t=Math.max(0,Math.min(1,(Math.asinh((data[i]-mid)/soft)-a)/(b-a)));
    const p=4*i, mark=mask && layer.mask[i]===1;
    // A hole must never reveal pixels from another observation or wavelength behind this one.
    const missing=layer.mask[i]===2;
    rgba.data[p]=missing ? 20 : mark ? 139 : 4+251*t;
    rgba.data[p+1]=missing ? 22 : mark ? 96 : 7+248*t;
    rgba.data[p+2]=missing ? 45 : mark ? 217 : 15+240*t;
    rgba.data[p+3]=255;
  }
  ctx.putImageData(rgba,0,0);
  return canvas;
}

export function cropKey(row) {
  const centre=finite(row.x) && finite(row.y) ? [row.x,row.y] : [];
  return [row.sha256,row.obs_id,row.synthetic,row.detector,...centre].join("|");
}

// A saved model is defined only on its fitted native pixels. No warping,
// extrapolation or normalization to the surrounding survey mosaic.
export function scenePatch(layer,measurement,kind,doc=null) {
  const stamp=measurement?.local_scene?.stamp;
  const key={observed:"data_mjy_sr",model:"fitted_mjy_sr",residual:"residual_sigma",omission:"omission"}[kind];
  if (!stamp || typeof key!=="string" || !layer || measurement.product_checksum!==layer.sha256 ||
      measurement.obs_id!==layer.obs_id || !Number.isInteger(stamp.size) || stamp.size<1 || stamp.size>63) return null;
  const {size:n,left,bottom}=stamp, u=left-layer.left,v=bottom-layer.bottom;
  if (![left,bottom].every(Number.isInteger) || u<0 || v<0 || u+n>layer.width || v+n>layer.height) return null;
  const planes=[stamp.data_mjy_sr,stamp.fitted_mjy_sr,stamp.residual_sigma];
  if (!planes.every(p=>Array.isArray(p) && p.length===n*n && p.every(value=>value===null || finite(value)))) return null;
  const effects=kind==="omission"?pixelEffects(doc,measurement):null;
  if (kind==="omission" && !effects) return null;
  const scale=effects?effects.scale:kind==="residual"?5:Math.max(1e-8,...planes[0].concat(planes[1]).filter(finite).map(Math.abs));
  const values=(effects?.change||stamp[key]).map((value,k)=>layer.mask[(v+Math.floor(k/n))*layer.width+u+k%n] || !finite(stamp.data_mjy_sr[k]) ? null : value);
  return {kind,n,u,v,scale,values,stamp,effects};
}

function patchCanvas(patch) {
  const canvas=document.createElement("canvas");
  canvas.width=canvas.height=patch.n*4;
  const ctx=canvas.getContext("2d");
  patch.values.forEach((value,i)=>{
    const x=i%patch.n*4, y=Math.floor(i/patch.n)*4;
    ctx.fillStyle=sceneColor(value,patch.scale,patch.kind==="residual"||patch.kind==="omission");
    ctx.fillRect(x,y,4,4);
    if (!finite(value)) {
      ctx.fillStyle="#51576c";
      for (let j=0;j<4;j++) ctx.fillRect(x+j,y+j,1,1);
    }
  });
  return canvas;
}

export function nativeLayer({sky,client,state,matches,root,inspect}) {
  const by = name => root.querySelector(`[data-native="${name}"]`);
  const cache=new Map();
  let record=null,row=null,key=null,layer=null,transform=null,picture=null,held=null,mark=false,mode="image",probe=null;
  let failure="",stamp="",ticket=0,ready=Promise.resolve(),patch=null;
  function status(message) {
    if (by("state").textContent!==message) by("state").textContent=message;
  }
  function show() {
    root.hidden=!row;
    if (!row) return;
    const active=mode==="image" && !!layer;
    root.dataset.mode=mode;
    for (const name of ["image","mosaic"]) by(name).setAttribute("aria-pressed",String(mode===name));
    for (const name of ["frame","mask","lock"]) by(name).hidden=!active;
    by("mask").setAttribute("aria-pressed",String(mark));
    by("lock").setAttribute("aria-pressed",String(!!held));
    by("readout").hidden=!active;
    by("retry").hidden=mode==="mosaic" || !failure;
    by("inspect").textContent=`${row.synthetic?"Synthetic · ":""}D${row.detector??"?"}${finite(row.wavelength)?" · "+number(row.wavelength,4)+" µm":""}`;
    by("inspect").title=`Inspect ${row.obs_id} · ${row.sha256}`;
    stamp=`${row.obs_id} · ${formatEpoch(row.mjd).split(" · ").at(-1)}`;
    if (mode==="mosaic") status("Survey mosaic · "+stamp);
    else status(failure || (layer ? stamp : "Locating verified image…"));
  }
  function repaint() {
    picture=null; transform=null;
    delete root.dataset.aligned;
    by("readout").textContent="";
    show(); sky.requestDraw();
  }
  function request(next) {
    const id=cropKey(next);
    if (cache.has(id)) return Promise.resolve(cache.get(id));
    const params={sha256:next.sha256};
    if (finite(next.x) && finite(next.y)) { params.x=next.x; params.y=next.y; }
    return client.get("/evidence/sky-image",{params}).then(data=>{
      const decoded=decodeLayer(data,next);
      cache.set(id,decoded);
      if (cache.size>16) cache.delete(cache.keys().next().value);
      return decoded;
    });
  }
  function sync(force=false) {
    const version=state.doc?.investigation_id || state.doc?.run_id || "";
    if (version!==record) { record=version; held=null; mode="image"; mark=false; }
    const next=currentExposure(state,matches);
    const nextKey=next ? version+"|"+cropKey(next) : null;
    if (key===nextKey && !force) return;
    key=nextKey; row=next; layer=null; failure=""; probe=null; patch=null;
    delete root.dataset.patch;
    const job=++ticket;
    repaint();
    ready=Promise.resolve();
    if (!next || mode!=="image") return;
    ready=request(next).then(data=>{
      if (job!==ticket) return;
      layer=data;
      repaint();
    },err=>{
      if (job!==ticket) return;
      failure=(err.kind==="not_found" ? "FITS unavailable locally" : "Could not verify this FITS image")+" · "+stamp;
      repaint();
    });
  }
  function choose(value) { if (mode!==value) { mode=value; sync(true); } }
  function preload(epoch) {
    if (mode!=="image" || !epoch) return;
    const frameIds=epoch.observations.map(m=>m.obs_id);
    const next=currentExposure({...state,frame:epoch.id,frameIds},matches);
    if (next) request(next).catch(()=>{}); // Failure is reported only if this frame is actually requested.
  }
  function point(obs,x,y,subtracted,owner="fit") {
    if (row?.obs_id!==obs || mode!=="image") return;
    if (layer && transform?.aligned) {
      const u=x-layer.left,v=y-layer.bottom,i=v*layer.width+u;
      if (u>=0 && v>=0 && u<layer.width && v<layer.height && layer.mask[i]!==2) {
        const raw=layer.data[i];
        const detail=finite(subtracted) ? ` · sky ${number(raw-subtracted,5)} · net ${number(subtracted,5)}` :
          owner==="signal" ? " · recorded" : " · excluded";
        by("readout").textContent=`x ${x}  y ${y} · FITS ${number(raw,5)}${detail} MJy/sr`;
      } else by("readout").textContent="Outside the available image";
    }
    probe={x,y,owner}; sky.requestDraw();
  }
  function clearProbe(owner) {
    if (probe?.owner!==owner) return;
    probe=null; by("readout").textContent=""; sky.requestDraw();
  }
  function overlay(obs,kind) {
    patch=null;
    probe=null;
    delete root.dataset.patch;
    if (kind && obs===row?.obs_id && mode==="image") {
      const m=list(state.doc?.measurements).find(m=>m.obs_id===obs);
      patch=scenePatch(layer,m,kind,state.doc);
      if (patch) {
        patch.bitmap=patchCanvas(patch);
        root.dataset.patch=kind;
      }
    }
    by("readout").textContent="";
    sky.requestDraw();
    return patch;
  }
  function screenPixel(obs,x,y) {
    if (!layer || mode!=="image" || !transform?.aligned || obs!==row?.obs_id) return null;
    const u=x-layer.left+.5,v=y-layer.bottom+.5;
    return u>=0 && v>=0 && u<=layer.width && v<=layer.height ? transform.pxToSky(u,v) : null;
  }
  root.addEventListener("click",e=>{
    const name=e.target.closest("button")?.dataset.native;
    if (["image","mosaic"].includes(name)) choose(name);
    if (name==="inspect" && row) inspect(row.obs_id);
    if (name==="retry") sync(true);
    if (!layer) return;
    if (name==="mask") { mark=!mark; repaint(); }
    if (name==="lock") { held=held ? null : layer.stretch; repaint(); }
    if (name==="frame") {
      const c=layer.icrs_deg[(layer.icrs_deg.length-1)/2];
      const pixScale = (state.doc?.measurements||[]).find(m=>m.obs_id===row.obs_id)?.pixel_scale_arcsec;
      sky.setView(c[0],c[1],Math.max(.005,Math.max(layer.width,layer.height)*(pixScale||6.2)/3600*1.9));
    }
  });
  sky.canvas.addEventListener("pointermove",e=>{
    if (!layer || !transform?.aligned || sky.drag) return;
    const p=imagePixel(layer,transform,...sky.pixel(e));
    const u=p && patch ? p.x-patch.stamp.left : -1,v=p && patch ? p.y-patch.stamp.bottom : -1;
    if (patch && u>=0 && v>=0 && u<patch.n && v<patch.n) {
      const value=patch.values[v*patch.n+u];
      if (patch.effects && finite(value)) {
        by("readout").textContent=`x ${p.x}  y ${p.y} · ${pixelEffectText(patch.effects,v*patch.n+u,true)}`;
        return;
      }
      by("readout").textContent=`x ${p.x}  y ${p.y} · ${patch.kind} ${finite(value)?number(value,5)+(patch.kind==="residual"?"σ":" MJy/sr"):"excluded"}`;
    } else by("readout").textContent=p ? `x ${p.x}  y ${p.y} · FITS ${p.mask===2?"missing":number(p.value,5)+" MJy/sr"+(p.mask===1?" · masked":"")}` : "";
  });
  sky.canvas.addEventListener("pointerleave",()=>{by("readout").textContent="";});
  sky.exposureLayer=(map,g)=>{
    if (!layer || mode!=="image") return;
    transform=imageTransform(layer,(ra,dec)=>map.xy(ra,dec,g));
    if (!transform?.aligned) {
      delete root.dataset.aligned;
      by("readout").textContent="";
      status("Outside alignment tolerance · frame the exposure");
      return;
    }
    const {ctx}=map;
    const scale=held || layer.stretch;
    picture ??= bitmap(layer,scale,mark);
    ctx.save();
    ctx.transform(...transform.matrix);
    ctx.imageSmoothingEnabled=false;
    ctx.drawImage(picture,0,0);
    if (patch) {
      ctx.drawImage(patch.bitmap,patch.u,patch.v,patch.n,patch.n);
      ctx.strokeStyle="#9cbaff";
      ctx.lineWidth=1/Math.max(.001,Math.hypot(transform.matrix[0],transform.matrix[1]));
      ctx.strokeRect(patch.u,patch.v,patch.n,patch.n);
    }
    ctx.restore();
    const corners=[[0,0],[layer.width,0],[layer.width,layer.height],[0,layer.height]].map(p=>transform.pxToSky(...p));
    ctx.save(); ctx.strokeStyle="#a9b6f7aa"; ctx.lineWidth=1;
    ctx.setLineDash([4,4]);
    ctx.beginPath();ctx.moveTo(...corners[0]);for (const p of corners.slice(1)) ctx.lineTo(...p);
    ctx.closePath();ctx.stroke();ctx.restore();
    if (probe) {
      const u=probe.x-layer.left,v=probe.y-layer.bottom;
      const xy=[[u,v],[u+1,v],[u+1,v+1],[u,v+1]].map(([x,y])=>transform.pxToSky(x,y));
      ctx.save(); ctx.strokeStyle="#cfc5ff"; ctx.lineWidth=1.6; ctx.shadowColor="#000";ctx.shadowBlur=2;
      ctx.beginPath();ctx.moveTo(...xy[0]);for (const p of xy.slice(1)) ctx.lineTo(...p);
      ctx.closePath();ctx.stroke();ctx.restore();
    }
    root.dataset.aligned=row.obs_id;
    status(stamp + (layer.cropped?" · crop":"")+(patch?` · ${patch.kind} ${patch.n}×${patch.n} inset`:""));
    by("lock").title=`${held?"Fixed range":"Per-image range"} ${number(scale[0],4)} – ${number(scale[2],4)} MJy/sr. Display only. Sampled alignment error ≤ ${number(transform.maxError,4)} px.`;
  };
  return {sync,point,clearProbe,overlay,screenPixel,preload,ready:()=>ready, current:()=>row?.obs_id, image:()=>choose("image"),
    mosaic() { if (row) choose("mosaic"); }};
}
