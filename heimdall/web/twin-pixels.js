// Unstretched numerical samples live beside the display planes. Camera operations
// never change the projected grid or the values used for the common probe.
const clamp = (v, low, high) => Math.max(low, Math.min(high, v));
const radians = Math.PI / 180;
export const identityCamera = () => ({ zoom:1, x:0, y:0 });

export function camera(zoom, x, y) {
  zoom = clamp(zoom, 1, 12);
  const bound = (zoom - 1) / 2;
  return {zoom,x:clamp(x,-bound,bound),y:clamp(y,-bound,bound)};
}

export function zoomAt(cam, factor, u=.5, v=.5) {
  const z = clamp(cam.zoom * factor, 1, 12), r = z / cam.zoom;
  return camera(z, cam.x * r + (u-.5)*(1-r), cam.y * r + (v-.5)*(1-r));
}

export function gridPoint(cam, u, v, n) {
  const cell = (p, shift) => clamp(Math.floor(((p-.5-shift)/cam.zoom+.5)*n), 0, n-1);
  return [cell(u,cam.x), cell(v,cam.y)];
}

export function screenPoint(cam, x, y, n) {
  return [((x+.5)/n-.5)*cam.zoom+cam.x+.5, ((y+.5)/n-.5)*cam.zoom+cam.y+.5];
}

// Inverse TAN at the exact centre of the sampled pixel. Offsets are on the
// original tangent plane, so a tracked point has a separate ICRS reading per file.
export function skyPoint(grid, x, y, offset=[0,0]) {
  const middle=(grid.npix-1)/2, unit=radians/3600;
  const xi=((middle-x)*grid.pixel_arcsec+offset[0])*unit;
  const eta=((middle-y)*grid.pixel_arcsec+offset[1])*unit;
  const d=grid.dec_deg*radians, den=Math.cos(d)-eta*Math.sin(d);
  return [(360+grid.ra_deg+Math.atan2(xi,den)/radians)%360,
    Math.atan2(Math.sin(d)+eta*Math.cos(d),Math.hypot(den,xi))/radians];
}

export function predictedPoint(grid, frame, field="expected_arcsec") {
  const pos=frame?.[field];
  if (!pos) return null;
  const shift=frame.sample_offset_arcsec, mid=(grid.npix-1)/2;
  return pos.map((value,i) => mid-(value-shift[i])/grid.pixel_arcsec);
}

function bytes(encoded) {
  const text=atob(encoded), a=new Uint8Array(text.length);
  for (let i=0;i<text.length;i++) a[i]=text.charCodeAt(i);
  return a;
}

function floats(encoded) {
  const view=new DataView(bytes(encoded).buffer), a=new Float32Array(view.byteLength/4);
  for (let k=0;k<a.length;k++) a[k]=view.getFloat32(k*4,true);
  return a;
}

export function decodePlanes(pair) {
  const diff=d=>d && ({value:floats(d.delta_f32le),sigma:floats(d.sigma_f32le),
    mask:bytes(d.mask_u8),pixels:bytes(d.pixels)});
  return { images:pair.images.map(i=>({ value:floats(i.brightness_f32le),sigma:floats(i.sigma_f32le),
      wave:floats(i.wavelength_um_f32le),width:floats(i.bandwidth_um_f32le),
      mask:bytes(i.display.engine_mask), common:bytes(i.display.common), own:bytes(i.display.own) })),
    raw:diff(pair.difference),psf:diff(pair.psf_difference) };
}

export function readPixel(data, planes, point, kind) {
  const [x,y] = point, ix = y*data.grid.npix+x;
  const images = planes.images.map((im,i) => ({
    value:im.value[ix],sigma:im.sigma[ix],masked:!!im.mask[ix],
    wave:im.wave[ix],width:im.width[ix],
    sky:skyPoint(data.grid,x,y,data.alignment.frames[i].sample_offset_arcsec)
  }));
  const d = planes[kind];
  const reasons = d ? Object.entries(data.grid.difference_mask_bits)
    .filter(([bit])=>d.mask[ix]&Number(bit)).map(([,s])=>s) : [];
  return {x,y,images,delta:d?.value[ix],sigma:d?.sigma[ix],reasons};
}

// Diverging colours have a dark neutral point. Masked pixels use a separate
// hatch so that neither bright nor dark scale endpoints can look like a gap.
export function paint(canvas, values, difference=false, mask=null) {
  const n=canvas.width, ctx=canvas.getContext("2d"), image=ctx.createImageData(n,n);
  for (let i=0;i<values.length;i++) {
    const v=values[i], j=4*i;
    let r=v,g=v,b=v;
    const hatch=((i%n+Math.floor(i/n))%4)<2;
    if (!v) {
      r=hatch?38:51; g=r+4; b=r+14;
    } else if (difference) {
      const t=(v-128)/127, u=Math.abs(t);
      r=15+(t>0?237:57)*u; g=18+(t>0?116:187)*u; b=30+(t>0?189:225)*u;
    } else if (mask?.[i]) {
      const t=hatch ? .72 : .36;
      r=v*(1-t)+215*t; g=v*(1-t)+109*t; b=v*(1-t)+214*t;
    }
    image.data[j]=r; image.data[j+1]=g; image.data[j+2]=b; image.data[j+3]=255;
  }
  ctx.putImageData(image,0,0);
}

// Offer comparisons using acquisition metadata only. No flux, residual or
// target label participates in the choice. The server always checks real pixels.
function score(a, b, tolerance) {
  const width=Math.min(a.bandwidth_um,b.bandwidth_um);
  const distance=Math.abs(a.wavelength_um-b.wavelength_um)/width;
  const sameSeries=Boolean(a.series && a.series===b.series);
  const span=Math.abs(a.mjd-b.mjd);
  const sameDetector=Boolean(a.detector && a.detector===b.detector);
  const processing=["release","pipeline_version","wavelength_source"].every(
    k=>!a[k] || !b[k] || a[k]===b[k]);
  const calibrated=width>0 && Number.isFinite(width) && a.wavelength_um>0 && b.wavelength_um>0;
  const compatible=sameDetector && processing && span>0 &&
    (calibrated ? distance<=tolerance : sameSeries);
  return {a,b,span,distance:calibrated?distance:Infinity,compatible,sameDetector,sameSeries,
    risk:Number(Boolean(a.excluded || b.excluded))};
}

export function rankPairs(candidates, {first,within,skip=[],tolerance=.5}={}) {
  const rows=[];
  for (let i=0;i<candidates.length;i++) {
    const a=candidates[i];
    if (first && a.obs_id!==first) continue;
    for (let j=first?0:i+1;j<candidates.length;j++) {
      const b=candidates[j];
      if (a.obs_id===b.obs_id || a.sha256===b.sha256 || (within && !within.has(b.obs_id)) ||
          skip.includes(b.obs_id)) continue;
      const row=score(a,b,tolerance);
      if (!first && a.mjd>b.mjd) [row.a,row.b]=[b,a];
      rows.push(row);
    }
  }
  return rows.sort((a,b)=>Number(b.compatible)-Number(a.compatible) ||
    Number(b.sameDetector)-Number(a.sameDetector) || a.risk-b.risk ||
    Number(b.sameSeries)-Number(a.sameSeries) || a.distance-b.distance || b.span-a.span ||
    a.a.obs_id.localeCompare(b.a.obs_id) || a.b.obs_id.localeCompare(b.b.obs_id));
}
