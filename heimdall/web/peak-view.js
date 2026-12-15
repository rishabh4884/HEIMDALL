// Projections of the recorded peak search. Display filters never change the experiment.
import { action, details, facts, finite, h, json, label, list, number, para, stack, table } from "./records.js";
import { formatEpoch } from "./timeline.js";
import { recoveryReview } from "./field-controls.js";
import { fieldName, savedStudies } from "./saved-fields.js";
import { previewCell, previewFor, previewLabel, previewPanel } from "./recovery-preview.js";

export const peakNames = {
  NEARBY:"Nearby peak", MULTIPLE:"Multiple peaks", REJECTED_ONLY:"Rejected peak", NO_PEAK:"No accepted peak",
  NO_PREDICTION:"Missing position", OUTSIDE_IMAGE:"Outside image", MASK_OR_EDGE:"Masked or at edge",
  NO_BLIND_SEARCH:"Search unavailable", POSITION_UNCERTAIN:"Position too uncertain", SATURATED:"Saturation risk",
  PROJECTION:"Position outside projection", UNMEASURED:"Position unmeasured", PASSBAND:"Different passband",
};
export const peakState = r => r.excluded || r.state;
export const peakName = r => peakNames[peakState(r)] || label(peakState(r));
export const offsetId = index => "S"+String(index+1).padStart(2,"0");
const grade = d => d?.grade ? "Grade "+d.grade : "No grade";
export const chosenPeak = r => r.accepted?.[0] || r.rejected?.[0];
export const when = r => formatEpoch(r.mjd).split(" · ").at(-1);
export const wave = r => [r.detector && "D"+r.detector,finite(r.wavelength_um) && number(r.wavelength_um,5)+" µm"].filter(Boolean).join(" · ");
const reasonText = {
  LOW_SNR:"Low signal-to-noise ratio", MASKED_FRACTION_EXCEEDS_LIMIT:"Too much of the fit was masked",
  SATURATED:"Saturation risk", PSF_FIT_FAILED:"Profile fit failed", POOR_FIT:"Poor profile fit",
};
export const peakReasons = p => list(p?.reasons).map(v=>reasonText[v]||label(v)).join(" · ");

export function headline(c) {
  if (!c?.n_searchable) return "No position passed the coverage checks";
  if (!c.n_nearby) return `No accepted peak in ${c.n_searchable} searchable ${c.n_searchable===1?"image":"images"}`;
  return `Peaks in ${c.n_nearby} of ${c.n_searchable} searchable images`;
}

export function interpret(c) {
  if (!c.n_searchable) return c.excluded?.SATURATED===c.n_requested ?
    "All images risk saturation. Check measurements at other wavelengths for usable, unsaturated visits." :
    "Check the exclusions before drawing a conclusion about brightness.";
  if (!c.n_nearby) return c.n_rejected_only ?
    "Inspect the rejected fits. A quality cut can remove a real peak." :
    "Faint light can fall below a single-image threshold. Check the signed measurements and recovery tests.";
  if (c.n_multiple) return "Several peaks lie inside at least one search radius. Check each possible source.";
  if (c.n_hit_epochs<2) return "Only one epoch contains a peak. Check the other visits at comparable wavelengths.";
  if (c.grades?.C===c.n_nearby) return "Every nearby peak is grade C. Check its uncertainty, separation and neighbours before linking the visits.";
  return "A nearby peak can belong to another source. Inspect the separations and nearby paths before assigning an identity.";
}

export function counts(c) {
  return [c.n_epochs ? `${c.n_hit_epochs}/${c.n_epochs} epochs` : "", c.n_rejected_only ? `${c.n_rejected_only} rejected only` : "",
    c.n_requested>c.n_searchable ? `${c.n_requested-c.n_searchable} excluded` : ""].filter(Boolean).join(" · ");
}

export function availableRuns(state, bandId=null) {
  const runs=list(state.runs).filter(r=>r.replay?.version && r.replay.version===state.doc?.investigation_id &&
    (r.replay.band_id || null)===bandId && r.data_origin===state.doc.data_origin);
  return runs.sort((a,b)=>Number(b.status?.execution==="COMPLETED")-Number(a.status?.execution==="COMPLETED"));
}

