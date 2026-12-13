// Display only. Pixel fits, units, offsets, exclusions and influence come from the investigation.
import { action, details, facts, finite, group, h, list, number, para, stack, table } from "./records.js";
import { pixelEffects, pixelEffectText, effectCaption } from "./pixel-effects.js";

const bands = [["data_mjy_sr","Observed"],["fitted_mjy_sr","Local model"],["residual_sigma","Residual"]];
const signals = {
  UNRESOLVED_NEIGHBOUR: "Overlapping sources", EXCESS_RESIDUALS: "Large residuals", MODEL_SENSITIVE: "Flux depends on model",
  PIXEL_SENSITIVE: "Pixel influence", STRONG_NEGATIVE: "Strong negative fit", FIELD_OFFSET: "Surrounding sky offset",
  FIELD_SCATTER: "Excess scatter nearby", PSF_RESIDUAL: "Profile mismatch", TEMPLATE_SENSITIVE: "Pointing or profile sensitivity",
  NEIGHBOUR_SENSITIVE: "Unstable neighbour position",
};
const flux = (x, e) => finite(x) && finite(e) ? `${number(x, 2)} ± ${number(e, 2)}` : "—";
const checkFor = (doc,id) => list(doc?.analyses?.variability?.image_checks?.rows).find(c => c.obs_id === id);
const signal = key => signals[key] || String(key).replaceAll("_", " ").toLowerCase();

export function sceneIndex(doc) {
  const model = doc?.analyses?.variability?.image_checks, checks = list(model?.rows);
  if (!checks.length) return "";
  const obs = new Map(list(doc.measurements).map(m => [m.obs_id, m]));
  const open = (r, i) => {
    const m = obs.get(r.obs_id);
    if (!m) return "";
    const title = `D${m.detector} · ${number(m.wavelength_um,4)} µm · ${r.held.length ? "Withheld" : r.flags.length ? "Review" : "Measured"}`;
    const text = `S/N ${number(r.snr)}${finite(r.scene_snr) ? " → "+number(r.scene_snr) : ""} · ${r.obs_id}`;
    return action(i === 0 && m.local_scene?.stamp ? "Inspect pixels · "+title : title, "observation", r.obs_id, text);
  };
  const limits = model.n_limits_withheld;
  const result = model.n_withheld ? `${model.n_withheld} fits set aside, including ${limits} possible limits. The signed readings are preserved.` :
    `${model.n_scenes} local fits · ${model.n_review} with a model or background warning.`;
  return group("Image checks", para(result) + open(checks[0], 0) +
    (checks.length > 1 ? details(`All image checks (${checks.length})`, stack(checks.map((r,i)=> open(r,i+1)))) : ""));
}

export function scenePixel(stamp,index) {
  const n = stamp.size;
  if (!Number.isInteger(index) || index < 0 || index >= n*n) return null;
  const x = index % n, y = Math.floor(index/n);
  return { x: x + stamp.left, y: y + stamp.bottom, u: x + .5, v: n-y-.5, data: stamp.data_mjy_sr[index],
    fitted: stamp.fitted_mjy_sr[index], residual: stamp.residual_sigma[index], flags: stamp.pixel_flags[index] };
}

function pixelDescription(stamp,index) {
  const p = scenePixel(stamp,index);
  const coords = `x ${p.x}  y ${p.y} · mask 0x${p.flags.toString(16).toUpperCase()}`;
  return finite(p.data) ? `${coords} · ${number(p.data,5)} / ${number(p.fitted,5)} MJy/sr · ${number(p.residual)}σ` : `${coords} · excluded from fit`;
}

export function sceneColor(value, scale, residual) {
  if (!finite(value)) return "#323441";
  const t = Math.min(1, residual ? Math.abs(value)/scale : Math.asinh(10*Math.abs(value)/scale)/Math.asinh(10));
  const tone = value < 0 ? [174,126,245] : residual ? [117,207,255] : [233,243,255];
  return `rgb(${[12,15,26].map((v,i) => Math.round(v+t*(tone[i]-v))).join(",")})`;
}

