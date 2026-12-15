// A single comparison session can be docked, detached and driven by the sky ribbon.
// All camera coordinates are fractions of a frame, independent of window size.
import { companion } from "./linked-window.js";
import { blinkLabel, twinHTML } from "./twin-view.js";
import { camera, decodePlanes, gridPoint, identityCamera, paint, predictedPoint,
  rankPairs, readPixel, screenPoint, zoomAt } from "./twin-pixels.js";
import { list } from "./records.js";

const GRID=97;
const maxChecks=8;
const clamp=(value,min,max)=>Math.max(min,Math.min(max,value));
const pairOf=row=>row ? {a:row.a.obs_id,b:row.b.obs_id} : {};
const digits=(v,n=4)=>Number.isFinite(v)?v.toFixed(n):"—";
const centre=()=>[Math.floor(GRID/2),Math.floor(GRID/2)];
const priorityKey=p=>[p.a,p.b].sort().join("/");
const reducedMotion=()=>globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
const bounds=(frame,x,y)=>{
  const box=frame.getBoundingClientRect();
  return [(x-box.left)/box.width,(y-box.top)/box.height];
};

export class TwinView {
  constructor(root, client, announce) {
    Object.assign(this,{root,client,announce});
    this.generation=0;
    this.opts={mode:"side",frame:"sky",size:240,method:"raw",linked:true,stretch:"common",
      mask:false,markers:false,blinkMs:700,divider:.5,follow:true};
    this.reset();
    this.child=companion({title:"Compare images",className:"pair-window",width:1120,height:810,
      mount:({root})=>this.bind(root),dispose:()=>{
        this.stopBlink();
        if (!this.visible) this.cancelSearch();
      }});
    this.bind(root);
  }

  get active() {return this.visible || !!this.child.current();}
  roots() {
    const child=this.child.current()?.root;
    return [this.root,child].filter(Boolean);
  }
  reset() {
    this.stopBlink();
    this.acknowledged=false;
    this.blinkFrame=0;
    this.cams=[identityCamera(),identityCamera()];
    this.point=centre();
    this.data=this.planes=this.error=this.working=this.searchNote=this.followMessage=null;
    this.history=[];
    this.previous=null;
    this.checked=[];
    this.loading=false;
    this.opts.frame="sky";
    this.opts.method="raw";
    this.opts.mode="side";
  }

  setContext({candidates,centre,investigation,synthetic,pair,name,loading}) {
    ++this.generation;
    this.reset();
    this.ctx={candidates:list(candidates).filter(c=>c.sha256),centre,investigation,synthetic,name,loading};
    const ids=new Set(this.ctx.candidates.map(c=>c.obs_id));
    this.pair=ids.has(pair?.a)&&ids.has(pair?.b)&&pair.a!==pair.b ? {a:pair.a,b:pair.b} :
      pairOf(rankPairs(this.ctx.candidates)[0]);
    this.render();
    if (this.active) this.load();
  }

  show(visible) {
    this.visible=visible;
    if (visible && !this.data && !this.loading && !this.error) this.load();
    if (!this.active) {this.stopBlink(); this.cancelSearch();}
  }

