// Draw in sky coordinates at every camera change. The target fit and blind
// detections stay at their measured separations, including at the RA seam.
import { dataOf, finite, list, number } from "./records.js";
import { peakName, offsetId } from "./peak-view.js";

const rad=Math.PI/180;
export function gateCircle(ra,dec,arcsec) {
  if (![ra,dec,arcsec].every(finite) || arcsec<=0 || Math.abs(dec)>90) return [];
  const a=ra*rad,b=dec*rad,d=arcsec*rad/3600;
  const x=Math.cos(d)*Math.cos(b),z=Math.cos(d)*Math.sin(b),s=Math.sin(d);
  return Array.from({length:73},(_,i)=>{
    const u=2*Math.PI*i/72, north=s*Math.cos(u), east=s*Math.sin(u);
    const horizontal=x-north*Math.sin(b),vertical=z+north*Math.cos(b);
    return [((a+Math.atan2(east,horizontal))/rad+360)%360,Math.atan2(vertical,Math.hypot(horizontal,east))/rad];
  });
}

export function belongsToView(data, state, id) {
  if (data?.schema!=="heimdall.peak_map/1" || data.run_id!==id ||
    state.doc?.data_origin!==data.data_origin || !data.request?.version) return false;
  if (state.doc.run_id ? state.doc.run_id!==id || state.doc.results_hash!==data.results_hash :
    state.doc.investigation_id!==data.request.version) return false;
  const rows=list(data.comparison?.rows);
  if (!rows.length || rows.length!==data.comparison?.n_requested || new Set(rows.map(r=>r.obs_id)).size!==rows.length) return false;
  const {products,observations}=dataOf(state);
  return rows.every(r=>r.obs_id && /^[0-9a-f]{64}$/.test(r.sha256) &&
    (products.get(r.obs_id)?.sha256??observations.get(r.obs_id)?.product_checksum)===r.sha256);
}

export function startingImage(rows,id) {
  const saved=rows.findIndex(r=>r.obs_id===id);
  if (saved>=0) return saved;
  const best=rows.findIndex(r=>r.accepted?.length);
  if (best>=0) return best;
  const tested=rows.findIndex(r=>!r.excluded);
  return Math.max(0,tested);
}

function path(ctx,points) {
  if (points.length<2 || points.some(p=>!p.every(finite))) return;
  ctx.beginPath();
  ctx.moveTo(...points[0]);
  for (const point of points.slice(1)) ctx.lineTo(...point);
  ctx.stroke();
}

function ring(ctx,x,y,r,colour,fill=false) {
  ctx.beginPath();
  ctx.arc(x,y,r,0,2*Math.PI);
  ctx.strokeStyle=colour;
  if (fill) { ctx.fillStyle=colour; ctx.fill(); }
  ctx.stroke();
}

function caption(ctx,g,x,y,text,colour) {
  const width=ctx.measureText(text).width+14;
  const left=Math.max(g.left,Math.min(x,g.right-width));
  if (y<g.top+12||y>g.bottom-10||width>g.w) return;
  ctx.fillStyle="rgba(10,12,22,.94)";
  ctx.fillRect(left,y-12,width,22);
  ctx.fillStyle=colour; ctx.fillText(text,left+7,y+3);
}

function marker(ctx,x,y,colour,rejected=false) {
  ctx.strokeStyle=colour;
  if (rejected) {
    path(ctx,[[x-5,y-5],[x+5,y+5]]); path(ctx,[[x-5,y+5],[x+5,y-5]]);
  } else {
    ring(ctx,x,y,4,colour,true);
    ring(ctx,x,y,6,"#101322");
  }
}

export function drawPeaks(map,g,focus) {
  if (!focus || map.view.span>1.5) return;
  const row=focus.rows[focus.index], c=map.ctx;
  const project=p=>map.xy(p.ra_deg,p.dec_deg,g);
  if (!finite(row.ra_deg)||!finite(row.dec_deg)) return;
  const [x,y]=project(row);
  if (![x,y].every(finite)) return;
  c.save();
  c.font="600 12px ui-monospace,monospace";
  c.lineWidth=1.65; c.shadowBlur=3; c.shadowColor="#050713";
  const colour=row.excluded?"#c3c7db":"#b3d9ff";
  const gate=gateCircle(row.ra_deg,row.dec_deg,row.radius_arcsec).map(([ra,dec])=>map.xy(ra,dec,g));
  c.strokeStyle=colour;
  c.setLineDash([4,4]); path(c,gate); c.setLineDash([]);
  const size=gate.length?Math.hypot(x-gate[0][0],y-gate[0][1]):0;
  if (focus.wide) {
    for (const q of list(row.controls)) {
      const [a,b]=project(q);
      if (![a,b].every(finite) || a<g.left || a>g.right || b<g.top || b>g.bottom) continue;
      const active=q.index===focus.offset;
      const tone=q.excluded?"#9ca1b0":q.n_peaks?"#c3afff":"#98aed0";
      if (active) {
        c.strokeStyle="#cbbcff"; c.setLineDash([4,5]); path(c,[[x,y],[a,b]]); c.setLineDash([]);
        ring(c,a,b,10,"#ebdfff");
        caption(c,g,a+12,b-11,offsetId(q.index),tone);
      }
      if (q.excluded) pathWithColour(c,[[a-3,b],[a+3,b]],tone);
      else ring(c,a,b,q.n_peaks?4.6:3.5,tone,!!q.n_peaks);
      map.points.push({x:a,y:b,item:{id:String(q.index),kind:"peak-offset",ra:q.ra_deg,dec:q.dec_deg,
        label:`${offsetId(q.index)} · ${q.excluded?peakName(q):q.n_peaks+" accepted peaks"}`}});
    }
  }
  const arms=Math.max(10,Math.min(18,size*.44));
  for (const [i,j] of [[1,0],[0,1],[-1,0],[0,-1]]) pathWithColour(c,[[x+6*i,y+6*j],[x+arms*i,y+arms*j]],colour);
  const near=[...list(row.accepted),...list(row.rejected)];
  for (const p of near) {
    const [a,b]=project(p);
    if (![a,b].every(finite)) continue;
    const rejected=row.rejected.includes(p);
    const tone=rejected?"#ffa9d5":"#c7b6ff";
    pathWithColour(c,[[x,y],[a,b]],tone);
    marker(c,a,b,tone,rejected);
    map.points.push({x:a,y:b,item:{id:p.det_id,kind:"peak-point",ra:p.ra_deg,dec:p.dec_deg,
      label:`${rejected?"Rejected":"Accepted"} · ${number(p.separation_arcsec)}″ · ${number(p.snr)}σ`}});
  }
  if (x>g.left && x<g.right && y>g.top && y<g.bottom && focus.offset===null) {
    const offset=Math.min(Math.max(size,18),84);
    const points=near[0];
    const tag=points ? `${peakName(row)} · ${number(points.separation_arcsec)}″` : peakName(row);
    const tone=row.rejected?.length&&!row.accepted.length?"#ffa9d5":points?"#c7b6ff":colour;
    const side=x+offset+190>g.right?-1:1;
    const a=x+side*(offset+18), b=y-offset-24;
    const at=points ? project(points):[x+6*side,y-6];
    pathWithColour(c,[at,[a,b],[a+side*14,b]],tone);
    caption(c,g,side===1?a+14:a-30-c.measureText(tag).width,b,tag,tone);
    if (size>46) caption(c,g,x-c.measureText("Prediction").width/2-7,y+size+17,"Prediction","#b3d9ff");
  }
  c.restore();
}
function pathWithColour(c,pts,colour) { c.strokeStyle=colour; path(c,pts); }
