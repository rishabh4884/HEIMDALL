// All estimates come from the saved analysis. Display filters never refit a band.
import { action, details, empty, facts, finite, h, label, list, number, para, stack, table } from "./records.js";
import { formatEpoch } from "./timeline.js";
import { availableRuns } from "./peak-view.js";

const names = {
  CHECK_PIXELS:"Sensitive to a detector pixel",
  CHECK_VISITS:"Depends on a visit", REVIEW:"Check the fit", WITHHELD:"Withheld",
  CONDITIONAL_LIMIT:"Conditional upper bound", REPEAT_SIGNAL:"Recurring flux · verify the source",
};
const bandsOf = doc => list(doc?.analyses?.variability?.signed_repeats?.bands);
const firstOf = bands => bands.find(b=>b.status==="CHECK_PIXELS") || bands.find(b=>b.estimate && b.n_individual_limits) || bands.find(b=>b.estimate) || bands[0];
const waveLabel = b => `D${b.detector} · ${number(b.minimum_um,5)}${b.span_um>0?"–"+number(b.maximum_um,5):""} µm`;
const status = b => names[b.status] || label(b.status);

export function activeRepeat(doc, id) {
  const bands = bandsOf(doc);
  return bands.find(b=>b.band_id===id) || firstOf(bands);
}

export function repeatSummary(doc) {
  const bands=bandsOf(doc);
  if (!bands.length) return "";
  const n=bands.filter(b=>b.estimate).length;
  const weak=bands.reduce((sum,b)=>sum+b.n_individual_limits,0);
  const detail= n ? `${n} combined estimate${n===1?"":"s"}${weak?" · "+weak+" individual limits retained as signed readings":""}` :
    "Image checks block a combined estimate. Inspect the matched visits.";
  return stack([action(`Repeated bands · ${bands.length}`, "repeat-band",firstOf(bands).band_id,detail)]);
}

export function repeatModel(state, matches) {
  const doc=state.doc;
  const report=doc?.analyses?.variability?.signed_repeats;
  const b=activeRepeat(doc,state.series);
  const omitted={filtered:0,nonfinite:0};
  const model={kind:"repeats",points:[],excluded:[],omitted,x:"Modified Julian Date",y:"Signed flux density (µJy)",band:b,
    note:"Recorded readings at similar wavelengths. Negative flux stays in the average. The shaded band shows the combined mean ±1σ."};
  if (!b) {
    model.note=report ? "No band covers two distinct epochs under the current wavelength and processing checks." :
      "This record has no signed repeat analysis.";
    return model;
  }
  const held=!b.estimate;
  for (const r of b.rows) {
    if (!matches({...r,detector:b.detector,release:b.release})) { omitted.filtered++; continue; }
    if (!finite(r.mjd) || !finite(r.flux_ujy)) { omitted.nonfinite++; continue; }
    const point={x:r.mjd,y:r.flux_ujy,sigma:r.sigma_ujy>0?r.sigma_ujy:null,id:r.obs_id,
      cls:held?"excluded":"observed",group:held?"Withheld band":"Signed fit",detector:b.detector,
      reasons:list(r.held).length?r.held.map(label):["Another visit failed a check"],wavelength:r.wavelength_um};
    (held?model.excluded:model.points).push(point);
    if (!held && finite(r.alternate?.flux_ujy)) {
      model.points.push({...point,y:r.alternate.flux_ujy,sigma:r.alternate.sigma_ujy,group:"Local sky + neighbours",diamond:true});
    }
  }
  if (held) model.note="The group failed an image check. Signed readings are shown for inspection only.";
  else if (omitted.filtered || omitted.nonfinite) model.note="Only part of this band is visible. Showing individual readings without the saved mean.";
  else model.mean=b.estimate;
  return model;
}

const button=(kind,id,text,info="",cls="")=>`<button type="button" class="${cls}" data-action="${kind}" data-id="${h(id)}" title="${h(info||text)}">${h(text)}</button>`;