  async fetchPair(pair) {
    const {candidates,centre,investigation}=this.ctx;
    const [a,b]=[pair.a,pair.b].map(id=>candidates.find(c=>c.obs_id===id));
    return this.client.get("/evidence/pair",{params:{a:a.sha256,b:b.sha256,ra:centre.ra,dec:centre.dec,
      investigation:investigation||undefined,frame:this.opts.frame,npix:GRID,size_arcsec:this.opts.size}});
  }
  async load() {
    if (!this.pair?.a || !this.pair?.b || !this.ctx?.centre) return;
    const gen=++this.generation;
    this.stopBlink();
    this.data=this.error=this.planes=this.working=this.searchNote=null;
    this.checked=[]; this.previous=null;
    this.blinkFrame=0;
    this.acknowledged=false;
    if (this.opts.mode==="difference") this.opts.mode="difference-ack";
    this.loading=true;
    this.render();
    try {
      const data=await this.fetchPair(this.pair);
      if (gen!==this.generation) return;
      this.accept(data);
      this.announce?.(data.difference?"Aligned images ready for inspection.":"Aligned images ready. "+data.comparability.reasons.join(". "));
    } catch(e) {
      if (gen!==this.generation) return;
      this.error=e;
    } finally {
      if (gen===this.generation) {this.loading=false; this.render();}
    }
  }
  accept(data) {
    this.planes=decodePlanes(data);
    this.data=data;
    this.opts.frame=data.alignment.mode;
    this.checked=[];
    this.searchNote=null;
    if (this.opts.mode.startsWith("difference") && !data.difference) this.opts.mode="side";
    if (!data.psf_difference) this.opts.method="raw";
    const next=this.matches();
    const previous=new Set(this.history);
    this.alternative=next.find(r=>!previous.has(priorityKey(pairOf(r)))) || next[0];
  }
  matches() {
    const p=this.pair, tolerance=this.data?.comparability.tolerance_fraction;
    const rows=rankPairs(this.ctx.candidates,{tolerance}).filter(r=>r.compatible && priorityKey(pairOf(r))!==priorityKey(p));
    const same=[], other=[];
    for (const row of rows) {
      if (row.b.obs_id===p.a) same.push({...row,a:row.b,b:row.a});
      else (row.a.obs_id===p.a?same:other).push(row);
    }
    return same.concat(other);
  }
  choose(pair,followMessage=null) {
    if (!pair.a || !pair.b || pair.a===pair.b) return;
    this.history=[...this.history.slice(-15),priorityKey(this.pair)];
    this.pair=pair;
    this.followMessage=followMessage;
    this.onPair?.(pair);
    this.load();
  }
  followEpoch(ids) {
    if (!this.active || !this.opts.follow || !this.pair?.a || !this.ctx || this.locating) return;
    const row=rankPairs(this.ctx.candidates,{first:this.pair.a,within:ids})[0];
    if (!row?.sameDetector) {
      this.followMessage=ids.has(this.pair.a)?"Time is on A. B remains on the comparison exposure.":
        "A’s detector has no other image at this time. B stays on its previous exposure.";
      if (this.data && !this.loading) this.render();
      return;
    }
    if (row.b.obs_id!==this.pair.b) this.choose(pairOf(row));
    else if (this.followMessage) {this.followMessage=null;this.render();}
  }

  cancelSearch() {
    if (!this.working) return;
    ++this.generation;
    this.loading=false;
    this.working=null;
    this.checked=[];
    this.previous=null;
    this.searchNote="Search stopped. Original pair retained.";
    this.render();
  }
  // Use centre coverage only. Do not rank by flux, apparent significance or source identity.
  async findClear() {
    if (!this.data || this.loading) return;
    const method=this.opts.mode.startsWith("difference")?this.opts.method:"raw";
    const supported=d=>{
      const sub=method==="psf"?d.psf_difference:d.difference;
      return sub && d.alignment.mode===this.opts.frame &&
        atob(sub.mask_u8).charCodeAt((d.grid.npix**2-1)/2)===0;
    };
    if (supported(this.data)) {
      this.point=centre(); this.cams=[identityCamera(),identityCamera()];
      this.searchNote="This pair already covers the central sample. The probe is centred.";
      this.render(); return;
    }
    const gen=++this.generation;
    const rows=this.matches().slice(0,maxChecks), checked=[];
    this.stopBlink();
    this.previous=null;
    this.loading=true;
    try {
      for (const row of rows) {
        const next=pairOf(row);
        this.working=`Checking centre coverage · ${checked.length+1} / ${rows.length}`;
        this.render();
        try {
          const result=await this.fetchPair(next);
          if (gen!==this.generation) return;
          const clear=supported(result);
          const why=clear?"usable":result.alignment.mode!==this.opts.frame?"frame unavailable":
            !result.difference?result.comparability.reasons.join(" · "):
            method==="psf"&&!result.psf_difference?"PSF check unavailable":"centre masked";
          checked.push({...next,why});
          if (!clear) continue;
          this.previous={...this.pair};
          this.pair=next;
          this.acknowledged=false;
          if (this.opts.mode==="difference") this.opts.mode="difference-ack";
          this.accept(result);
          this.cams=[identityCamera(),identityCamera()];
          this.point=centre();
          this.followMessage=null;
          this.onPair?.(next);
          this.searchNote=`Clear centre found after ${checked.length} local check${checked.length===1?"":"s"}.${next.a!==this.previous.a?" Both exposures changed.":""}`;
          return;
        } catch (err) {
          if (gen!==this.generation) return;
          checked.push({...next,why:err.status===404?"file missing":"alignment failed"});
        }
      }
      this.searchNote=rows.length ? `No usable centre among ${rows.length} alternative pairs. Kept the original. Try direct subtraction or inspect a nearby point.` :
        "No other matched exposures are available. Inspect the individual fits or sample more epochs.";
    } finally {
      if (gen===this.generation) {
        this.loading=false;
        this.working=null;
        this.checked=checked;
        this.render();
      }
    }
  }