export function peakEntry(state) {
  const doc=state.doc||{};
  if (!doc.investigation_id || !list(doc.products).some(p=>p.sha256) || !list(doc.measurements).length ||
      doc.discovery?.source_id==="local-fits") return "";
  const stored=availableRuns(state)[0];
  if (!stored) {
    const related=savedStudies(state).find(s=>s.id!==doc.investigation_id && s.origin===doc.data_origin &&
      s.id.split(":")[1]===doc.target?.target_id && !s.best.replay.band_id);
    return stack([action("Search saved images","peak-preview","",
      "Find peaks without supplying a target position, then compare with the predicted path."),
      ...(related?[action("Open another study of this target","version",related.id,related.summary)]:[])]);
  }
  const c=stored.peak_counts;
  return `<section class="peak-entry" aria-label="Saved blind search">${stack([action("Blind peaks · Show on sky","peak-open",stored.run_id,
      c?headline(c):"Inspect the exposures and nearby paths")])}
    <button type="button" class="text-button" data-action="peak-preview" data-id="">Search settings &amp; controls</button></section>`;
}

export function peakPreview(plan, name) {
  const req=plan.request, missing=list(plan.missing), band=req.band_id;
  const title=band ? `${plan.n_images} exposures in ${name||band}` : `All ${plan.n_images} saved images`;
  const checked=req.run_validation;
  return `<div class="peak-preview"><h3>${h(title)}</h3>
    <p>Find peaks across the field first. Then compare their positions with the predicted path and 24 offset paths.</p>
    ${facts([["Detectors",plan.detectors.map(i=>"D"+i).join(" · ")],["Image files",missing.length ? "Check required" : "SHA-256 verified"],
      ["Recorded PSF files",plan.n_calibrations],["Data",label(plan.data_origin)]])}
    ${list(plan.no_recorded_psf).length ? para(`No separate profile recorded for ${plan.no_recorded_psf.map(i=>"D"+i).join(", ")}. Check the profile used in each image.`) : ""}
    ${missing.length?`<p class="notice">Restore these exact files or acquire a new version. A partial set would change the test.</p>
      ${table(["Input","Problem"],missing.map(m=>[h(m.id),h(label(m.reason))]))}`:""}
    <label class="peak-option"><input data-peak-validation type="checkbox" ${checked?"checked":""}>Include field controls</label>
    ${para("Inject artificial sources to test recovery and search inverted images for negative peaks. This takes longer.")}
    ${plan.prior?stack([action("Show saved result on sky","peak-open",plan.prior.run_id,plan.prior.run_id)]) :
      !missing.length ? `<button class="peak-primary" type="button" data-action="peak-start" data-id="${h(req.source_hash)}">Search ${plan.n_images} images${checked?" with controls":""}</button>`:""}
    ${para("The original measurements stay intact. The search uses verified local files and cached catalogue data.")}
    ${details("Inputs and version",facts([["Investigation",req.version],["Band",band],["Method",req.method],["Source hash",req.source_hash]])+
      table(["Exposure"],plan.obs_ids.map(id=>[h(id)])))}</div>`;
}

export function peakRunSummary(doc) {
  const c=doc.replay?.comparison, req=doc.replay?.request;
  if (!c || !req) return "";
  const sb=doc.context?.small_bodies, queries=list(sb?.queries);
  const incomplete=queries.filter(q=>q.status!=="COMPLETED");
  const retryable=incomplete.filter(q=>q.params && Object.keys(q.params).length);
  const qLabel=queries.length ? `${queries.length-incomplete.length}/${queries.length} JPL checks completed · ${list(sb.matches).length} positional matches` :
    "No candidate-specific Solar System queries in this run.";
  return `<section class="peak-result"><h3>Blind peak search</h3><strong>${h(headline(c))}</strong>
    ${para(counts(c))}${miniStrip(c.rows)}
    ${stack([action("Trace peaks on sky","peak-open",doc.run_id,"Step through the same images and inspect nearby sky paths"),
      action("Original measurements","version",req.version,req.band_id || req.version)])}
    ${para(interpret(c))}${para(qLabel)}
    ${retryable.length ? stack([action("Check missing JPL positions…","peak-solar",doc.run_id,
      `${retryable.length} exposures with usable observer geometry`)]) : ""}
    ${queries.length ? details("Solar System predictions & coverage",solarTable(queries)+json(sb)):""}
    ${details("Search method and limits",para(c.gate)+para(c.scope)+para(c.controls.scope)+facts([["Fingerprint",req.source_hash]]))}</section>`;
}