function stampPanel(stamp, [type,name], scale, focus, effects=null) {
  const residual = type === "residual_sigma", n = stamp.size;
  const cells = (effects?.change||stamp[type]).map((v,i) => {
    const x = i%n, y = n-1-Math.floor(i/n);
    return `<rect x="${x}" y="${y}" width="1" height="1" fill="${sceneColor(v,residual?5:scale,residual||!!effects)}"/>` +
      (effects?.crosses.includes(i) ? `<path class="crossing" d="M${x+.5} ${y+.15}l.35 .35-.35 .35-.35-.35Z"/>` : "") +
      (finite(v) ? "" : `<path class="omitted" d="M${x} ${y}l1 1m0-1l-1 1"/>`);
  }).join("");
  return `<figure><figcaption>${name}</figcaption>
    <svg data-stamp="${type}" viewBox="0 0 ${n} ${n}" tabindex="0" role="group" aria-label="${name} pixels. Arrow keys inspect the same pixel across all images.">
      <g shape-rendering="crispEdges">${cells}</g>
      <circle class="target-centre" cx="${stamp.x-stamp.left+.5}" cy="${n-.5-stamp.y+stamp.bottom}" r=".9"/>
      <path class="probe-cross" transform="translate(${focus.u} ${focus.v})" d="M-1.45 0h.86m1.18 0h.86M0-1.45v.86m0 1.18v.86"/>
    </svg></figure>`;
}

function gridPanel(scene) {
  const g = scene.off_position;
  if (!g) return "";
  const cells = list(g.positions).map(cell => {
    const title = `Offset ${cell.ix*g.step_px}, ${cell.iy*g.step_px} px · ` +
      (finite(cell.snr) ? `S/N ${number(cell.snr,3)} at ${number(cell.wavelength_um,4)} µm` : cell.excluded);
    return `<g><title>${h(title)}</title><rect x="${cell.ix+2}" y="${2-cell.iy}" width=".94" height=".94" fill="${sceneColor(cell.snr,5,true)}"/></g>`;
  }).join("");
  return `<div class="offset-grid"><svg viewBox="0 0 5 5" aria-label="Nearby signed signal to noise, target at centre" role="img">
    ${cells}<circle cx="2.46" cy="2.46" r=".3" fill="none" stroke="#cbd5ff" stroke-width=".08"/></svg>
    <div><strong>Nearby sky · ${number(g.n)} / 24</strong>${para(finite(g.median_snr)
      ? `Median S/N ${number(g.median_snr)} · scatter ${number(g.scatter_snr)}. ${number(g.n_above)} at or above the target.` :
      "Fewer than 12 positions qualify for a scatter check.")}${para("These positions can include real sources.")}</div></div>` +
    details("Offsets and masks", table(["Δx, Δy (px)", "µm", "S/N", "Excluded"], g.positions.map(p => [
      `${number(p.ix*g.step_px)}, ${number(p.iy*g.step_px)}`, number(p.wavelength_um,4), number(p.snr,3), h(p.excluded || "—")])));
}