  onChange(e) {
    const el=e.target, name=el.name?.replace(/^twin-/,""), o=this.opts;
    if (name==="a" || name==="b") {
      const other=name==="a"?"b":"a";
      const pair={...this.pair,[name]:el.value};
      if (pair[other]===el.value) pair[other]=this.pair[name];
      this.choose(pair);
    } else if (name==="frame" || name==="size") {
      o[name]=name==="size"?Number(el.value):el.value;
      this.cams=[identityCamera(),identityCamera()];
      this.point=centre();
      this.load();
    } else if (name==="speed") {
      o.blinkMs=Number(el.value);
      if (this.blinkTimer) this.startBlink();
      this.render();
    } else if (name==="stretch") {o.stretch=el.value;this.render();}
    else if (["linked","mask","markers","follow"].includes(name)) {
      o[name]=el.checked;
      if (o.linked) this.cams[1]={...this.cams[0]};
      if (!o.follow) this.followMessage=null;
      this.render();
    }
  }

  onClick(e) {
    const btn=e.target.closest("[data-twin]");
    if (!btn) return;
    const action=btn.dataset.twin, i=Number(btn.dataset.view||0), o=this.opts;
    if (Object.hasOwn({side:1,blink:1,wipe:1,difference:1},action)) {
      if (action==="difference"&&!this.data?.difference) return;
      this.stopBlink();
      o.mode=action==="difference"&&!this.acknowledged?"difference-ack":action;
    } else if (action==="window") {
      const pop=this.child.open();
      this.blocked=!pop;
      if (pop) this.onWindow?.(true);
    } else if (action==="dock") {
      this.onWindow?.(false); this.child.current()?.win.close();
      this.root.querySelector("[data-twin=window]")?.focus({preventScroll:true});
    } else if (action==="locate") {
      this.locating=true;
      try {this.onLocate?.(i?this.pair.b:this.pair.a);}
      finally {this.locating=false;}
      return;
    } else if (action==="export") return this.onExport?.({...this.data,investigation:this.ctx.investigation,probe:this.point,display:{...o}});
    else if (action==="retry") return this.load();
    else if (action==="match") return this.choose(pairOf(this.alternative));
    else if (action==="search") return this.findClear();
    else if (action==="cancel-search") return this.cancelSearch();
    else if (action==="undo-pair") return this.choose(this.previous);
    else if (action==="ack") {this.acknowledged=true; o.mode="difference";}
    else if (action==="raw" || action==="psf") {o.method=action;this.searchNote=null;this.checked=[];}
    else if (action==="swap") return this.choose({a:this.pair.b,b:this.pair.a});
    else if (action==="blink-toggle") return this.blinkTimer?this.stopBlink():this.startBlink();
    else if (action==="blink-step") {this.stopBlink(); this.blinkFrame=1-this.blinkFrame; this.draw();return;}
    else if (action==="centre") {
      this.cams=[identityCamera(),identityCamera()];this.point=centre();this.applyCams();return;
    } else if (["zoom-in","zoom-out","reset"].includes(action)) {
      this.move(i,action==="reset"?identityCamera():zoomAt(this.cams[i],action==="zoom-in"?1.5:1/1.5));
      return;
    }
    this.render();
  }

