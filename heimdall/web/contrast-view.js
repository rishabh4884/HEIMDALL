// The only simulated pixels are in the right-hand diagnostic grid. Sky images
// always come from the verified exposure, including when the probe is linked.
import { details, facts, finite, h, label, list, number, para, table } from "./records.js";
import { offsetId, peakName, studyName, wave, when } from "./peak-view.js";
import { previewPanel } from "./recovery-preview.js";

const filters={
  field:["Field","#9bcaff","Original sky estimate, then a point-source filter."],
  plane:["Local plane","#c6acff","Fit the point source together with a sloping local background."],
  paired:["Both","#f0f1ff","A field maximum must clear both thresholds at that exact pixel. The grids show the field score."],
  spread:["Field scatter","#e4a4dc","Reduce the local-plane scores when the field is noisier than predicted."],
};
const modes=data=>Object.keys(filters).filter(k=>data.summary[k]);
const fmt=(n,d=2)=>finite(n)?number(n,d):"—";
const button=(op,text,title="",extras="")=>`<button type="button" data-signal="${op}" ${extras} ${title?`title="${h(title)}" aria-label="${h(title)}"`:""}>${h(text)}</button>`;
const reason=key=>key==="UNSUPPORTED_CENTRE"?"Insufficient unmasked pixels for both filters":peakName({excluded:key});
const nameFor=s=>Number.isInteger(s?.index)?offsetId(s.index):"Target";
export const selectedSite=(data,offset)=>offset===null?data?.target:data?.sites?.find(s=>s.index===offset);

export function sameExperiment(ctx,d) {
  const r=ctx.rows[ctx.index], p=ctx.data;
  return !!d && d.schema==="heimdall.contrast_response/1" && d.run_id===p.run_id &&
    d.results_hash===p.results_hash && d.source_hash===p.request.source_hash && d.version===p.request.version &&
    d.data_origin===p.data_origin && d.obs_id===r.obs_id && d.sha256===r.sha256 &&
    (d.status==="EXCLUDED" || (d.status==="COMPLETED" && d.target?.patch?.width===7 &&
      d.sites?.length===r.controls?.length && d.sites.every((s,i)=>s.index===r.controls[i].index)));
}

export function probeCell(s,mode,flux,cell) {
  const p=s.patch, arm=mode==="paired"?"field":mode;
  const score=k=>{
    const a=p[k]?.before[cell], b=p[k]?.per_ujy[cell];
    return finite(a)&&finite(b)?{before:a,after:a+b*flux,change:b*flux}:null;
  };
  const x=p.left+cell%p.width, y=p.bottom+Math.floor(cell/p.width);
  return {x,y,score:score(arm),other:mode==="paired"?score("plane"):null};
}

export function moveCell(cell,key,width=7) {
  const x=cell%width, y=Math.floor(cell/width);
  if (key==="Home") return Math.floor(width*width/2);
  if (key==="ArrowLeft") return x?cell-1:cell;
  if (key==="ArrowRight") return x<width-1?cell+1:cell;
  if (key==="ArrowUp") return y<width-1?cell+width:cell;
  if (key==="ArrowDown") return y?cell-width:cell;
  return null;
}

export function cellText(cell) {
  const read=s=>`${fmt(s.before,3)} → ${fmt(s.after,3)}`;
  return `x ${cell.x}  y ${cell.y} · `+(!cell.score?"No filter support":read(cell.score)+
    (cell.other?"  ·  Plane "+read(cell.other):"  ·  Δ "+fmt(cell.score.change,3)));
}

const tick=(data,level)=>level===0?0:data.fluxes_ujy[level-1];
export const levelLabel=(data,level)=>level===0?"Recorded · no addition":`+${fmt(tick(data,level))} µJy · ${data.levels[level-1]}× noise`;

export function outcome(site,mode,level) {
  const m=mode==="paired"?site.paired:site.modes[mode];
  if (!level) return m.occupied?"Peak already present":"No peak at this position";
  if (m.new_peak===null) return "Occupied before injection · excluded from recovery";
  return m.new_peak[level-1]?"New peak at the injected position":"No new peak at this flux";
}