export function repeatChooser(state,model) {
  const b=model.band;
  const bands=bandsOf(state.doc);
  if (!b) return "";
  const peakRun=availableRuns(state,b.band_id)[0];
  const summary= model.mean ?
    `<div class="repeat-mean"><strong>${number(model.mean.flux_ujy)} ± ${number(model.mean.sigma_ujy)} µJy</strong><span>S/N ${number(model.mean.snr)}</span>
      ${finite(model.mean.conditional_limit_ujy)?`<span>3σ bound ${number(model.mean.conditional_limit_ujy)} µJy</span>`:""}</div>` : "";
  const tools= model.omitted.filtered ? button("clear-filters","","Show full band") :
    [model.mean?.pixel_stress?.coverage==="COMPLETE" ?
       button("repeat-pixel",b.band_id,"Trace pixel","Show the effect of each pixel on the sky"):"",
     button("repeat-play",b.band_id,state.playing && state.repeatFocus?"Pause":"Play matched visits"),
     peakRun ? button("peak-open",peakRun.run_id,"Show peaks","Trace the blind search of these exact images") : "",
     state.doc.products?.length ? button("peak-preview",b.band_id,peakRun?"Peak settings":"Find peaks","Check these saved exposures without giving the detector a target position"):"",
     button("repeat-pair",b.band_id,"Compare pair",`Closest wavelengths · ${number(b.pair?.baseline_days,2)} days apart`),
     model.mean?.matched_sky?.n?button("repeat-map",b.band_id,"Show sky checks"):""].join("");
  return `<section class="repeat-overview"><label class="repeat-select">Matched band
    <select data-series-picker aria-label="Select repeated band">${bands.map((cur,i)=>`<option value="${h(cur.band_id)}" ${cur===b?"selected":""}>${i+1} / ${bands.length} · ${h(waveLabel(cur))} · ${cur.n_epochs} epochs</option>`).join("")}</select></label>
    <div class="repeat-status">${model.omitted.filtered?"Partial view":h(status(b))} <small>${b.rows.length} exposures · ${h(b.release)} · ${h(b.pipeline_version||"processing unknown")}</small></div>
    ${summary}${model.omitted.filtered?"":para(b.reasons?.[0])}
    <div class="repeat-tools">${tools}</div></section>`;
}

export function offsetName(i) { return "S"+String(i+1).padStart(2,"0"); }

export function offsetColour(value,sky) {
  if (!finite(value)) return "#555a73";
  const sigma=finite(sky.scatter_ujy) && sky.scatter_ujy>0 ? (value-sky.median_ujy)/sky.scatter_ujy : 0;
  return sigma>=2?"#d3eaff":sigma<=-2?"#c092ff":sigma>=0?"#8db7ec":"#928aca";
}

function ring(b) {
  const sky=b.estimate.matched_sky;
  if (!sky?.n) return "";
  const values=new Map(sky.positions.map(p=>[p.index,p.flux_ujy]));
  const dots=Array.from({length:sky.total},(_,i)=>{
    const a=2*Math.PI*i/sky.total;
    const x=84-63*Math.sin(a),y=84-63*Math.cos(a);
    const value=values.get(i);
    if (!finite(value)) return `<circle cx="${x}" cy="${y}" r="3" stroke="#686e84" fill="none"/>`;
    const title=`${offsetName(i)} · ${number(value,3)} µJy · open on sky`;
    return `<g role="button" tabindex="0" data-action="repeat-offset" data-id="${i}" aria-label="${h(title)}"><title>${h(title)}</title>
      <circle cx="${x}" cy="${y}" r="7" fill="transparent"/>
      <circle cx="${x}" cy="${y}" r="4" fill="${offsetColour(value,sky)}"/></g>`;
  }).join("");
  return `<div class="sky-reference"><svg viewBox="0 0 168 168" role="group" aria-label="Matched comparison offsets, north up, east left">
    <circle cx="84" cy="84" r="63" stroke="#383956" fill="none"/>${dots}
    <text x="84" y="10">N</text><text x="7" y="88">E</text>
      <text x="84" y="83" class="ring-count">${h(sky.n)} / ${h(sky.total)}</text><text x="84" y="99">${number(sky.radius_arcsec,1)}″</text></svg>
    <div><h4>Surrounding sky</h4>${finite(sky.median_ujy)?
      para(`${sky.n_at_least_as_bright} of ${sky.n} positions reach at least the target brightness. Median ${number(sky.median_ujy)} µJy · scatter ${number(sky.scatter_ujy)} µJy.`):
      para(`At least ${sky.minimum} positions must cover every visit.`)}
    ${para("Select a point to locate it. Open circles lack a complete set. Real sources and shared pixels can affect these readings.")}</div></div>`;
}