function solarTable(queries) {
  return table(["Exposure","JPL status","Predicted"],queries.map(q=>[h(q.obs_id),h(label(q.status)),q.status==="COMPLETED"?number(q.n_predicted,0):"—"]));
}

const palette = {NEARBY:"#beb3ff",MULTIPLE:"#9dccff",REJECTED_ONLY:"#f3a3d4",NO_PEAK:"#8491b6"};
export const peakColour = row => palette[peakState(row)]||"#767e91";
function miniStrip(rows) {
  return `<div class="peak-strip" aria-hidden="true">${list(rows).map((r,i)=>
    `<i data-state="${h(peakState(r))}" class="${i&&r.epoch_index!==rows[i-1].epoch_index?"gap":""}"></i>`).join("")}</div>`;
}

export function rowSummary(row) {
  const p=chosenPeak(row);
  if (p) return [peakName(row),number(p.separation_arcsec,2)+"″",finite(p.snr)&&number(p.snr,2)+"σ",grade(p),peakReasons(p)].filter(Boolean).join(" · ");
  if (row.excluded) return [peakName(row),...list(row.exclusion_detail).map(label)].join(" · ");
  return peakName(row)+(finite(row.threshold_sigma)?` at ${number(row.threshold_sigma)}σ`:"");
}

export function peakReadout(ctx) {
  const row=ctx.rows[ctx.index],p=chosenPeak(row);
  const pos=ctx.offset===null?null:row.controls?.find(c=>c.index===ctx.offset);
  if (!pos) return (ctx.offset===null?"":offsetId(ctx.offset)+" unavailable · ")+rowSummary(row);
  const match=ctx.data.comparison.controls.offsets.find(o=>o.index===ctx.offset);
  const high=pos.excluded?peakName(pos):pos.n_peaks?`${pos.n_peaks} nearby · ${number(pos.nearest?.separation_arcsec)}″`:"No peak";
  return [offsetId(ctx.offset),high,match?`Shared epochs · target ${match.target_epochs} / ${match.n_epochs} · here ${match.offset_epochs} / ${match.n_epochs}`:"",
    !p && row.excluded ? peakName(row):""].filter(Boolean).join(" · ");
}

const control=(name,title,content,extra="")=>`<button type="button" data-peak="${name}" title="${h(title)}" aria-label="${h(title)}" ${extra}>${content}</button>`;
const countLink=(group,content)=>`<button type="button" data-peak="group" data-group="${group}">${h(content)}</button>`;

export function peakDock(ctx,playing) {
  const c=ctx.data.comparison,n=ctx.rows.length,i=ctx.index,row=ctx.rows[i];
  return `<header><strong>Blind peaks</strong><span>${c.n_searchable ? `${c.n_nearby} / ${c.n_searchable} images` : "No usable centres"}</span>
    ${control("zoom",ctx.wide?"Centre on the expected position":"Show nearby comparison paths",ctx.wide?"Centre":"Offsets")}
    ${control("table","Open the linked exposure table and sky controls","Table ↗")}
    ${control("close","Close blind peak display","×")}</header>
    <div class="peak-seek">${control("prev","Previous exposure","←",i===0?"disabled":"")}
      ${control("play",playing?"Pause exposures":"Play exposures",playing?"Pause":"Play",n<2?"disabled":"")}
      ${control("next","Next exposure","→",i===n-1?"disabled":"")}
      <div class="peak-slider">${miniStrip(ctx.rows)}<input type="range" min="0" max="${n-1}" step="1" value="${i}" data-peak="scrub"
        aria-label="Exposure in time order" aria-valuetext="${h(when(row)+" · "+rowSummary(row))}"></div>
      <output>${i+1} / ${n}</output></div>
    <div class="peak-caption"><span>${h(when(row))} · ${h(wave(row))}</span>
      ${control("signal","Signal test · "+(previewLabel(ctx.data,row)||"Test a simulated point source at this position"),"Signal test ↗")}
      ${control("inspect","Open this exposure and its measurements","Inspect")}</div>
    <output class="peak-reading" aria-live="${playing?"off":"polite"}" data-state="${h(peakState(row))}">${h(peakReadout(ctx))}</output>
    ${n!==c.n_requested ? `<small>Showing ${n} of ${c.n_requested} images. Counts use the full search.</small>`:""}`;
}

