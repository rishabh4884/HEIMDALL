import { companion } from "./linked-window.js";
import { describe } from "./api.js";
import { empty } from "./records.js";
import { cellText, moveCell, probeCell, sameExperiment, selectedSite, shell, signalView, updateSignal } from "./contrast-view.js";

export function contrastTool({active,playing,client,dialog,openDialog,download,route,point,clearPoint}) {
  const opts={cell:24,level:3,mode:"field"};
  let inline=null, timer=null, sweep=null, request=0, current="", data=null;
  const child=companion({title:"Signal test",className:"signal-window",width:975,height:840,
    mount:({root})=>bind(root),dispose:()=>{if (!inline?.isConnected) cancel();}});
  function root() {
    return inline?.isConnected && dialog.open && dialog.dataset.kind==="signal-test" ? inline : child.current()?.root;
  }
  function pause() {
    clearInterval(sweep); sweep=null;
    const button=root()?.querySelector("[data-signal=play]");
    if (button) {button.textContent="Sweep flux"; button.setAttribute("aria-pressed","false");}
  }
  function cancel() {
    pause(); request++; clearTimeout(timer); clearPoint();
    current=""; data=null;
  }
  function disconnect() {
    cancel();
    if (inline===root() && dialog.open) dialog.close();
    inline=null;
    if (root()) root().innerHTML=empty("Select another saved blind search to reconnect this signal test.");
  }
  function show(trial=false,initiator=window) {
    if (!active()) return;
    if (trial) {opts.mode="field";opts.level=3;}
    if (!child.open(initiator)) {
      if (initiator!==window) window.focus();
      openDialog("Signal test",'<div class="signal-review"></div>',"signal-test");
      inline=dialog.querySelector(".signal-review");
      bind(inline);
    } else if (inline?.isConnected && dialog.open && dialog.dataset.kind==="signal-test") {
      dialog.close();
      inline=null;
    }
    sync(true);
  }
  function safeSite() {
    if (!active() || playing() || !data || !sameExperiment(active(),data)) return;
    const site=selectedSite(data,active().offset);
    if (site?.patch) return site;
  }
  function move(k) {
    const s=safeSite(), el=root();
    if (!el || !s || k<0 || k>=49) return;
    opts.cell=k;
    const pixel=probeCell(s,opts.mode,data.fluxes_ujy[opts.level-1]||0,k);
    for (const p of el.querySelectorAll("[data-probe]")) {
      p.setAttribute("x",k%7*32+1); p.setAttribute("y",(6-Math.floor(k/7))*32+1);
    }
    const out=el.querySelector(".signal-cells");
    if (out) {
      out.textContent=cellText(pixel);
      point(data.obs_id,pixel.x,pixel.y);
    }
  }
  function adjust(action,value) {
    const site=safeSite(), el=root();
    if (!site || !el) return pause();
    if (action==="mode" && data.summary[value]) opts.mode=value;
    if (action==="level" && Number.isInteger(value) && value>=0 && value<=data.levels.length) opts.level=value;
    updateSignal(el,site,data,opts);
  }
  function toggle() {
    if (sweep || !safeSite()) return pause();
    const b=root()?.querySelector("[data-signal=play]");
    if (!b) return;
    b.innerText="Pause"; b.setAttribute("aria-pressed","true");
    adjust("level",0);
    sweep=setInterval(()=>{
      if (!root()||!safeSite()) return pause();
      adjust("level",opts.level+1);
      if (opts.level>=data.levels.length) pause();
    },800);
  }
  function paint() {
    const ctx=active(), el=root();
    if (!el || !ctx || !sameExperiment(ctx,data)) return;
    if (data.summary && !data.summary[opts.mode]) opts.mode="field";
    replace(el,signalView(ctx,data,opts));
  }
  let restore=null;
  function replace(el,html) {
    const old=el.ownerDocument.activeElement;
    if (el.contains(old) && old.dataset.signal) restore={...old.dataset};
    const open=[...el.querySelectorAll("details[open] summary")].map(x=>x.textContent);
    el.innerHTML=html;
    for (const d of el.querySelectorAll("details")) if (open.includes(d.querySelector("summary")?.textContent)) d.open=true;
    if (restore) {
      const sel=[...el.querySelectorAll("[data-signal]")].find(n=>n.dataset.signal===restore.signal&&n.dataset.code===restore.code);
      if (sel && !sel.disabled) {sel.focus({preventScroll:true});restore=null;}
    }
  }
  function sync(force=false) {
    const el=root(), ctx=active();
    if (!el || !ctx) return cancel();
    pause(); clearTimeout(timer); clearPoint();
    const token=++request, r=ctx.rows[ctx.index], key=ctx.data.run_id+"/"+r.obs_id;
    if (playing()) {
      current="";data=null;
      return replace(el,shell(ctx,null,'<button type="button" data-signal="pause">Pause exposures to test this image</button>'));
    }
    if (current===key && sameExperiment(ctx,data) && !force) {opts.cell=24;return paint();}
    current=key; data=null; opts.cell=24;
    replace(el,shell(ctx,null,empty("Checking the FITS image, calibration and nearby sky…")));
    const valid=()=>request===token && root()===el && active()===ctx && !playing() && ctx.rows[ctx.index]===r;
    timer=setTimeout(async()=>{
      if (!valid()) return;
      try {
        const response=await client.get(`/runs/${ctx.data.run_id}/contrast`,{params:{obs_id:r.obs_id}});
        if (!valid()) return;
        if (!sameExperiment(ctx,response)) throw new Error("The result belongs to another exposure. Reopen the saved search.");
        data=response; paint();
      } catch(error) {
        if (!valid()) return;
        data=null;
        replace(el,shell(ctx,null,empty(error.kind?describe(error).message:error.message,true)+
          '<button type="button" data-signal="retry">Check again</button>'));
      }
    },force?0:160);
  }

  function bind(el) {
    el.classList.add("signal-review");
    el.addEventListener("input",e=>{
      if (e.target.dataset.signal==="flux") {pause();adjust("level",Number(e.target.value));}
    });
    el.addEventListener("change",e=>{
      if (e.target.dataset.signal==="site") route("select",e.target.value);
    });
    el.addEventListener("click",e=>{
      const target=e.target.closest("[data-signal]");
      if (!active() || !target) return;
      const {signal,code}=target.dataset;
      if (signal==="play") return toggle();
      if (["site","flux"].includes(signal)) return;
      pause();
      if (signal==="retry") return sync(true);
      if (signal==="forecast") {
        opts.mode="field";
        return adjust("level",Number(code));
      }
      if (signal==="mode") return adjust("mode",code);
      if (signal==="zero"||signal==="level") return adjust("level",Number(code||0));
      if (signal==="export" && data && sameExperiment(active(),data))
        return download(JSON.stringify(data,null,2),data.run_id+"-"+data.obs_id+"-signal.json","application/json");
      if (signal==="free" && data) {
        const next=data.sites.find(s=>s.modes && Object.values(s.modes).every(m=>!m.occupied));
        if (next) route("select",next.index);
        return;
      }
      route(signal);
    });
    const probe=e=>{
      const grid=e.target.closest("[data-grid]");
      if (!grid) return;
      const b=grid.getBoundingClientRect();
      const x=Math.floor(7*(e.clientX-b.left)/b.width), y=Math.floor(7*(e.clientY-b.top)/b.height);
      if (x>=0 && y>=0 && x<7 && y<7) move(x+(6-y)*7);
    };
    el.addEventListener("pointermove",probe);
    el.addEventListener("pointerdown",probe);
    el.addEventListener("keydown",e=>{
      if (e.key==="Escape") return pause();
      if (!e.target.closest("[data-grid]")) return;
      const next=moveCell(opts.cell,e.key);
      if (next===null) return;
      e.preventDefault();
      const out=el.querySelector(".signal-cells");
      out?.setAttribute("aria-live","polite");
      move(next);
    });
  }
  dialog.addEventListener("close",()=>{if (inline && !dialog.open) {inline=null; if (!root()) cancel();}});
  return {show,sync,disconnect};
}