export function pixelSummary(b) {
  const p=b?.estimate?.pixel_stress;
  if (!p) return "";
  if (!p.n_tests || !p.inspect) return para(p.reason || "No saved pixel test for this band.");
  const ref=p.reference, q=p.inspect;
  const crossings=ref.snr>=3?p.n_below:p.n_at_or_above;
  const opposite=ref.snr>=3?"below":"at or above";
  const detail=`Combined S/N was ${opposite} 3 in ${crossings} of ${p.n_tests} tests.`;
  const values=list(p.exposures).flatMap(r=>list(r.snr_by_pixel).filter(finite));
  const min=Math.min(p.weakest.snr,ref.snr),max=Math.max(p.strongest.snr,ref.snr);
  const padding=Math.max(.06,(max-min)*.05);
  const bins=52, counts=Array(bins).fill(0);
  const norm=v=>(v-min+padding)/(max-min+2*padding);
  const x=v=>12+norm(v)*312;
  for (const v of values) counts[Math.min(bins-1,Math.max(0,Math.floor(norm(v)*bins)))]++;
  const top=Math.log1p(Math.max(...counts));
  const plot=values.length===p.n_tests && top>0 ? `<svg class="pixel-distribution" viewBox="0 0 336 78" role="img" aria-label="${h(detail)} Range ${number(min)} to ${number(max)}. Bar height is log one plus count.">
    ${counts.map((v,i)=>v?`<rect x="${12+i*6}" y="${52-29*Math.log1p(v)/top}" width="5" height="${29*Math.log1p(v)/top}"><title>${v} omission${v===1?"":"s"}</title></rect>`:"").join("")}
    ${norm(3)>=0&&norm(3)<=1?`<path d="M${x(3)} 17V56" stroke-dasharray="2 2" class="pixel-threshold"><title>S/N 3</title></path>
        <text class="threshold-label" x="${Math.max(20,Math.min(316,x(3)))}" y="10" text-anchor="middle">S/N 3</text>`:""}
    <path d="M${x(ref.snr)} 17V56" class="pixel-ref"/><circle cx="${x(q.snr)}" cy="18" r="4"/>
    <text x="12" y="70">${number(min,2)}</text><text x="168" y="70" text-anchor="middle">Combined S/N</text>
    <text x="324" y="70" text-anchor="end">${number(max,2)}</text></svg>`:"";
  const row=(name,s)=>[name,`${number(s.flux_ujy,2)} ± ${number(s.sigma_ujy,2)}`,number(s.snr,3),
    `${number(s.chi2,2)} / ${s.dof}`,number(s.inflation,2)+"×"];
  const comparison=table(["Local fits","Mean ± error (µJy)","S/N","χ² / dof","Error scale"],[row("All pixels",ref),row("One omitted",q)]);
  return `<section class="pixel-summary"><h4>Remove one pixel at a time</h4>
    ${p.coverage!=="COMPLETE"?para("Partial coverage. Some images contain only the largest recorded flux shift."):""}
    <p>${h(detail)}</p>${plot}
    <p class="pixel-transition"><span>All pixels ${number(ref.snr,2)}</span><b>Omitted ${number(q.snr,2)}</b></p>
    ${comparison}
    <p>${button("repeat-inspect",q.obs_id,q.obs_id,"Inspect the exposure","text-button")} · local change ${number(q.shift_sigma)}σ · ${number(100*q.information_loss,1)}% of local flux information lost.</p>
    ${details("Weights and pixel counts",
      para("The reference uses each local fit’s own error. For each omission the visit weights and uncertainty from the scatter are recomputed. Off-position scales stay fixed. These tests share pixels. Bar height uses log(1 + count).")+
      table(["Exposure","Tested","Lowest combined S/N","Max shift","Max information loss"],list(p.exposures).map(r=>[
        button("repeat-inspect",r.obs_id,r.obs_id,"Inspect the exposure","text-button"),r.n_tests,number(r.weakest?.snr),
        r.largest_shift?number(r.largest_shift.shift_sigma)+"σ":"—",r.largest_loss?number(100*r.largest_loss.information_loss,1)+"%":"—"])))}
  </section>`;
}