// A fixed signed asinh scale across all positions, filters and fluxes. Scale
// clipping changes only the colours. The linked readout keeps the full score.
export function colour(n) {
  if (!finite(n)) return null;
  const a=Math.min(1,Math.asinh(Math.abs(n)/2)/Math.asinh(25));
  const ramp=n<0?[[15,18,29],[32,98,158],[165,225,255]]:[[15,18,29],[119,83,180],[245,230,255]];
  const i=a>.5?1:0;
  return "rgb("+ramp[i].map((v,k)=>Math.round(v+(ramp[i+1][k]-v)*(a*2-i))).join(",")+")";
}

function heatmap(data,site,mode,level,cell,sim) {
  const p=site.patch, n=p.width, size=n*32, flux=sim?tick(data,level):0;
  const marker=(mode==="paired"?site.paired:site.modes[mode]).peak_cells[sim?level:0];
  const cx=(site.x-p.left+.5)*32,cy=(p.bottom+n-.5-site.y)*32;
  const x=k=>k%n*32, y=k=>(n-1-Math.floor(k/n))*32;
  const caption=sim&&flux?"Simulated addition":sim?"Zero addition":"Recorded sky";
  const cells=Array.from({length:n*n},(_,k)=>{
    const v=probeCell(site,mode,flux,k), fill=colour(v.score?.after);
    return fill?`<rect x="${x(k)}" y="${y(k)}" width="32" height="32" fill="${fill}"/>`:
      `<path d="M${x(k)+5} ${y(k)+5}l22 22m-22 0l22 -22" stroke="#69728b" stroke-width="1.4"/>`;
  }).join("");
  return `<figure><figcaption>${caption}</figcaption>
    <svg class="signal-grid" data-grid="${sim?"sim":"sky"}" viewBox="0 0 ${size} ${size}" tabindex="0" role="group"
     aria-label="${caption} · ${h(filters[mode][0])} scores. Arrow keys move the pixel probe. Home centres it.">
      ${cells}
      <g stroke="#e6edff" class="signal-guide" pointer-events="none">
       <circle cx="${cx}" cy="${cy}" r="${data.match_radius_px*32}" stroke-width="1.3" stroke-dasharray="3 4" opacity=".83"/>
       <path d="M${cx-6} ${cy}h12m-6 -6v12" stroke-width="1.6"/>
       ${Number.isInteger(marker)?`<circle cx="${x(marker)+16}" cy="${y(marker)+16}" r="10" stroke-width="2.4"/>`:""}
       <rect data-probe x="${x(cell)+1}" y="${y(cell)+1}" width="30" height="30" stroke="#89d8ff" stroke-width="2"/>
      </g>
    </svg><small>${sim?"+ "+fmt(flux)+" µJy":"Peak score "+fmt(site.modes[mode==="paired"?"field":mode].peak)}</small></figure>`;
}

function gridBody(data,site,mode,level,cell) {
  const selected=mode==="paired"?site.paired:site.modes[mode];
  const info=selected.new_peak===null && level ?
    "Use an unoccupied offset to measure recovery. A peak here existed before adding any flux." :
    "Cross marks the input. A ring marks the strongest qualifying peak within the dashed radius.";
  return `<div class="signal-pair">${[false,true].map(s=>heatmap(data,site,mode,level,cell,s)).join("")}</div>
    <div class="signal-ramp"><span>−50</span><i></i><span>0</span><i></i><span>+50</span></div>
    <output class="signal-cells" aria-live="off">${h(cellText(probeCell(site,mode,tick(data,level),cell)))}</output>
    <p class="signal-answer" role="status">${h(outcome(site,mode,level))}</p>
    <p class="signal-note">${h(info)}</p>`;
}

