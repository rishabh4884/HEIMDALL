import { companion } from "./linked-window.js";
import { bindPixels, scenePanel } from "./scene-view.js";
import { empty, h, list, number } from "./records.js";
import { formatEpoch } from "./timeline.js";

export function sceneWindow({ state, matches, current:currentExposure, select, onOpen, probe }) {
  let focusPixel;
  const tool = companion({title:"Image fits", className:"scene-window", mount({root}) {
    focusPixel=bindPixels(root, () => state.doc, null, probe);
    root.addEventListener("change",e => {
      if (e.target.matches("[data-scene-choice]")) select(e.target.value);
    });
    root.addEventListener("click", e => {
      const step = e.target.closest("[data-scene-step]");
      if (!step) return;
      const choice = root.querySelector("[data-scene-choice]");
      const option = choice.options[choice.selectedIndex + Number(step.dataset.sceneStep)];
      if (option) select(option.value);
    });
  }});
  function refresh(preferred) {
    const view = tool.current();
    if (!view) return;
    const {root,doc} = view;
    const record = state.doc;
    const images = state.loading ? [] : list(record?.measurements).filter(m => m.local_scene?.stamp && matches(m)).sort((a,b) => a.mjd-b.mjd);
    const version = record?.investigation_id;
    const selected = state.selection?.kind === "observation" ? state.selection.id : null;
    const field = record?.target?.name || state.record?.id || "Sky";
    const inTime = state.frame ? images.filter(m => state.frameIds?.includes(m.obs_id)) : images;
    const linked = currentExposure();
    const active = linked ? inTime.find(m => m.obs_id === linked) :
      inTime.find(m => m.obs_id === (preferred || selected)) || inTime[0];
    const index = images.indexOf(active);
    const key = JSON.stringify([state.gen,version,active?.obs_id,state.loading,field,images.map(m=>m.obs_id)]);
    if (key === view.key) return;
    view.key = key;
    const focus = doc.activeElement?.dataset;
    const selector = focus && ("sceneChoice" in focus ? "[data-scene-choice]" : focus.sceneStep ? `[data-scene-step="${focus.sceneStep}"]` : null);
    const current = active ? formatEpoch(active.mjd) : state.loading ? "Reading the new investigation…" :
      images.length ? "No fitted image for this exposure. Select another exposure." : "No image stamps in the current record and filters. Run an image investigation to fit the local sky.";
    doc.title = field + " · Image fits · HEIMDALL";
    root.innerHTML = `<header class="scene-head"><div><h2>${h(field)} · Image fits</h2><p class="record-kind">${h([version,record?.data_origin].filter(Boolean).join(" · "))}</p></div>
      ${images.length ? `<div class="scene-nav"><button aria-label="Previous image" type="button" data-scene-step="-1" ${index<=0?"disabled":""}>←</button>
      <select aria-label="Linked exposure" data-scene-choice>${active ? "" : '<option value="">Choose an exposure</option>'}${images.map((m,i)=>
        `<option value="${h(m.obs_id)}" ${m===active?"selected":""}>${i+1}  ·  ${h(m.obs_id)}  ·  ${number(m.wavelength_um,4)} µm</option>`).join("")}</select>
      <button aria-label="Next image" type="button" data-scene-step="1" ${index===images.length-1?"disabled":""}>→</button></div>` : ""}</header>
      ${active ? `<p class="record-kind">${h(current)} · D${h(active.detector)} · ${number(active.wavelength_um,4)} µm</p>` + scenePanel(record,active,true) : empty(current)}`;
    if (selector) root.querySelector(selector)?.focus({preventScroll:true});
  }
  function open(id,point) {
    if (!tool.open()) return false;
    refresh(id);
    onOpen();
    if (point) {
      const panel=tool.current()?.root.querySelector("[data-scene]");
      const stamp=list(state.doc?.measurements).find(m=>m.obs_id===id)?.local_scene?.stamp;
      if (panel?.dataset.scene===id && stamp) {
        const index=(point.y-stamp.bottom)*stamp.size+point.x-stamp.left;
        focusPixel(panel,index);
      }
    }
    return true;
  }
  return {open,refresh};
}