function modelPanel(m) {
  const s = m.local_scene, f = m.forced, alt = s.shape_fit, moved = s.neighbour_fit, omit = s.most_influential_pixel;
  const models = [
    ["Primary", flux(f.flux_ujy,f.flux_sigma_ujy), number(f.chi2_red)],
    ["Target + sky", finite(s.plane_only_sigma_ujy) ? flux(s.plane_only_flux_ujy,s.plane_only_sigma_ujy) : number(s.plane_only_flux_ujy), number(s.plane_only_chi2_red)],
    ["Local fit", flux(s.flux_ujy,s.formal_sigma_ujy), number(s.chi2_red)],
    ...(alt ? [["Flexible profile", flux(alt.flux_ujy,alt.sigma_ujy), "—"]] : []),
    ...(moved?.status === "FITTED" ? [["Refit neighbour", flux(moved.flux,moved.sigma), number(moved.chi2_red)]] : []),
    ["Pixel removed", flux(omit.flux_without_ujy,omit.sigma_without_ujy), "—"],
  ];
  return table(["Model", "Flux (µJy)", "χ²ν"], models) +
    para("Same pixels, different assumptions. The local fit uses a tilted sky plane and the listed Gaia sources. Uncertainties are formal.") +
    details("Model and position checks", facts([["PSF", s.psf?.kind], ["PSF origin",s.psf?.source], ["Degrees of freedom", s.dof],
      ["Condition number",number(s.condition)], ["Shape residual", alt && `${number(alt.pull)}σ`],
      ["Sky plane · level, x, y",s.sky_plane_mjy_sr.map(v => number(v,5)).join(", ")+" MJy/sr, slopes per px"],
      ["Pixel prediction residual",`${number(omit.prediction_residual_sigma)}σ`],
      ["Position check",moved?.status === "FITTED" ? `Gaia DR3 ${s.neighbours[moved.index].gaia_source_id} · Δx ${flux(moved.dx,moved.sigma_x)}, Δy ${flux(moved.dy,moved.sigma_y)} px` : moved?.reason]]) +
      (s.neighbours.length ? table(["Gaia DR3 source", "Separation (″)", "Correlation", "Amplitude (MJy/sr)"], s.neighbours.map(v => [
        h(v.gaia_source_id), number(v.separation_arcsec,3), number(v.target_correlation,3), flux(v.amplitude_mjy_sr,v.sigma_mjy_sr)])) :
      para("No neighbour template entered this fit. Uncatalogued light can remain.")) +
      table(["Perturbation", "Offset (px)", "Flux (µJy)", "χ²ν"], s.perturbations.map(v => [
        h(signal(v.test)), `${number(v.dx)}, ${number(v.dy)}`, v.unresolved ? "Unresolved" : flux(v.flux,v.sigma), number(v.chi2_red)])));
}

export function scenePanel(doc, m, detached=false) {
  const s = m?.local_scene, stamp = s?.stamp, check = checkFor(doc,m?.obs_id);
  const reasons = list(check?.reasons);
  const why = para(reasons[0]) + (reasons.length>1 ? details(`Other reasons (${reasons.length-1})`,reasons.slice(1).map(para).join("")) : "");
  if (!stamp) return why || s?.reason ? group("Image checks", why + para(s?.reason)) : "";
  const expected = Math.round(stamp.y-stamp.bottom)*stamp.size + Math.round(stamp.x-stamp.left);
  const focus = scenePixel(stamp,expected);
  const effects=pixelEffects(doc,m);
  const influence=effects?stampPanel(stamp,["omission",effects.combined?"Band Δ S/N":"Fit Δ S/N"],effects.scale,focus,effects):"";
  const scale = Math.max(1e-8, ...stamp.data_mjy_sr.concat(stamp.fitted_mjy_sr).filter(finite).map(Math.abs));
  const probes = `<div class="pixel-tools"><button type="button" data-probe="${expected}">Target</button>
    <button type="button" data-probe="${s.most_influential_pixel.index}">Most influential pixel</button>
    ${effects?`<button type="button" data-probe="${effects.weakest}">Lowest ${effects.combined?"band":"fit"} S/N</button>
      <button type="button" data-probe="${effects.strongest}">Highest S/N</button>
      <button type="button" data-probe="${s.pixel_omissions.max_loss_index}">Largest precision loss</button>`:""}
    ${s.neighbours.map((source,i) => {
      const x = Math.round(source.x-stamp.left), y = Math.round(source.y-stamp.bottom);
      return x>=0 && y>=0 && x<stamp.size && y<stamp.size ? `<button type="button" data-probe="${y*stamp.size+x}" title="Gaia DR3 ${h(source.gaia_source_id)}">Star ${i+1}</button>` : "";
    }).join("")}</div>`;
  return `<section class="scene-inspector" data-scene="${h(m.obs_id)}" data-pixel="${expected}">
    <header><h3>${check?.held?.length ? "Brightness withheld" : "Local image fit"}</h3>
    ${detached ? "" : `<button type="button" class="text-button" data-scene-open>Open linked window ↗</button>`}</header>
    ${why || para(list(s.flags).map(signal).join(" · "))}
    <div class="native-pixels${effects?" four-planes":""}">${bands.map(b => stampPanel(stamp,b,scale,focus)).join("")}${influence}</div>
    <div class="scene-scales">${para(`Background removed · observed and model share asinh ±${number(scale,4)} MJy/sr. Native detector axes.`)}
      <p>Residual and sky grid <b>−5σ</b> <i></i> <b>+5σ</b></p></div>
    ${effects?`<p class="omission-key">${h(effectCaption(effects))} · One pixel removed per fit. ${effects.crosses.length?`◇ ${effects.crosses.length} of ${effects.count} cross S/N 3.`:`All ${effects.count} stay on the same side of S/N 3.`}</p>`:""}
    <output aria-live="off">${h(pixelDescription(stamp,expected))}</output>
    ${effects?`<p data-pixel-effect>${h(pixelEffectText(effects,expected))}</p>`:""}${probes}
    <div class="scene-inference"><div>${modelPanel(m)}</div><div>${gridPanel(s)}</div></div>
    <p class="compact" data-popup-message role="status"></p></section>`;
}