function curve(data,mode,level) {
  if (!data.common) return para("No offset is both usable and free of peaks under every filter. Compare a different image.");
  const y=n=>146-130*n/data.common;
  const X=i=>40+58*i;
  const keys=modes(data).sort((a,b)=>Number(a===mode)-Number(b===mode));
  const traces=keys.map(k=>{
    const counts=data.summary[k].common_recovered, hot=k===mode;
    return `<g stroke="${filters[k][1]}" opacity="${hot?1:.51}" stroke-width="${hot?2.7:1.5}">
      <polyline ${hot?"":'stroke-dasharray="4 4"'} points="${counts.map((v,i)=>X(i)+","+y(v)).join(" ")}"/>
      ${counts.map((v,i)=>`<circle cx="${X(i)}" cy="${y(v)}" r="${i===level-1&&hot?5:hot?3:1.7}" fill="${hot&&i===level-1?filters[k][1]:"#121624"}"/>`).join("")}</g>`;
  });
  return `<svg class="signal-curve" viewBox="0 0 427 183" role="group" aria-label="Recovered fraction by added flux. Select a column to set the flux.">
    ${[0,.5,1].map(v=>`<path d="M36 ${y(v*data.common)}H407" stroke="#32374c" stroke-width="1"/>
      <text x="29" y="${y(v*data.common)+4}" text-anchor="end">${100*v}%</text>`).join("")}
    ${level?`<path d="M${X(level-1)} 6V149" stroke="#626e95" stroke-width="1.5"/>`:""}
    ${traces.join("")}
    ${data.levels.map((v,i)=>`<g data-signal="level" data-code="${i+1}" aria-hidden="true">
      <text x="${X(i)}" y="169" text-anchor="middle">${v}×</text><rect x="${X(i)-22}" y="1" width="47" height="178" fill="transparent"/>
      <title>${h(levelLabel(data,i+1))} · ${data.summary[mode].common_recovered[i]}/${data.common}</title></g>`).join("")}</svg>`;
}

function evidence(data,site,mode,level) {
  const n=data.common;
  const r=m=>data.summary[m].common_recovered[level-1];
  const field=data.field;
  if (!n) return "Check individual offsets or change exposure. There is no shared recovery fraction here.";
  if (!level) return "The recorded field is shown twice. Move the flux control to test a point source.";
  if (site.modes.field.occupied && !site.paired.occupied)
    return `The field peak misses the local-plane threshold at the same pixel. Inspect the background and compare another visit.${site.modes.plane.occupied?" A separate local-plane peak lies inside the radius.":""}`;
  if (site.paired.occupied && site.modes.spread && !site.modes.spread.occupied)
    return `Both scores clear ${fmt(data.threshold)} at a shared pixel. The peak falls below threshold when scaled by the field scatter (${fmt(field.plane.mad_scale)}×). Check an independent visit.`;
  if (site.modes.field.occupied) return "The field already has a peak within the radius. Counts here use nearby, initially unoccupied positions. Check the original fit and its quality flags.";
  if (r(mode)===0) return "No shared offset produced a new peak at this flux. Try a brighter source or compare measurements across visits.";
  if (r("field")>r("paired"))
    return `Requiring both scores loses ${r("field")-r("paired")} of ${r("field")} field recoveries here. Compare the negative peaks below before interpreting a marginal signal.`;
  if (!((mode==="paired"?site.paired:site.modes[mode]).new_peak?.[level-1]))
    return `The source appears at ${r(mode)} nearby positions but misses this one. Inspect surrounding pixels for competing peaks or missing support.`;
  return "This simulated source produces a peak. Compare the signed measurements and another visit to assess the real sky.";
}

export function recoveryPanel(data,site,mode,level) {
  return `<h3>Nearby recovery</h3>
    <p class="signal-note">${data.common} shared offsets · ${data.n_supported} usable of ${data.sites.length}</p>
    ${curve(data,mode,level)}
    <div class="signal-heads" aria-hidden="true"><span>Filter</span><span>Recovered</span><span>+ peaks</span><span>− peaks</span></div>
    <div class="signal-modes" role="group" aria-label="Filter and peak counts">
      ${modes(data).map(k=>{
        const v=data.summary[k], f=data.field[k], n=level&&data.common?v.common_recovered[level-1]+"/"+data.common:"—";
        return `<button type="button" data-signal="mode" data-code="${k}" aria-pressed="${mode===k}" title="${h(filters[k][2])}"
          aria-label="${filters[k][0]} · ${n} recovered · ${f.positive} positive and ${f.negative} negative peaks">
          <span><svg aria-hidden="true" viewBox="0 0 14 8"><path d="M1 4H13" stroke="${filters[k][1]}" stroke-width="2.5"/></svg>${filters[k][0]}</span>
          <span>${n}</span><span>${f.positive}</span><span>${f.negative}</span></button>`;
      }).join("")}
    </div><p class="signal-note">Peak counts cover ${data.n_pixels} real filter cells in each sign.</p>
    <p class="signal-evidence">${h(evidence(data,site,mode,level))}</p>`;
}

