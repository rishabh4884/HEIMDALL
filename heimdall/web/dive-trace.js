import { h, number } from "./records.js";
import { sightline, tracePlan } from "./trace-plan.js";
import { effectCaption } from "./pixel-effects.js";

const reduce=()=>matchMedia("(prefers-reduced-motion: reduce)").matches;
const tick=()=>new Promise(requestAnimationFrame);
const clamp=(n,lo,hi)=>Math.max(lo,Math.min(hi,n));

// This is a playback of an existing analysis. No synthetic cursor, inference
// or intermediate measurement is generated. User navigation always wins.
export function diveTrace({sky,native,state,root,tag,pointer,available,openPanel,sync,positionFinding,repeat,pair,fits}) {
  let trace=null,revision=0,timer,fade,titleFade,holding=false;
  const by=id=>root.querySelector(`[data-trace="${id}"]`);
  const finding=document.getElementById("finding-readout");
  const cursor=pointer.querySelector("span");
  for (const button of document.querySelectorAll(".map-tools button[data-panel]")) {
    if (!button.title) button.title=button.textContent.trim();
  }
  const ring=pointer.querySelector("i");
  const connector=pointer.querySelector("line");
  function pulse(text,detail) {
    clearTimeout(titleFade);
    tag.querySelector("span").textContent=text;
    tag.querySelector("small").textContent=detail||"";
    tag.hidden=false;
    titleFade=setTimeout(()=>{tag.hidden=true;},1700);
  }
  function hidePointer() {
    pointer.hidden=true;
    clearTimeout(fade);
    cursor.getAnimations?.().forEach(a=>a.cancel());
    ring.getAnimations?.().forEach(a=>a.cancel());
  }
  function indicate(point,label,{from=null,linger=false,move=false}={}) {
    const [x,y]=point || [],g=sky.geometry();
    if (![x,y].every(Number.isFinite) || x<0 || x>=g.w || y<0 || y>=g.h) {hidePointer();return;}
    const origin=from && from.every(Number.isFinite) ? from : [x,y];
    const length=Math.hypot(x-origin[0],y-origin[1]);
    if (move) hidePointer();
    if (!linger && !move && pointer.hidden) return;
    pointer.hidden=false;
    cursor.textContent=label;
    pointer.style.setProperty("--x",x+"px");
    pointer.style.setProperty("--y",y+"px");
    pointer.dataset.flip=String(x>g.w-225);
    connector.setAttribute("x1",origin[0]);
    connector.setAttribute("y1",origin[1]);
    connector.setAttribute("x2",x);
    connector.setAttribute("y2",y);
    connector.style.display=length>19?"":"none";
    if (!move) return;
    if (!reduce()) {
      const duration=clamp(length*.85,210,470);
      ring.animate([{transform:`translate(${origin[0]-x}px,${origin[1]-y}px) scale(1.3)`,opacity:.45},
        {transform:"translate(0,0) scale(1)",opacity:1}],{duration,easing:"cubic-bezier(.16,.8,.25,1)"});
      cursor.animate([{opacity:0,transform:"translateY(4px)"},{opacity:1,transform:"translateY(0)"}],
        {duration:155,delay:duration/2,fill:"backwards"});
    }
    if (!linger) fade=setTimeout(hidePointer,1550);
  }
  function screen(anchor) {return anchor?sky.xy(anchor.ra,anchor.dec):null;}
  function mark(focus,star=null) {
    if (trace) return;
    const anchor=focus?.flag.anchor;
    const dest=star?.position ? {ra:star.position.ra_deg,dec:star.position.dec_deg}:anchor;
    if (!dest) return;
    const point=screen(dest);
    const origin=star?screen(anchor):null;
    // The finding already has a persistent label. Keep the entry cue brief.
    indicate(point,star?`Star ${star.letter} · comparison`:"Deep Dive",{from:origin,move:true});
  }
  function position(move=false) {
    const t=trace,step=t?.steps[t.index];
    if (!step || !t.settled) {hidePointer();return;}
    const origin=screen(t.steps[0].anchor);
    const pt=step.pixel && t.patch ? native.screenPixel(t.id,step.pixel.x,step.pixel.y) : screen(step.anchor);
    indicate(pt,step.pixel&&!t.patch?"Requested position":step.label,{from:origin,linger:true,move});
  }
  function refresh(focus=state.reviewFocus) {
    const steps=tracePlan(state.doc,focus);
    available.hidden=steps.length<2;
    available.textContent=`Trace evidence · ${steps.length}`;
  }
  function buttons() {
    if (!trace) return;
    const {steps,index,playing}=trace,step=steps[index];
    by("run").textContent=playing?"Pause":index===steps.length-1?"Replay":"Play";
    by("run").setAttribute("aria-pressed",String(playing));
    by("prev").disabled=index===0;
    by("next").disabled=index===steps.length-1;
    by("count").textContent=`${index+1} / ${steps.length}`;
    by("go").hidden=!step.band&&!step.pair&&!step.overlay;
    by("go").textContent=step.band?"Open matched visits":step.pair?"Compare epochs":"Open pixel fits ↗";
    for (const b of root.querySelectorAll("[data-index]")) {
      b.setAttribute("aria-current",String(Number(b.dataset.index)===index));
    }
  }
  function pause() {
    if (!trace) return;
    clearTimeout(timer);
    ++revision;
    trace.playing=false;
    buttons();
    if (!trace.settled) {
      holding=false;
      by("step").textContent="Paused during alignment. Pick a step to resume.";
      hidePointer();
    }
    sync();
  }
  function stop(restore=false) {
    clearTimeout(timer);
    clearTimeout(titleFade);
    tag.hidden=true;
    hidePointer();
    if (!trace) return;
    const old=trace;
    ++revision;
    trace=null;
    holding=false;
    root.hidden=true;
    root.querySelector("[data-stops]").replaceChildren();
    native.overlay(null,null);
    if (state.reviewFocus===old.focus) {
      finding.hidden=false;
      document.getElementById("comparison-stars").hidden=!old.focus.stars?.some(s=>s.position);
      positionFinding();
    }
    if (restore) {
      if (old.mosaic) native.mosaic();
      sky.setView(old.camera.ra,old.camera.dec,old.camera.span);
      sync();
      available.focus({preventScroll:true});
    }
  }
  function start(overlay=null) {
    const focus=state.reviewFocus;
    const steps=tracePlan(state.doc,focus);
    const initial=overlay?steps.findIndex(s=>s.overlay===overlay):0;
    if (steps.length<2 || initial<0) return false;
    stop();
    openPanel("none");
    const mosaic=document.getElementById("native-layer").dataset.mode==="mosaic";
    trace={steps,focus,id:focus.flag.id,index:initial,playing:!overlay && !reduce(),camera:{...sky.view},mosaic};
    if (mosaic) native.image();
    document.getElementById("finding-anchor").hidden=true;
    document.getElementById("comparison-stars").hidden=true;
    finding.hidden=true;
    root.hidden=false;
    by("source").textContent=focus.flag.id;
    root.querySelector("[data-stops]").innerHTML=steps.map((s,i)=>
      `<button type="button" data-index="${i}" data-kind="${h(s.overlay||"sky")}">${h(s.name)}</button>`).join("");
    by("run").focus({preventScroll:true});
    show(initial);
    return true;
  }
  async function show(index) {
    const t=trace,step=t?.steps[index];
    if (!step) return;
    const order=++revision;
    const valid=()=>order===revision && trace===t && state.reviewFocus===t.focus;
    clearTimeout(timer);
    t.index=index;
    t.settled=false;
    t.patch=null;
    hidePointer();
    buttons();
    native.overlay(null,null);
    by("step").textContent=step.overlay?"Locating verified detector pixels…":"Positioning the sky…";
    by("unit").textContent="";
    const start={...sky.view};
    const end={...step.anchor,span:step.span};
    const bounds=sky.canvas.getBoundingClientRect();
    const controls=root.getBoundingClientRect();
    const tools=document.querySelector(".map-tools").getBoundingClientRect();
    const readout=document.getElementById("native-layer").getBoundingClientRect();
    const floating=controls.width<bounds.width*.5 && controls.left>bounds.left+bounds.width/2;
    const left=tools.width<bounds.width*.28 ? tools.right-bounds.left+14 : 20;
    const right=(floating ? controls.left-bounds.left : bounds.width)-22;
    const top=Math.max(104,readout.bottom-bounds.top+22);
    const bottom=(floating?bounds.height-64:controls.top-bounds.top)-20;
    const clearHeight=Math.max(100,bottom-top);
    const clearWidth=Math.max(100,right-left);
    let g=sky.geometry(end);
    if (step.overlay) {
      // Keep the whole tilted fitted stamp clear of both sets of controls.
      const delta=end.span/100;
      const [x,y]=sky.xy(end.ra,end.dec+(end.dec>0?-delta:delta),g);
      const diagonal=Math.hypot(x-g.cx,y-g.cy)*100/2.3*Math.SQRT2;
      end.span=Math.min(10,end.span*Math.max(1,diagonal/Math.min(clearWidth,clearHeight)));
    }
    g=sky.geometry(end);
    const adjusted=sky.world(g.cx*2-(left+right)/2,g.cy*2-(top+bottom)/2,g);
    if (adjusted) [end.ra,end.dec]=adjusted;
    const viewDiff=Math.abs(Math.log(start.span/end.span)) + Math.abs(start.dec-end.dec)/end.span +
      Math.abs(start.ra-end.ra)/end.span;
    holding=true;
    if (!reduce() && viewDiff>.002 && start.span<5) {
      const before=performance.now();
      let u=0;
      while(u<1) {
        await tick();
        if (!valid()) return;
        u=clamp((performance.now()-before)/430,0,1);
        const v=sightline(start,end,u*u*(3-2*u));
        sky.setView(v.ra,v.dec,v.span);
      }
    } else sky.setView(end.ra,end.dec,end.span);
    if (!valid()) return;
    if (step.overlay) {
      await native.ready();
      await tick();
      if (!valid()) return;
      if (native.current()===t.id && document.getElementById("native-layer").dataset.aligned===t.id) {
        t.patch=native.overlay(t.id,step.overlay);
      }
      if (t.patch && step.pixel) native.point(t.id,step.pixel.x,step.pixel.y,step.pixel.data);
    }
    await tick();
    if (!valid()) return;
    t.settled=true;
    holding=false;
    const overlay=t.patch;
    const unavailable=step.overlay && !overlay;
    by("unit").textContent=overlay?.effects?effectCaption(overlay.effects)+" · hatched pixels excluded":
      overlay?`${step.name} · ${overlay.n}×${overlay.n} · ${step.overlay==="residual"?"±5σ · blue + / violet −":"±"+number(overlay.scale,4)+" MJy/sr · asinh"} · hatched pixels excluded`:
      unavailable?"Saved values only · verified overlay unavailable":step.label;
    by("step").textContent=step.detail;
    position(true);
    sync();
    if (t.playing && index< t.steps.length-1) timer=setTimeout(()=>show(index+1),step.overlay?3400:3000);
    else {t.playing=false;buttons();}
  }

  root.addEventListener("click",e=>{
    const b=e.target.closest("button");
    if (!b || !trace) return;
    const {steps,index}=trace;
    const step=steps[index],action=b.dataset.trace;
    if (action==="close") return stop(true);
    if (action==="run") {
      if (trace.playing) return pause();
      trace.playing=true;
      return show(index===steps.length-1?0:(trace.settled?index+1:index));
    }
    if (action==="go") {
      pause();
      if (step.overlay) return fits(trace.id,step.pixel);
      const id=trace.id;
      stop(false);
      if (step.pair) pair(step.pair);
      if (step.band) repeat(step.band,id);
      return;
    }
    pause();
    show(action==="prev"?index-1:action==="next"?index+1:Number(b.dataset.index));
  });
  available.addEventListener("click",()=>start());
  document.getElementById("native-layer").addEventListener("click",e=>{
    const action=e.target.closest("button")?.dataset.native;
    if (trace && ["mosaic","frame","retry","inspect"].includes(action)) stop();
  },true);
  window.addEventListener("keydown",e=>{
    if (!trace) return;
    if (e.key==="Escape") {
      e.preventDefault();e.stopImmediatePropagation();
      if (trace.playing||holding) pause(); else stop(true);
    } else if (e.target===sky.canvas && (e.key.startsWith("Arrow")||["=","+","-"].includes(e.key))) pause();
  },true);
  for (const name of ["pointerdown","wheel"]) sky.canvas.addEventListener(name,()=>{
    if (trace) pause();
    hidePointer();
  },{capture:true,passive:true});
  window.addEventListener("blur",()=>{if (trace) pause();});
  document.addEventListener("visibilitychange",()=>{if (document.hidden && trace) pause();});
  return {start,stop,mark,pause,position,refresh,pulse,active:()=>!!trace,busy:()=>holding,
    viewChanged(){if(!trace) hidePointer();}};
}