function peakDetail(row,data) {
  const peaks=[...list(row.accepted),...list(row.rejected)];
  const values=peaks.map(p=>[h(p.det_id),list(row.rejected).includes(p)?"Rejected":"Accepted",h(p.grade||"—"),
    number(p.separation_arcsec,3),number(p.east_arcsec,3),number(p.north_arcsec,3),number(p.snr_peak),number(p.snr),
    number(p.flux_ujy),number(p.flux_sigma_ujy),number(p.chi2_red),number(finite(p.masked_fraction)?100*p.masked_fraction:null,1),h(peakReasons(p)||"—")]);
  return `<section data-peak-detail><h3>${h(row.obs_id)}</h3><p>${h(when(row))} · ${h(wave(row))} · ${h(rowSummary(row))}</p>
    ${facts([["Expected RA, Dec",finite(row.ra_deg)&&finite(row.dec_deg)?`${number(row.ra_deg,8)}°, ${number(row.dec_deg,8)}°`:"—"],
      ["Search radius",finite(row.radius_arcsec)?number(row.radius_arcsec,3)+"″":"—"],
      ["Field peaks",row.n_field_peaks],["PSF",row.psf?.source]])}
    ${values.length?table(["Peak","Cut","Grade","Sep ″","E ″","N ″","Peak σ","Fit σ","Flux µJy","Error µJy","χ²ν","Mask %","Quality"],values):""}
    ${recoveryReview(data,row.obs_id)}
    ${details("Recorded values for this image",json(row))}</section>`;
}

function skyChart(ctx) {
  const sky=ctx.data.comparison.controls;
  if (!sky.offsets.length) return para("No nearby path shares searchable, wavelength-compatible images with this position.");
  const columns=sky.offsets.map(p=>{
    const height=n=>100*n/Math.max(1,p.n_epochs);
    const description=`${offsetId(p.index)} · ${p.n_shared} images · ${p.n_epochs} shared epochs · target ${p.target_epochs} · offset ${p.offset_epochs}`;
    return `<button data-peak="offset" data-idx="${p.index}" aria-pressed="${p.index===ctx.offset}" title="${h(description)}" aria-label="${h(description)}">
      <svg aria-hidden="true" viewBox="0 0 14 100" preserveAspectRatio="none">
        <rect x="1" y="${100-height(p.target_epochs)}" width="5" height="${height(p.target_epochs)}" fill="#b9a7ff"/>
        <rect x="8" y="${100-height(p.offset_epochs)}" width="5" height="${height(p.offset_epochs)}" fill="#81c6fb"/>
      </svg><small>${p.index+1}</small></button>`;
  });
  const any=sky.offsets.some(p=>p.target_epochs>0||p.offset_epochs>0);
  return `<h3>Shared epochs · ${number(sky.radius_arcsec)}″ offsets</h3><p class="peak-legend"><i></i>Target <i></i>Offset · fraction with a peak</p>
    <div class="peak-offsets">${columns.join("")}</div>
    ${para(!any ? "No accepted peaks on either path in shared images." : ctx.data.comparison.n_hit_epochs && sky.n_repeated?
      `${sky.n_equal_or_more} of ${sky.n_repeated} repeated paths matched or exceeded the target on their shared epochs.`:
      "A comparison requires a target peak and repeated shared coverage.")}
    ${para(sky.scope)}${details("Matched exposure and epoch counts",table(["Path","Images","Epochs","Target","Offset"],
      sky.offsets.map(p=>[offsetId(p.index),p.n_shared,p.n_epochs,p.target_epochs,p.offset_epochs]))) }`;
}

export function studyName(ctx) {
  return fieldName(ctx.data.request.version,[ctx.study?.target].filter(Boolean));
}

function nextSteps(ctx) {
  const {request:req,comparison:c,data_origin:origin}=ctx.data;
  if (!ctx.study) return control("original","Open the measurements used for this search","Original measurements");
  const repeats=list(ctx.study.analyses?.variability?.signed_repeats?.bands);
  const links=[];
  if (c.n_searchable) links.push(control("measure","Inspect signed fluxes, including faint and negative values",repeats.length?"Repeated bands":"Flux measurements"));
  if (c.n_searchable && !req.run_validation && c.n_nearby<c.n_searchable)
    links.push(control("validate","Preview a new search with injected sources and negative peaks","Test recovery…"));
  if (origin==="REAL" && (!c.n_searchable || c.n_hit_epochs<2))
    links.push(control("surveys","Check the same position in Gaia, 2MASS and NEOWISE","Survey history"));
  if (origin==="REAL" && (!c.n_searchable || req.run_validation))
    links.push(control("followup","Inspect available follow-up tests and costs","Follow-up tests"));
  return links.join("");
}