function nextChecks(ctx,site,data) {
  const b=[button("table","Exposure table ↗")];
  if (!ctx.study) b.push(button("original","Original measurements"));
  else {
    b.push(button("measure",list(ctx.study.analyses?.variability?.signed_repeats?.bands).length?"Repeated bands":"Flux measurements"));
    if (ctx.data.data_origin==="REAL") b.push(button("surveys","Survey history"),button("followup","Follow-up tests"));
    if (!ctx.data.request.run_validation) b.push(button("validate","Run field controls…"));
  }
  if (site?.modes?.field?.occupied && data?.common) b.unshift(button("free","Test an offset","Select a nearby position with no initial peaks"));
  return `<div class="signal-actions">${b.join("")}</div>`;
}

function provenance(data,site) {
  const metrics=data.status==="COMPLETED"?details("All fluxes and recovery counts",para("Each flux is added separately at every site. The ratios below use the same offsets, with no pre-existing peak in any filter.")+
    table(["Noise multiple","Added µJy",...modes(data).map(k=>filters[k][0])],data.levels.map((v,i)=>[v,fmt(tick(data,i+1),4),
      ...modes(data).map(k=>data.common?data.summary[k].common_recovered[i]+"/"+data.common:"—")]))+
    table(["Filter","Site centre","Site peak","Field MAD × 1.4826","Testable offsets"],modes(data).map(k=>[
      filters[k][0],fmt(site?.modes?.[k]?.centre,4),fmt(site?.modes?.[k]?.peak,4),fmt(data.field[k].mad_scale,4),data.summary[k].tested]))) : "";
  return metrics+details("Method and original files",para(data.scope)+
    para("The score maps use a fixed signed asinh colour scale, clipped at ±50. The numbers retain the unclipped values. A cross through a cell indicates missing support. Detector x increases right and y increases up.")+
    facts([["Threshold",data.threshold],["Radius (pixels)",data.match_radius_px],["Target noise (µJy)",fmt(data.target?.sigma_ujy,5)],
      ["Site noise (µJy)",fmt(site?.sigma_ujy,5)],["Solid angle",site?.solid_angle_source],["Method",data.method],
      ["Study",data.version],["Blind run",data.run_id],["Image SHA-256",data.sha256],["Source hash",data.source_hash],
      ["Results hash",data.results_hash],["Experiment hash",data.response_hash]]));
}

function sitePicker(data,site,offset) {
  if (!data?.sites) return "";
  return `<label>Position<select data-signal="site">${[data.target,...data.sites].map(s=>{
    const title=s.excluded?reason(s.excluded):s.modes?.field.occupied?"Peak present":
      Object.values(s.modes).some(m=>m.occupied)?"Filter peak":"Available";
    return `<option value="${s.index??"target"}" ${s===site?"selected":""}>${h(nameFor(s))} · ${h(title)}</option>`;
  }).join("")}${!site?`<option value="${h(offset)}" selected>${h(offsetId(offset))} · Unavailable</option>`:""}</select></label>`;
}

export function shell(ctx,data,content="") {
  const row=ctx.rows[ctx.index], site=selectedSite(data,ctx.offset);
  return `<header><div><strong>Signal test · ${h(studyName(ctx))}</strong><p>${h(ctx.data.data_origin)} · ${h(row.obs_id)} · ${h(peakName(row))}</p></div>
    ${button("prev","←","Previous exposure",ctx.index===0?"disabled":"")}
    <span>${ctx.index+1} / ${ctx.rows.length}</span>
    ${button("next","→","Next exposure",ctx.index===ctx.rows.length-1?"disabled":"")}
    ${data?button("export","JSON ↓","Download the simulated responses, filter scores and provenance"):""}</header>
    <div class="signal-row"><div><h2>${h(wave(row))}</h2><p>${h(when(row))}</p></div>
      ${sitePicker(data,site,ctx.offset)}
      ${site?.patch?`<span>${fmt(site.ra_deg,6)}°, ${fmt(site.dec_deg,6)}°<br>x ${fmt(site.x)} · y ${fmt(site.y)}</span>`:""}</div>
    ${content}`;
}

