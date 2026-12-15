import { companion } from "./linked-window.js";
import { contrastTool } from "./contrast-tool.js";
import { belongsToView, drawPeaks, startingImage } from "./peak-map.js";
import { peakDock, peakPreview, peakReadout, peakTable, offsetId, when } from "./peak-view.js";
import { describe } from "./api.js";
import { action, empty, finite, h, list, number, para, stack } from "./records.js";
import { PATTERNS } from "./state.js";

export function peakTool({state,sky,native,client,root,dialog,openDialog,dialogContent,submit,matches,
    stop,play,inspect,begin,advance,refresh,syncUrl,announce,notice,download}) {
  let seq=0, preview=null, filter="all", stamp="", lastTable="", inline=null;
  const child=companion({title:"Blind peak review",className:"peak-window",width:1140,height:830,
    mount({root,sheet}){
      root.classList.add("peak-table");
      root.addEventListener("click",controls);
      root.ownerDocument.addEventListener("keydown",event=>{
        if (event.key==="Escape" && active() && state.playing) stop("by you");
      });
      // A newly created document can render once before its stylesheet has loaded.
      sheet.addEventListener("load",()=>renderWindow(true),{once:true});
      lastTable="";
    }});
  const active=()=>state.peakFocus;
  const signal=contrastTool({active,playing:()=>!!state.playing,client,dialog,openDialog,download,
    point:(id,x,y)=>native.point(id,x,y,undefined,"signal"),clearPoint:()=>native.clearProbe("signal"),
    route(name,value) {
      const ctx=active();
      if (!ctx) return;
      if (name==="pause") return stop("by you");
      if (name==="select") {
        const next=value==="target"?null:Number(value);
        if (next!==ctx.offset) pick(next===null?ctx.offset:next);
        return;
      }
      command(name);
    }});

  function close() {
    seq++;
    preview=null;
    if (dialog.open && ["peak-loading","peak-preview"].includes(dialog.dataset.kind)) dialog.close();
    if (!active()) return;
    signal.disconnect();
    state.peakFocus=null;
    root.hidden=true;
    stamp=""; lastTable="";
    stop(); sky.requestDraw();
    if (child.current()) child.current().root.innerHTML=empty("Open a saved peak search on the sky to reconnect this table.");
    if (inline && dialog.open && inline.isConnected) dialog.close();
    inline=null;
  }

  function centre(full=false) {
    const ctx=active(), row=ctx.rows[ctx.index];
    if (!finite(row.ra_deg) || !finite(row.dec_deg)) return;
    const g=sky.geometry(), ratio=Math.max(1,(g.right-g.left)/Math.max(1,g.bottom-g.top));
    const span=ctx.wide ? .134*ratio : Math.max(.014,(row.radius_arcsec||6)*8/3600)*ratio;
    sky.setView(row.ra_deg,row.dec_deg,full?span:sky.view.span);
  }

  function locate(i,initial=false) {
    const ctx=active();
    if (!ctx || !Number.isInteger(i) || i<0 || i>=ctx.rows.length) return;
    ctx.index=i;
    const row=ctx.rows[i];
    if (!initial || !ctx.preserveCamera) centre(initial);
    inspect(row.obs_id,true);
    if (active()&&!state.playing) announce(when(row)+" · "+peakReadout(ctx));
  }

  async function open(id,{restore=false,offset=null,wide=false,camera=null}={}) {
    if (!PATTERNS.run.test(id)) return;
    close();
    const token=++seq, gen=state.gen;
    const task=restore?null:openDialog("Blind peak search",empty("Checking the exposure and position records…"),"peak-loading");
    try {
      const data=await client.get(`/runs/${id}/peak-map`,{params:{forecast:1}});
      if (token!==seq || gen!==state.gen || !restore && (!dialog.open || dialog.dataset.kind!=="peak-loading")) return;
      if (!belongsToView(data,state,id)) throw new Error("These peaks belong to another image set. Open the original version or run a new search.");
      const rows=data.comparison.rows.filter(r=>matches(r));
      if (!rows.length) throw new Error("All searched images are hidden. Clear the display filters and reopen the search.");
      const selected=state.selection?.kind==="observation"?state.selection.id:null;
      if (restore && selected && !rows.some(r=>r.obs_id===selected)) throw new Error("The selected image is outside this search or hidden by the current filters.");
      const index=startingImage(rows,selected);
      if (!restore) {state.returnFocus=sky.canvas; dialog.close();}
      begin();
      filter="all";
      const study=state.doc.investigation_id ? state.doc : null;
      state.peakFocus={data,rows,index,offset,wide:wide||offset!==null,preserveCamera:camera,study};
      if (!restore) syncUrl(true);
      locate(index,true);
      sky.canvas.focus({preventScroll:true});
    } catch(error) {
      if (token!==seq || gen!==state.gen) return;
      const message=error.kind ? describe(error).message : error.message;
      if (restore) notice(message,"error");
      else dialogContent(task,empty(message,true));
    }
  }

  function pick(id) {
    const ctx=active(), i=Number(id);
    if (!ctx || !Number.isInteger(i) || i<0 || i>=24) return;
    stop();
    ctx.offset=ctx.offset===i?null:i;
    if (!ctx.wide) {ctx.wide=true;centre(true);}
    syncUrl(false); sync(); sky.requestDraw();
    announce(ctx.offset===null?"Expected position":offsetId(i)+" · "+peakReadout(ctx));
  }

  function renderWindow(force=false) {
    const ctx=active(), win=child.current();
    if (!ctx) return;
    const targets=[win?.root,inline?.isConnected && dialog.open?inline:null].filter(Boolean);
    if (!targets.length) return;
    const key=stamp+"|"+filter;
    if (!force && key===lastTable) return;
    lastTable=key;
    const html=peakTable(ctx,filter,state.playing);
    for (const target of targets) {
      const old=target.ownerDocument.activeElement;
      const focused=target.contains(old)?old.dataset:null;
      const listTop=target.querySelector(".peak-list")?.scrollTop || 0;
      const scrolls=[...target.querySelectorAll(".table-wrap,pre")].map(el=>[el.scrollLeft,el.scrollTop]);
      const saved=[...target.querySelectorAll("details[open] summary")].map(el=>el.textContent);
      target.innerHTML=html;
      for (const d of target.querySelectorAll("details")) if (saved.includes(d.querySelector("summary")?.textContent)) d.open=true;
      [...target.querySelectorAll(".table-wrap,pre")].forEach((el,i)=>{if (scrolls[i]) el.scrollTo(...scrolls[i]);});
      const rows=target.querySelector(".peak-list"), chosen=rows.querySelector('[aria-current="true"]');
      rows.scrollTop=listTop;
      if (chosen) {
        const y=chosen.offsetTop;
        const top=rows.querySelector(".forecast-columns")?.offsetHeight||0;
        if (y<rows.scrollTop+top || y+chosen.offsetHeight>rows.scrollTop+rows.clientHeight) rows.scrollTop=y-rows.clientHeight*.4;
      }
      if (focused?.peak) [...target.querySelectorAll("[data-peak]")].find(el=>el.dataset.peak===focused.peak &&
        el.dataset.group===focused.group && el.dataset.idx===focused.idx)?.focus({preventScroll:true});
    }
  }

  function showTable() {
    if (!active()) return;
    stop();
    if (!child.open()) {
      openDialog("Blind peak review",'<div class="peak-table"></div>',"peak-table");
      inline=dialog.querySelector(".peak-table");
      inline.addEventListener("click",controls);
    }
    renderWindow(true);
  }

  function sync() {
    const ctx=active();
    if (!ctx) return;
    if (state.selection?.kind!=="observation"||state.selection.id!==ctx.rows[ctx.index].obs_id) return close();
    const key=[ctx.data.run_id,ctx.index,ctx.offset,ctx.wide,!!state.playing].join("|");
    if (key===stamp) return;
    const first=!stamp;
    stamp=key;
    // Keep the range node alive for the entire drag and preserve keyboard focus.
    const fresh=document.createElement("div");
    fresh.innerHTML=peakDock(ctx,state.playing);
    if (first) root.replaceChildren(...fresh.childNodes);
    else {
      for (const el of fresh.querySelectorAll("[data-peak]")) {
        const node=root.querySelector(`[data-peak="${el.dataset.peak}"]`);
        if (el.tagName==="INPUT") {
          node.value=el.value;
          node.setAttribute("aria-valuetext",el.getAttribute("aria-valuetext"));
        } else {
          node.textContent=el.textContent;
          node.title=el.title; node.setAttribute("aria-label",el.getAttribute("aria-label"));
        }
        node.disabled=el.disabled;
      }
      for (const sel of [".peak-seek output",".peak-caption span",".peak-reading"]) root.querySelector(sel).replaceWith(fresh.querySelector(sel));
    }
    root.hidden=false;
    renderWindow();
    signal.sync();
  }

  function controls(e) {
    const el=e.target.closest("[data-peak]"),ctx=active();
    if (!ctx || !el) return;
    const {peak,idx,group}=el.dataset;
    return command(peak,idx,group,el.ownerDocument.defaultView);
  }

  function command(peak,idx,group,initiator) {
    const ctx=active();
    if (!ctx) return;
    if (peak==="signal" || peak==="trial") {
      stop();
      if (peak==="trial" && ctx.offset!==null) pick(ctx.offset);
      return signal.show(peak==="trial",initiator);
    }
    if (peak==="play") return play();
    if (peak==="group") {filter=group; return renderWindow();}
    if (peak==="scrub") return;
    if (peak==="table") return showTable();
    if (peak==="export") return download(JSON.stringify(ctx.data,null,2),ctx.data.run_id+"-peak-map.json","application/json");
    if (peak==="offset") return pick(idx);
    stop();
    if (["measure","surveys","validate","followup","original"].includes(peak)) {
      const req=ctx.data.request,obs=ctx.rows[ctx.index].obs_id;
      const bands=list(ctx.study?.analyses?.variability?.signed_repeats?.bands);
      const band=req.band_id || bands.find(b=>list(b.rows).some(r=>r.obs_id===obs))?.band_id;
      close(); syncUrl(false);
      window.focus();
      if (peak==="validate") return prepare(req.band_id,true);
      return advance(peak,req.version,band);
    }
    if (peak==="row") return locate(Number(idx));
    if (peak==="prev" || peak==="next") return locate(ctx.index+(peak==="prev"?-1:1));
    if (peak==="zoom") {
      ctx.wide=!ctx.wide; ctx.offset=null;
      centre(true); syncUrl(false); sync();
    }
    if (peak==="close" || peak==="inspect") {
      close(); syncUrl(false);
      if (peak==="inspect") return inspect(ctx.rows[ctx.index].obs_id,false);
      refresh(); sky.canvas.focus({preventScroll:true});
    }
  }

  async function prepare(band=null,validate=false) {
    const version=state.doc?.investigation_id, gen=state.gen;
    if (!version) return;
    const token=++seq;
    preview=null;
    const title="Search saved images";
    const task=openDialog(title,empty("Verifying image files and instrument profiles…"),"peak-preview");
    try {
      const plan=await client.post(`/investigations/${version}/blind-search`,{preview:true,band_id:band||null,run_validation:validate});
      if (token!==seq || gen!==state.gen || plan.request?.version!==version || !dialog.open || dialog.dataset.kind!=="peak-preview") return;
      preview=plan;
      const r=list(state.doc.analyses?.variability?.signed_repeats?.bands).find(item=>item.band_id===band);
      dialogContent(task,peakPreview(plan,r?`D${r.detector} · ${number(r.minimum_um,5)}–${number(r.maximum_um,5)} µm`:""));
      const box=dialog.querySelector("[data-peak-validation]");
      if (box) {
        box.onchange=()=>prepare(band,box.checked);
        box.focus({preventScroll:true});
      }
    } catch(error) {
      if (token===seq && gen===state.gen) dialogContent(task,empty(describe(error).message,true));
    }
  }

  function start(hash) {
    if (!preview?.available || !dialog.open || dialog.dataset.kind!=="peak-preview") return;
    const {version,band_id,run_validation,source_hash}=preview.request;
    if (version!==state.doc?.investigation_id || hash!==source_hash) return;
    preview=null;
    return submit(`/investigations/${version}/blind-search`,{band_id,run_validation,source_hash},
      "Blind peaks · "+(state.doc.target?.name||version)+(band_id?" · "+band_id:""));
  }

  function solar(id,confirm=false) {
    if (!PATTERNS.run.test(id)||state.doc?.run_id!==id) return;
    if (confirm) return submit(`/runs/${id}/ephemerides`,{},"Solar System positions · "+id);
    const queries=list(state.doc.context?.small_bodies?.queries);
    const n=queries.filter(q=>q.status!=="COMPLETED" && q.params && Object.keys(q.params).length).length;
    openDialog("Check Solar System positions",`<h3>${h(n)} missing checks</h3>${para("Send observation times, field coordinates and spacecraft positions to NASA JPL. Images and notes stay on this computer.")}
     ${para("The worker checks one field at a time, then saves the interpretation separately. This can take several minutes.")}
     ${stack([action("Request predictions from JPL","peak-solar-confirm",id)])}`,"peak-solar");
  }
  root.addEventListener("input",event=>{
    if (event.target.dataset.peak==="scrub") {stop();locate(Number(event.target.value));}
  });
  root.addEventListener("click",controls);
  sky.peakLayer=(map,g)=>drawPeaks(map,g,active());
  return {active,open,prepare,start,solar,close,locate,sync,pick,showTable};
}