export function bindPixels(root, getDoc, open, probe) {
  let previous=null, effects=null, record=null;
  function set(panel, index, keyboard=false) {
    const m = list(getDoc()?.measurements).find(r => r.obs_id === panel.dataset.scene);
    const stamp = m?.local_scene?.stamp;
    if (!stamp) return;
    const point = scenePixel(stamp,index);
    if (!point) return;
    panel.dataset.pixel = String(index);
    probe?.(m.obs_id,point.x,point.y,point.data);
    panel.querySelectorAll(".probe-cross").forEach(el => el.setAttribute("transform",`translate(${point.u} ${point.v})`));
    const out = panel.querySelector("output");
    out.setAttribute("aria-live", keyboard ? "polite" : "off");
    out.textContent = pixelDescription(stamp,index);
    const extra = panel.querySelector("[data-pixel-effect]");
    if (extra) {
      if (previous!==m || record!==getDoc()) {
        previous=m; record=getDoc(); effects=pixelEffects(record,m);
      }
      extra.setAttribute("aria-live",keyboard?"polite":"off");
      extra.textContent=pixelEffectText(effects,index);
    }
  }
  function point(e) {
    const svg = e.target.closest("[data-stamp]");
    if (!svg) return;
    const box = svg.getBoundingClientRect(), n = svg.viewBox.baseVal.width;
    const x = Math.floor((e.clientX-box.left)*n/box.width), y = Math.floor((e.clientY-box.top)*n/box.height);
    if (x>=0 && y>=0 && x<n && y<n) set(svg.closest("[data-scene]"),(n-1-y)*n+x);
  }
  root.addEventListener("pointermove",point);
  root.addEventListener("pointerdown",point);
  root.addEventListener("click",e => {
    const panel = e.target.closest("[data-scene]");
    if (!panel) return;
    const anchor = e.target.closest("[data-probe]");
    if (anchor) set(panel,Number(anchor.dataset.probe),true);
    if (e.target.closest("[data-scene-open]") && !open(panel.dataset.scene)) {
      panel.querySelector("[data-popup-message]").textContent = "The browser blocked the new window. All pixel tools remain available here.";
    }
  });
  root.addEventListener("keydown",e => {
    if (!e.target.matches("[data-stamp]")) return;
    const panel = e.target.closest("[data-scene]");
    const n = e.target.viewBox.baseVal.width, current = Number(panel.dataset.pixel);
    const x = current%n, row = Math.floor(current/n);
    const next = {ArrowLeft:current-(x>0?1:0),ArrowRight:current+(x<n-1?1:0),ArrowUp:current+(row<n-1?n:0),ArrowDown:current-(row>0?n:0)};
    if (Object.hasOwn(next,e.key)) {
      e.preventDefault(); e.stopPropagation(); set(panel,next[e.key],true);
    }
  });
  return set;
}