export function signalView(ctx,data,{level,mode,cell}) {
  const site=selectedSite(data,ctx.offset);
  if (!site?.patch) {
    const key=data.reason||site?.excluded;
    const path=key==="SATURATED"?"Select an unsaturated visit or compare another wavelength. Brightness cannot be inferred from this centre.":
      data.target?"Choose Target or a usable offset. The shared measurements exclude this position.":
      "Try a different exposure. Inspect the mask and coverage before interpreting the missing peak.";
    return shell(ctx,data,`<section class="signal-unavailable"><h3>${h(key?reason(key):"Position unavailable")}</h3>${para(path)}
      ${nextChecks(ctx,null)}</section>${provenance(data,site)}`);
  }
  return shell(ctx,data,`${previewPanel(ctx,data)}<div class="signal-body">
   <section><h3 data-signal-title>${filters[mode][0]} · ${h(nameFor(site))}</h3>
     <p class="signal-note" data-signal-description>${filters[mode][2]}</p>
     <label class="signal-flux">Added flux <output>${h(levelLabel(data,level))}</output>
     <input type="range" min="0" max="${data.levels.length}" step="1" value="${level}" data-signal="flux" aria-label="Simulated added flux" aria-valuetext="${h(levelLabel(data,level))}"></label>
     <div class="signal-actions">${button("zero","Zero") }${button("play","Sweep flux","Play or pause the seven simulated flux levels",'aria-pressed="false"')}</div>
     <div data-signal-patches>${gridBody(data,site,mode,level,cell)}</div>
   </section>
   <section data-signal-recovery>${recoveryPanel(data,site,mode,level)}</section></div>
   <div class="signal-footer">${nextChecks(ctx,site,data)}
   <p>Local filter test only. No new detection or change to the FITS image.</p></div>${provenance(data,site)}`);
}

// Preserve range capture, disclosure state, focus and the grid's pointer target
// while the user sweeps. Only the cells and count readouts need to change.
export function updateSignal(root,site,data,{mode,level,cell}) {
  const find=s=>root.querySelector(s);
  find("[data-signal-title]").textContent=filters[mode][0]+" · "+nameFor(site);
  find("[data-signal-description]").textContent=filters[mode][2];
  const range=find("[data-signal=flux]");
  range.value=level;
  range.setAttribute("aria-valuetext",levelLabel(data,level));
  find(".signal-flux output").textContent=levelLabel(data,level);
  const old=root.ownerDocument.activeElement;
  const doc=root.ownerDocument, patch=doc.createElement("div");
  patch.innerHTML=gridBody(data,site,mode,level,cell);
  for (const type of ["sky","sim"]) {
    const selector=`[data-grid="${type}"]`,grid=find(selector), next=patch.querySelector(selector);
    grid.innerHTML=next.innerHTML;
    grid.setAttribute("aria-label",next.getAttribute("aria-label"));
    grid.parentElement.querySelector("figcaption").textContent=next.parentElement.querySelector("figcaption").textContent;
    grid.parentElement.querySelector("small").textContent=next.parentElement.querySelector("small").textContent;
  }
  for (const sel of [".signal-cells",".signal-answer","[data-signal-patches] .signal-note"]) {
    const node=find(sel), text=patch.querySelector(sel.split(" ").at(-1)).textContent;
    if (node.textContent!==text) node.textContent=text;
  }
  find("[data-signal-recovery]").innerHTML=recoveryPanel(data,site,mode,level);
  if (old?.dataset.signal==="mode") find(`[data-signal=mode][data-code="${old.dataset.code}"]`)?.focus({preventScroll:true});
}
