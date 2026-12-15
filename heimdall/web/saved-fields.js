// The observations and the blind result have different identifiers and
// conclusions. Group them for navigation without merging their measurements.
import { details, empty, finite, h, label, list, number } from "./records.js";
import { directoryMatch } from "./directory.js";
import { PATTERNS } from "./state.js";

export function fieldName(version,targets) {
  const id=version.split(":")[1];
  const name=list(targets).find(t=>t.target_id===id)?.name;
  const pos=id?.match(/^COORD-([\d.]+)([+-][\d.]+)$/);
  return pos ? `RA ${pos[1]}° · Dec ${pos[2]}°` : name||id;
}

const region=r=>r.region?.length===3 && r.region.every(finite)?
  `${number(r.region[0],5)}°, ${number(r.region[1],5)}° · r ${number(r.region[2],4)}°`:"";

export function savedStudies(state) {
  const groups=new Map();
  for (const r of list(state.runs)) {
    if (!PATTERNS.version.test(r.replay?.version) || !PATTERNS.run.test(r.run_id)) continue;
    const id=r.replay.version, origin=r.data_origin, key=id+"|"+origin;
    if (!groups.has(key)) groups.set(key,{id,origin,name:fieldName(id,state.targets),runs:[]});
    groups.get(key).runs.push(r);
  }
  for (const s of groups.values()) {
    // Newest complete full-field result first. A recent band-only search
    // must never silently replace the reference for the whole field.
    s.best=s.runs.find(r=>!r.replay.band_id && r.status?.execution==="COMPLETED") ||
      s.runs.find(r=>!r.replay.band_id) || s.runs[0];
    s.position=region(s.best);
    const c=s.best.peak_counts;
    const count=c?(c.n_searchable?`${c.n_nearby}/${c.n_searchable} searchable images with peaks`:`${c.n_requested} images excluded`):"Saved search";
    s.summary=[s.best.replay.band_id,count,s.best.n_controls?"Recovery tests":"",s.best.status?.execution==="PARTIAL"?"Partial result":""].filter(Boolean).join(" · ");
  }
  return [...groups.values()];
}

function runLink(r,selected) {
  const sub=[r.replay?(r.replay.band_id||"All images"):region(r),r.n_controls?`${r.n_controls} controls`:"",
    `${r.n_candidates??0} field candidates`,label(r.data_origin)].filter(Boolean).join(" · ");
  return `<button type="button" class="library-item" data-action="run" data-id="${h(r.run_id)}" aria-current="${r.run_id===selected}">
    <strong>${h(r.replay?r.run_id:region(r)||r.run_id)}</strong><small>${h(sub)}</small>${!r.replay && region(r)?`<small>${h(r.run_id)}</small>`:""}</button>`;
}

export function savedFieldList(state,query="") {
  const selected=state.doc?.run_id,version=state.doc?.investigation_id;
  const choices=savedStudies(state);
  const grouped=new Set(choices.flatMap(s=>s.runs.map(r=>r.run_id)));
  const html=[];
  for (const s of choices) {
    const {id,origin,name,runs,best}=s;
    if (!directoryMatch(query,id,name,s.position,s.summary,origin,...runs.flatMap(r=>[r.run_id,r.replay.band_id]))) continue;
    const badge=origin==="REAL"?"":`<strong class="synthetic-flag">${h(origin)} · simulation</strong>`;
    const sub=`${s.summary} · ${best.created_at?.slice(0,10)||id}`;
    html.push(`<section class="saved-study">
      <button class="library-item" type="button" data-action="version" data-id="${h(id)}" aria-current="${version===id}">
        ${badge}<strong>${h(name)}</strong><small>${h(sub)}</small></button>
      <div class="study-actions"><button type="button" data-action="study-peaks" data-id="${h(best.run_id)}" aria-label="Trace peaks for ${h(name)}">Trace on sky</button>
      ${details(`${runs.length} search${runs.length===1?"":"es"}`,
        `<p class="compact">${h(id)}</p>`+runs.map(r=>runLink(r,selected)).join(""))}</div></section>`);
  }
  for (const r of list(state.runs)) {
    if (grouped.has(r.run_id) || !directoryMatch(query,r.run_id,region(r),r.data_origin)) continue;
    html.push(runLink(r,selected));
  }
  return html.join("") || empty(state.runs?.length?"No fields match this filter.":"No saved field runs. Open an investigation to search its saved images.");
}