export function repeatDetail(state,model) {
  const b=model.band;
  const report=state.doc?.analyses?.variability?.signed_repeats;
  const surveys=state.doc?.investigation_id && state.doc.data_origin!=="SYNTHETIC" ?
    action("Inspect other surveys","surveys","","Check identity, neighbouring sources and independent visits"):"";
  if (!b) return empty(report?`${report.n_single_epoch_or_unmatched} readings lack a matching epoch. Look for additional visits at the same wavelength or inspect a different survey.` :
    "Open a recent image investigation or recheck saved measurements to search for repeated wavelengths.") +
    stack([action("Inspect wavelength by visit","chart","cadence"),surveys].filter(Boolean));
  if (model.omitted.filtered) return para("A filter hides some visits. Clear filters to inspect all inputs and the combined result.");
  const e=model.mean, rows=b.rows;
  const omitted=e ? table(["Omitted epoch","Remaining mean (µJy)","S/N","Local S/N"],e.omitted.map(v=>{
    const first=rows.find(r=>r.epoch_index===v.without_epoch);
    return [button("repeat-inspect",first.obs_id,formatEpoch(first.mjd).split(" · ")[0],"Inspect omitted exposure","text-button"),
      `${number(v.flux_ujy)} ± ${number(v.sigma_ujy)}`,number(v.snr),number(v.alternate_snr)];
  })):"";
  const readings=table(["Visit","λ (µm)","Signed (µJy)","Weight","Notes"],rows.map((r,i)=>[
    button("repeat-inspect",r.obs_id,r.obs_id,formatEpoch(r.mjd),"text-button"),
    number(r.wavelength_um,5),`${number(r.flux_ujy)} ± ${number(r.formal_sigma_ujy)}`,
    e?number(e.observation_weights[i]*100,1)+"%":"—",
    h([...list(r.held),...list(r.flags)].map(label).join(", ") || (r.individual_limit?"Single-visit limit":"—"))]));
  const metadata=facts([["Release",b.release],["Pipeline",b.pipeline_version],["Wavelength source",b.wavelength_source],
    ["Maximum span",number(b.allowed_span_um,6)+" µm"],["Actual span",number(b.span_um,6)+" µm"],
    ["Epoch split","Gaps over "+number(report.epoch_gap_days,2)+" d"],["Band",b.band_id],
    ["Nearest pair",b.pair?.a+" · "+b.pair?.b],["Separation",number(b.pair?.separation_bandwidths,4)+" bandwidths"],
    ["Method",report.method]]);
  return `<div class="repeat-detail">${list(b.reasons).slice(1).map(para).join("")}
    ${e?`${pixelSummary(b)}<div class="repeat-diagnostics"><div><h4>Remove one epoch</h4>${omitted}</div>${ring(b)}</div>
      ${facts([["Local fit",e.alternate?`${number(e.alternate.flux_ujy)} ± ${number(e.alternate.sigma_ujy)} µJy`:"Unavailable"],
        ["χ² · dof",number(e.chi2)+" · "+e.dof],["Uncertainty factor",number(e.inflation,3)+"×"],
        ["Same-image stars",b.field_check?.status==="COMPLETED"?b.field_check.n_series+" · scale "+number(e.field_scale,2):b.field_check?.reason]])}`:""}
    ${details("Observations, weights and processing",readings+metadata+para(report.assumptions))}
    ${para(report.scope)}${surveys?stack([surveys]):""}
  </div>`;
}