  bind(root) {
    const doc=root.ownerDocument;
    root.addEventListener("click",e=>this.onClick(e));
    root.addEventListener("change",e=>this.onChange(e));
    doc.addEventListener("visibilitychange",()=>{
      if (doc.hidden && !this.roots().some(r=>!r.ownerDocument.hidden && r.checkVisibility())) this.stopBlink();
    });
    let drag=null;
    const frameFor=e=>e.target.closest("[data-frame]");
    const divider=(frame,x)=>this.divide(bounds(frame,x,0)[0]);
    const stop=()=>{
      drag?.controller.abort();
      drag=null;
    };
    const move=e=>{
      if (drag?.id!==e.pointerId) return;
      if (!(e.buttons&1) && e.type!=="pointerup") return stop();
      const {i,x,y,cam,frame,wipe}=drag;
      if (!frame.isConnected || !frame.clientWidth) return stop();
      if (wipe) return divider(frame,e.clientX);
      if (cam.zoom>1) {
        const box=frame.getBoundingClientRect();
        this.move(i,camera(cam.zoom,cam.x+(e.clientX-x)/box.width,cam.y+(e.clientY-y)/box.height));
      }
      this.probe(i,...bounds(frame,e.clientX,e.clientY));
    };
    const end=e=>{
      if (drag?.id!==e.pointerId) return;
      if (e.type==="pointerup") move(e);
      stop();
    };
    root.addEventListener("pointerdown",e=>{
      const frame=frameFor(e);
      if (!frame || e.button!==0 || !e.isPrimary) return;
      stop();
      const i=Number(frame.dataset.frame);
      const wipe=e.target.closest(".pair-divider");
      const controller=new AbortController(), options={signal:controller.signal,capture:true};
      drag={id:e.pointerId,i,frame,wipe,x:e.clientX,y:e.clientY,cam:this.cams[i],controller};
      // Chromium can release capture while the primary button is still held.
      // Keep the original coordinate frame through release, even across panes.
      doc.addEventListener("pointermove",move,options);
      doc.addEventListener("pointerup",end,options);
      doc.addEventListener("pointercancel",end,options);
      doc.defaultView.addEventListener("blur",stop,{signal:controller.signal});
      try { frame.setPointerCapture(e.pointerId); } catch { /* quick release */ }
      if (wipe) {e.preventDefault();wipe.focus({preventScroll:true});divider(frame,e.clientX);}
      else this.probe(i,...bounds(frame,e.clientX,e.clientY));
    });
    root.addEventListener("pointermove",e=>{
      const frame=frameFor(e);
      if (drag || !frame || !e.isPrimary || e.buttons || e.target.closest(".pair-divider")) return;
      this.probe(Number(frame.dataset.frame),...bounds(frame,e.clientX,e.clientY));
    });
    root.addEventListener("wheel",e=>{
      const frame=frameFor(e);
      if (!frame || e.ctrlKey || e.metaKey || !e.deltaY) return;
      // A normal scroll still reaches the metadata. Focus or hold Shift to zoom.
      if (doc.activeElement!==frame && !e.shiftKey) return;
      e.preventDefault();
      const i=Number(frame.dataset.frame);
      this.move(i,zoomAt(this.cams[i],Math.exp(-clamp(e.deltaY,-140,140)*.003),...bounds(frame,e.clientX,e.clientY)));
    },{passive:false});
    root.addEventListener("keydown",e=>{
      const frame=frameFor(e);
      if (!frame || e.altKey || e.metaKey || e.ctrlKey) return;
      const key=e.key, step=e.shiftKey?5:1;
      if (e.target.closest(".pair-divider")) {
        if (!["ArrowLeft","ArrowRight","Home","End"].includes(key)) return;
        this.divide(key==="Home"?0:key==="End"?1:this.opts.divider+(key==="ArrowRight"?step:-step)/100);
      } else {
        const i=Number(frame.dataset.frame);
        if (["=","+","-"].includes(key)) this.move(i,zoomAt(this.cams[i],key==="-"?1/1.5:1.5));
        else if (key==="Home") {this.point=centre(); this.move(i,identityCamera());}
        else if (["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(key)) {
          const [x,y]=this.point;
          this.point=[x+(key==="ArrowRight"?step:key==="ArrowLeft"?-step:0),
            y+(key==="ArrowDown"?step:key==="ArrowUp"?-step:0)].map(k=>clamp(k,0,GRID-1));
          const c=this.cams[i], [u,v]=screenPoint(c,...this.point,GRID);
          this.move(i,camera(c.zoom,c.x+clamp(u,.06,.94)-u,c.y+clamp(v,.06,.94)-v));
        } else return;
        const output=root.querySelector(".pair-probe");
        if (output) frame.setAttribute("aria-description",output.innerText);
      }
      e.stopPropagation();e.preventDefault();
    });
  }
  divide(x) {
    this.opts.divider=clamp(x,0,1);
    for (const root of this.roots()) {
      const slider=root.querySelector(".pair-divider");
      if (!slider) continue;
      slider.setAttribute("aria-valuenow",Math.round(this.opts.divider*100));
      slider.parentElement.style.setProperty("--split",(this.opts.divider*100)+"%");
    }
  }
  move(i,cam) {
    this.cams[i]=cam;
    if (this.opts.linked) this.cams[1-i]={...cam};
    this.applyCams();
  }
  probe(i,u,v) {
    const p=gridPoint(this.cams[i],u,v,GRID);
    if (this.point[0]===p[0] && this.point[1]===p[1]) return;
    this.point=p;
    this.read();
  }
  read() {
    if (!this.data || !this.planes) return;
    const {x,y,images,delta,sigma,reasons}=readPixel(this.data,this.planes,this.point,this.opts.method);
    const lines={
      position:`${x}, ${y} · ${digits((centre()[0]-x)*this.data.grid.pixel_arcsec,1)}″ E  ${digits((centre()[1]-y)*this.data.grid.pixel_arcsec,1)}″ N`,
      delta:reasons.length?reasons.join(" · "):`${digits(delta)} ± ${digits(sigma)} MJy/sr · ${digits(delta/sigma,2)}σ`
    };
    images.forEach((im,i)=>{
      lines["light"+i]=Number.isFinite(im.value)?`${digits(im.value)}${im.masked?" (excluded)":` ± ${digits(im.sigma)}`} MJy/sr · ${digits(im.wave,5)} µm`:"No finite image sample";
      lines["coords"+i]=`ICRS ${digits(im.sky[0],6)}°, ${digits(im.sky[1],6)}° · Δλ ${digits(im.width,5)} µm`;
    });
    for (const root of this.roots()) {
      for (const el of root.querySelectorAll("[data-read]")) el.textContent=lines[el.dataset.read];
      for (const el of root.querySelectorAll(".pair-cross")) {
        const cam=this.cams[Number(el.parentElement.dataset.frame)];
        const [u,v]=screenPoint(cam,x,y,GRID);
        el.style.left=u*100+"%";el.style.top=v*100+"%";
      }
    }
  }

  startBlink() {
    if (reducedMotion()) {this.announce?.("Reduced motion is active. Show other image steps manually.");return;}
    this.stopBlink();
    this.blinkTimer=setInterval(()=>{this.blinkFrame=1-this.blinkFrame;this.draw();},this.opts.blinkMs);
    this.renderBlinkButton();
  }
  stopBlink() {
    if (!this.blinkTimer) return;
    clearInterval(this.blinkTimer);this.blinkTimer=null;
    this.renderBlinkButton();
  }
  renderBlinkButton() {
    for (const root of this.roots()) {
      const btn=root.querySelector('[data-twin="blink-toggle"]');
      if (!btn) continue;
      btn.textContent=this.blinkTimer?"Pause blink":"Start blink";
      btn.setAttribute("aria-pressed",Boolean(this.blinkTimer));
      btn.disabled=!!reducedMotion();
      if (btn.disabled) btn.title="Reduced motion is active. Step manually.";
    }
  }

  render() {
    for (const root of this.roots()) {
      const doc=root.ownerDocument, focused=doc.activeElement;
      const current=root.contains(focused)?focused:null;
      const keep=root.querySelector("details[data-keep]")?.open;
      const pop=root!==this.root;
      if (pop) doc.title=`${this.ctx?.name||"Sky"} · Compare images · HEIMDALL`;
      root.innerHTML=twinHTML(this,pop);
      const details=root.querySelector("details[data-keep]");
      if (details&&keep) details.open=true;
      if (current) {
        const target=[...root.querySelectorAll("[name],[data-twin],[data-frame]")].find(el=>
          current.name?current.name===el.name:
          current.dataset.twin?el.dataset.twin===current.dataset.twin && el.dataset.view===current.dataset.view:
          current.dataset.frame!=null && current.dataset.frame===el.dataset.frame);
        target?.focus({preventScroll:true});
      }
    }
    this.divide(this.opts.divider);
    this.renderBlinkButton();
    this.draw();this.applyCams();
  }
  draw() {
    const {data:d,planes,opts:o}=this;
    if (!d || !planes) return;
    for (const root of this.roots()) {
      for (const canvas of root.querySelectorAll("canvas[data-view]")) {
        const i=o.mode==="blink"?this.blinkFrame:Number(canvas.dataset.layer);
        const plane=planes.images[i];
        if (o.mode==="difference") paint(canvas,planes[o.method].pixels,true);
        else paint(canvas,plane[o.stretch],false,o.mask?plane.mask:null);
      }
      if (o.mode==="blink") {
        const label=root.querySelector("#blink-label"), id=root.querySelector("[data-image-id]");
        if (label) label.textContent=blinkLabel(this);
        if (id) id.textContent=this.blinkFrame?"B":"A";
      }
    }
    this.mark();
  }
  mark() {
    const {data:d,opts:o}=this;
    if (!d) return;
    for (const root of this.roots()) for (const el of root.querySelectorAll(".pair-prediction")) {
      const j=Number(el.dataset.origin), i=Number(el.parentElement.dataset.frame);
      const pt=predictedPoint(d.grid,d.alignment.frames[j]);
      el.hidden=!pt || !o.markers || (o.mode==="side" && i!==j) || (o.mode==="blink" && j!==this.blinkFrame);
      if (el.hidden) continue;
      const [u,v]=screenPoint(this.cams[i],...pt,GRID);
      el.style.left=100*u+"%";el.style.top=100*v+"%";
      el.textContent=j?"B":"A";
    }
  }
  applyCams() {
    for (const root of this.roots()) {
      for (const canvas of root.querySelectorAll("canvas[data-view]")) {
        const cam=this.cams[Number(canvas.dataset.view)];
        canvas.style.transform=`translate(${cam.x*100}%,${cam.y*100}%) scale(${cam.zoom})`;
        const figure=canvas.closest("figure");
        figure.querySelector("[data-twin=reset]").textContent=Number(cam.zoom.toFixed(1))+"×";
        const scale=figure.querySelector(".pair-scale");
        const s=[60,30,15,10,5,2,1].find(s=>s*cam.zoom/this.opts.size<.24)||1;
        scale.textContent=s+"″";
        scale.style.width=100*s*cam.zoom/this.opts.size+"%";
      }
    }
    this.read();this.mark();
  }
}
