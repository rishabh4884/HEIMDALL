import { activeRepeat, offsetColour, offsetName } from "./repeat-view.js";
import { finite, h, list, number } from "./records.js";

export function repeatLocations(band,measurement) {
  const reference=band?.estimate?.matched_sky;
  if (!reference || !band.rows.some(r=>r.obs_id===measurement?.obs_id)) return [];
  const inputs=list(measurement.local_scene?.sky_controls?.positions);
  const byIndex=new Map(inputs.map(r=>[r.index,r]));
  return list(reference.positions).flatMap(p=>{
    const q=byIndex.get(p.index);
    if (!q || q.excluded || ![q.ra_deg,q.dec_deg,q.flux_ujy,p.flux_ujy].every(finite)) return [];
    return [{kind:"repeat",id:String(p.index),ra:q.ra_deg,dec:q.dec_deg,flux:p.flux_ujy,visit:q.flux_ujy,
      label:`${offsetName(p.index)} · ${number(p.flux_ujy)} µJy combined · ${number(q.flux_ujy)} µJy this visit`,
      colour:offsetColour(p.flux_ujy,reference)}];
  });
}

export function repeatSky({sky,state,root,inspect,stop,play,openPanel,openTray,refresh,announce}) {
  let points=[],signature="";
  function close() {
    if (!state.repeatFocus) return;
    state.repeatFocus=null;
    stop();
    root.hidden=true;
    points=[];
    signature="";
    sky.requestDraw();
  }
  function sync(obs) {
    const ctx=state.repeatFocus;
    if (!ctx) return;
    if (state.chart!=="repeats" || state.doc?.investigation_id!==ctx.version ||
       state.series!==ctx.band.band_id || obs!==ctx.rows[ctx.index]?.obs_id) return close();
    const m=state.doc.measurements.find(x=>x.obs_id===obs);
    points=repeatLocations(ctx.band,m);
    const stamp=[obs,ctx.index,ctx.offset,state.playing,ctx.version,ctx.band.band_id].join("|");
    if (stamp===signature) return;
    signature=stamp;
    const selected=points.find(p=>p.id===ctx.offset);
    const sky=ctx.band.estimate?.matched_sky;
    const title=selected ? selected.label : points.length ?
      `${points.length} comparison positions · ${number(sky.radius_arcsec,1)}″ from the target · select a point` :
      "Recorded visits only · check detector and wavelength";
    const name=root.contains(document.activeElement)?document.activeElement.dataset.repeat:null;
    root.hidden=false;
    root.innerHTML=`<div class="repeat-nav">
      <strong>D${h(ctx.band.detector)} · ${number(m.wavelength_um,5)} µm</strong>
      <button type="button" data-repeat="prev" aria-label="Previous matched visit" ${ctx.index===0?"disabled":""}>←</button>
      <span>${ctx.index+1} / ${ctx.rows.length}</span>
      <button type="button" data-repeat="next" aria-label="Next matched visit" ${ctx.index===ctx.rows.length-1?"disabled":""}>→</button>
      <button type="button" data-repeat="play">${state.playing?"Pause":"Play"}</button>
      <button type="button" data-repeat="plot">Band plot</button>
      <button type="button" data-repeat="inspect">Inspect image</button>
      <button type="button" data-repeat="close" aria-label="Close matched visits">×</button>
    </div><output>${h(title)}</output>${selected?`<small>RA ${number(selected.ra,7)}° · Dec ${number(selected.dec,7)}° · ${number(sky.radius_arcsec)}″ offset</small>`:""}`;
    if (name) root.querySelector(`[data-repeat="${name}"]`)?.focus({preventScroll:true});
  }
  function locate(index,frame=false) {
    const ctx=state.repeatFocus;
    if (!ctx || index<0 || index>=ctx.rows.length) return;
    ctx.index=index;
    const id=ctx.rows[index].obs_id;
    const p=state.doc.measurements.find(m=>m.obs_id===id)?.expected;
    if (frame && finite(p?.ra_deg) && finite(p?.dec_deg)) {
      const g=sky.geometry();
      sky.setView(p.ra_deg,p.dec_deg,.116*Math.max(1,(g.right-g.left)/(g.bottom-g.top)));
    }
    inspect(id,true);
  }
  function open(kind,id) {
    const band=activeRepeat(state.doc,state.series);
    if (!band) return;
    if (kind==="repeat-play" && state.playing && state.repeatFocus) return stop();
    close(); stop();
    const rows=band.rows;
    const index=Math.max(0,rows.findIndex(row=>row.obs_id===state.selection?.id));
    state.repeatFocus={version:state.doc.investigation_id,band,index,rows,offset:kind==="repeat-offset"?String(id):null};
    state.series=band.band_id;
    openPanel("none"); openTray(null);
    locate(index,true);
    if (kind==="repeat-play") play();
    sky.canvas.focus({preventScroll:true});
  }
  function pick(id) {
    if (!state.repeatFocus) return;
    const point=points.find(p=>p.id===id);
    if (!point) return;
    state.repeatFocus.offset=state.repeatFocus.offset===id?null:id;
    refresh();
    announce(point.label);
  }
  root.addEventListener("click",e=>{
    const action=e.target.closest("[data-repeat]")?.dataset.repeat, ctx=state.repeatFocus;
    if (!action || !ctx) return;
    if (action==="play") return play();
    stop();
    if (action==="prev" || action==="next") return locate(ctx.index+(action==="prev"?-1:1));
    close();
    if (action==="plot") openPanel("charts");
    if (action==="inspect") inspect(ctx.rows[ctx.index].obs_id,false);
    refresh();
    if (action==="close") sky.canvas.focus({preventScroll:true});
  });
  sky.repeatLayer=(map,g)=>{
    const ctx=state.repeatFocus;
    if (!ctx || !points.length || map.view.span>1.5) return;
    const {ctx:c}=map;
    const m=state.doc.measurements.find(m=>m.obs_id===ctx.rows[ctx.index].obs_id);
    const origin=m?.expected;
    if (!finite(origin?.ra_deg) || !finite(origin?.dec_deg)) return;
    const [x0,y0]=map.xy(origin.ra_deg,origin.dec_deg,g);
    c.save();
    c.lineWidth=1.4; c.shadowBlur=3; c.shadowColor="#050611"; c.font="600 12px ui-monospace,monospace";
    c.beginPath(); c.arc(x0,y0,10,0,2*Math.PI); c.strokeStyle="#d1c7ff"; c.stroke();
    for (const p of points) {
      const [x,y]=map.xy(p.ra,p.dec,g);
      if (x<g.left || x>g.right || y<g.top || y>g.bottom) continue;
      const selected=ctx.offset===p.id;
      if (selected) {
        c.beginPath(); c.moveTo(x0,y0); c.lineTo(x,y);
        c.setLineDash([4,5]); c.strokeStyle="#d1c7ff"; c.stroke(); c.setLineDash([]);
        c.beginPath(); c.arc(x,y,10,0,2*Math.PI); c.stroke();
        c.fillStyle="#e4e8ff"; c.fillText(offsetName(Number(p.id)),x+12,y-9);
      }
      c.beginPath(); c.arc(x,y,selected?5:4,0,2*Math.PI); c.strokeStyle=p.colour; c.stroke();
      map.points.push({x,y,item:p});
    }
    c.restore();
  };
  return {open,sync,close,pick,locate};
}