export function peakTable(ctx,filter="all",playing=false) {
  const c=ctx.data.comparison,req=ctx.data.request,solar=ctx.data.solar;
  const row=ctx.rows[ctx.index];
  const items=ctx.rows.map((r,i)=>({r,i,preview:previewFor(ctx.data,r)}));
  const predictions=items.some(it=>it.preview?.status==="PREVIEW");
  const groups=[["all","All"],["accepted","Accepted"],["rejected","Rejected"],["empty","No peak"],["excluded","Excluded"]];
  if (predictions) groups.push(["forecast","With forecast"]);
  const set=items.filter(({r,preview})=>filter==="all"||filter==="accepted"&&r.accepted.length||
    filter==="rejected"&&r.rejected.length||filter==="excluded"&&r.excluded||filter==="empty"&&r.state==="NO_PEAK"||
    filter==="forecast"&&preview?.status==="PREVIEW");
  return `<header><div><strong>${h(studyName(ctx))}</strong>
    <p>${h(req.band_id||"All saved images")} · ${req.run_validation?"With controls":"Blind search"}</p></div>
    ${control("play",playing?"Pause exposures":"Play exposures",playing?"Pause":"Play",ctx.rows.length<2?"disabled":"")}
    ${control("export","Export peak map as JSON","JSON ↓")}</header>
    <h2>${h(headline(c))}</h2><p>${h(counts(c))} · ${h(ctx.data.data_origin)}</p>
    ${para(interpret(c))}<div class="peak-groups peak-steps">
      ${control("signal","Test a simulated point source at this position","Signal test ↗")}${nextSteps(ctx)}</div>
    ${!set.some(item=>item.r===row)?para("Selected image outside this filter · "+when(row)+" · "+wave(row)):""}
    ${previewPanel(ctx)}
    <div class="peak-layout"><section><div class="peak-groups">
     ${groups
       .map(([id,name])=>countLink(id,name).replace("<button",`<button aria-pressed="${filter===id}"`)).join("")}
      <span>${set.length} / ${c.n_requested}</span></div>
      <div class="peak-list${predictions?" forecast-list":""}" role="group" aria-label="Search results by exposure">
      ${predictions?'<div class="forecast-columns" aria-hidden="true"><span>UTC</span><span>Band</span><span>Search</span><span>Fit S/N</span><span>Sim. 7×</span></div>':""}
      ${set.map(({r,i,preview})=>`<button type="button" data-peak="row" data-idx="${i}" aria-current="${r===row}" data-state="${h(peakState(r))}">
       <span>${h(when(r).replace(" UTC",""))}</span><span>${h(wave(r))}</span><span>${h(peakName(r))}</span><span>${finite(chosenPeak(r)?.snr)?number(chosenPeak(r).snr,2)+"σ":"—"}</span>${predictions?previewCell(preview):""}</button>`).join("")||para("No images in this group.")}
      </div><p class="compact">UTC · select a row to locate it on the sky. Filters affect the table only.</p></section>
      <section>${skyChart(ctx)}<output class="peak-reading">${h(peakReadout(ctx))}</output></section></div>
    ${peakDetail(row,ctx.data)}
    ${!ctx.data.support_hash?para("Legacy search. Its original fingerprint omits rejected fit details and recovery measurements. Repeat the search to bind them to this result."):""}
    ${details("Method, limits and astrometric checks",para(c.scope)+para(c.gate)+facts([["Version",req.version],["Search",ctx.data.run_id],["Gaia field stars",ctx.data.gaia.n_stars],
      ["Solar System checks",solar.n_requested?`${solar.n_completed} / ${solar.n_requested} completed`:"No candidate queries"],
      ["Field candidates",ctx.data.n_candidates],["Context hash",ctx.data.context_hash],["Source hash",req.source_hash],
      ["Supporting measurements",ctx.data.support_hash],["Map hash",ctx.data.map_hash]])+solarTable(solar.queries))}`;
}
