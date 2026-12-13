import { empty, finite, h, number } from "./records.js";
import { formatEpoch, mjdToDate } from "./timeline.js";

const modes = {side:"Pair",wipe:"Wipe",blink:"Blink",difference:"Difference"};
const frames = {sky:"Fixed sky",registered:"Gaia field",track:"Predicted track",registered_track:"Track + Gaia"};
const selected = (actual,value) => actual===value ? "selected" : "";
const iso = value => mjdToDate(value)?.toISOString().slice(0,10) || "Date unknown";
const wave = value => finite(value) ? number(value,4)+" µm" : "λ unknown";
const pairID = i => i ? "B" : "A";

function picker(t, key) {
  const active = t.ctx.candidates.find(c => c.obs_id===t.pair[key]);
  return `<label><span><b>${key.toUpperCase()}</b> ${iso(active?.mjd)} · D${h(active?.detector ?? "–")} · ${wave(active?.wavelength_um)}</span>
    <select name="twin-${key}" aria-label="Image ${key.toUpperCase()}" title="${h(active?.obs_id)}">${t.ctx.candidates.map(o =>
      `<option value="${h(o.obs_id)}" ${selected(o.obs_id,t.pair[key])}>${h(o.obs_id)} · D${h(o.detector ?? "–")} · ${wave(o.wavelength_um)} · ${iso(o.mjd)} · MJD ${number(o.mjd,4)}${o.series?` · ${h(o.series)}`:""}</option>`).join("")}</select></label>`;
}

function controls(t) {
  const d=t.data, opts=t.opts;
  return `<div class="pair-pickers">${picker(t,"a")}<button type="button" class="quiet" data-twin="swap" aria-label="Swap images A and B" title="Swap images">⇄</button>${picker(t,"b")}</div>
    <div class="pair-modes">
      <div class="segmented" role="group" aria-label="Comparison mode">${Object.entries(modes).map(([k,v])=>
        `<button type="button" data-twin="${k}" aria-pressed="${opts.mode.startsWith(k)}" ${k==="difference"&&!d?.difference?'disabled aria-describedby="twin-diff-why"':""}>${v}</button>`).join("")}</div>
      <select aria-label="Alignment frame" name="twin-frame" ${!d?"disabled":""}>${Object.entries(frames).map(([k,v])=>
        `<option value="${k}" ${selected(opts.frame,k)} ${d&&!d.alignment.available.includes(k)?"disabled":""}>${v}</option>`).join("")}</select>
      <select aria-label="Field width" name="twin-size">${[132,240,360,540].map(n=>`<option ${selected(opts.size,n)} value="${n}">${n}″</option>`).join("")}</select>
    </div>`;
}

function image(t,i) {
  const {mode,divider}=t.opts, n=t.data.grid.npix, wipe=mode==="wipe", side=mode==="side";
  const name = side ? pairID(i) : mode==="difference" ? "B − A" : mode==="blink" ? "Blink" : "A / B";
  const canvas = layer=>`<canvas data-layer="${layer}" data-view="${i}" width="${n}" height="${n}" role="img" aria-label="${name}, north up, east left"></canvas>`;
  return `<figure class="twin-view">
    <div class="twin-frame" data-frame="${i}" tabindex="0" role="group" aria-label="${name} image. Arrow keys move the pixel probe, Home centres it, plus and minus zoom.">
      ${canvas(i)}${wipe?`<div class="pair-reveal">${canvas(1)}</div><div role="slider" tabindex="0" aria-label="A and B divider" aria-valuenow="${Math.round(divider*100)}" aria-valuemin="0" aria-valuemax="100" class="pair-divider"><i>‹ ›</i></div>`:""}
      <span class="pair-cross" aria-hidden="true"></span>
      ${[0,1].map(j=>`<span class="pair-prediction" data-origin="${j}" aria-hidden="true"></span>`).join("")}
      <span class="twin-compass" aria-hidden="true">N↑ E←</span>
      <span class="pair-id" data-image-id>${name}</span><span class="pair-scale" aria-hidden="true"></span>
    </div><figcaption><span>${side?`<button type="button" class="text-button" data-twin="locate" data-view="${i}">Show ${name} on sky</button>`:
        wipe?"Drag the divider":mode==="difference"?"B − A · formal σ":'<span id="blink-label"></span>'}</span>
      <span class="twin-zoom">
        <button type="button" data-twin="zoom-out" data-view="${i}" aria-label="Zoom ${name} out">−</button>
        <button type="button" data-twin="reset" data-view="${i}" aria-label="Reset ${name} zoom">1×</button>
        <button type="button" data-twin="zoom-in" data-view="${i}" aria-label="Zoom ${name} in">+</button>
      </span></figcaption>
    </figure>`;
}

function dualFields(t) {
  const d=t.data,opts=t.opts,cmp=d.comparability,dt=Math.abs(d.images[1].mjd-d.images[0].mjd);
  const info = cmp.reasons.length ? cmp.reasons.join(" · ") : `${number(100*cmp.n_valid/d.grid.npix**2,1)}% direct coverage${cmp.n_outside_band?` · ${cmp.n_outside_band} outside band`:""}`;
  const track=d.alignment.predicted_displacement_arcsec;
  const alt=t.alternative;
  const advice=alt ? `<button class="text-button" type="button" data-twin="match" title="${h(alt.b.obs_id)}">Try ${alt.a.obs_id===t.pair.a?"B":"pair"} · ${wave(alt.b.wavelength_um)} →</button>` : "";
  return `<div class="pair-summary" id="twin-diff-why">
    <span>${finite(dt)?`${number(dt,2)} d · `:""}${finite(track)&&track>.001?`${number(track,2)}″ predicted · `:""}${h(info)}</span>
    ${!d.difference?advice || '<span>Use Wipe or Blink to compare structure.</span>':""}</div>
    ${d.alignment.fallback?`<p class="compact">${h(d.alignment.fallback)}</p>`:""}
    ${opts.frame.includes("track")?'<p class="compact">Following the prediction moves the surrounding stars. Each coordinate below refers to its own exposure.</p>':""}
    ${t.followMessage?`<p class="compact pair-follow">${h(t.followMessage)}</p>`:""}`;
}

function subtraction(t) {
  const d=t.data,kind=t.opts.method, selectedDiff=kind==="psf"?d.psf_difference:d.difference;
  const ack=t.opts.mode==="difference-ack";
  const field=selectedDiff.field_check;
  const masked=t.planes[kind].mask.at(Math.floor(d.grid.npix**2/2));
  const blockers=Object.entries(d.grid.difference_mask_bits).filter(([bit])=>Number(bit)&masked).map(([,text])=>text);
  const stats=field.width_sigma==null?"Too little surrounding sky to check the spread.":
    `Field spread ${number(field.width_sigma,2)}σ over ${field.n_locations} locations${field.review?". The field also shows residuals. Inspect pointing, sky and response.":""}`;
  return `<div class="pair-method"><div class="segmented" role="group" aria-label="Difference method">
      <button data-twin="raw" type="button" aria-pressed="${kind==="raw"}">Direct</button>
      <button data-twin="psf" type="button" aria-pressed="${kind==="psf"}" ${d.psf_difference?"":"disabled"}>Cross-convolve PSFs</button>
    </div><span>${number(100*(1-selectedDiff.masked_fraction),1)}% usable</span></div>
    ${d.psf_unavailable?`<p class="compact">${h(d.psf_unavailable)}</p>`:""}
    <div class="diff-disclosure" role="note">
      <strong>${kind==="raw"?"Not PSF-matched":"Central PSFs only"} · display only</strong>
      ${h(selectedDiff.disclosure)}
      ${ack?`<p>${h(stats)}</p><button class="quiet" type="button" data-twin="ack">Show display subtraction</button>`:""}
    </div>
    ${masked?`<div class="pair-blocker">Centre · ${h(blockers.join(" · "))} <button class="text-button" type="button" data-twin="search">Find clear centre →</button></div>`:""}
    ${ack?"":`<div class="pair-key"><span>−5σ</span><i></i><span>+5σ</span><span>Hatched · withheld</span></div>
      <p class="compact">${h(stats)}</p>`}`;
}

function displaySettings(t) {
  const o=t.opts, isDiff=o.mode==="difference";
  const check=(k,label)=>`<label><input type="checkbox" name="twin-${k}" ${o[k]?"checked":""}> ${label}</label>`;
  return `<div class="pair-settings">
    ${isDiff?"":`<select aria-label="Display stretch" name="twin-stretch"><option value="common" ${selected(o.stretch,"common")}>Shared stretch</option><option value="own" ${selected(o.stretch,"own")}>Per image</option></select>`}
    ${o.mode==="side"?check("linked","Link zoom"):""}${isDiff?"":check("mask","Exclusions")}
    ${t.data.alignment.frames.some(f=>f.expected_arcsec)?check("markers","Predictions"):""}
    ${check("follow","B follows time")}
    ${o.mode!=="side"?[0,1].map(i=>`<button type="button" class="text-button" data-twin="locate" data-view="${i}">Sky ${pairID(i)}</button>`).join(""):""}
  </div>`;
}

function metadata(t) {
  const d=t.data,cmp=d.comparability,alignment=d.alignment;
  const rows=[["Observation", "obs_id"],["Detector","detector"],["MJD UTC","mjd"],["λ at centre (µm)","wavelength_um"],
    ["Bandwidth (µm)","bandwidth_um"],["λ source","wavelength_source"],["Release","release"],["Pipeline","pipeline_version"],
    ["PSF FWHM (″)","psf_fwhm_arcsec"],["PSF model","psf_model"],["Native pixel (″)","native_pixel_arcsec"],
    ["Units","bunit"],["Coverage","coverage_fraction"],["Usable fraction","usable_fraction"],["SHA-256","sha256"]];
  const vector=(v,digits=3)=> v?v.map(x=>number(x,digits)).join(", "):"—";
  const tableRow=(label,items)=>`<tr><th scope="row">${label}</th>${items.map(v=>`<td>${h(v)}</td>`).join("")}</tr>`;
  const sub=t.opts.method==="psf"?d.psf_difference:d.difference;
  return `<details class="twin-status" data-keep="registration">
    <summary>Alignment, masks &amp; uncertainty</summary>
    <p class="record-kind">${h(cmp.status)} · ${h(cmp.basis)}</p>
    <p class="compact">${h(cmp.series?.series_id || "Image pair")}${cmp.series?.status ? ` · ${h(cmp.series.status)} for time analysis`:""} · λ tolerance ${number(cmp.tolerance_fraction)} × narrower bandwidth</p>
    ${[...alignment.constraints,...(sub?.limitations||cmp.limitations)].map(v=>`<p class="compact">${h(v)}</p>`).join("")}
    ${sub?`<p class="compact">Sky A, B (MJy/sr) · ${vector(sub.backgrounds_mjy_sr,5)}</p>
      <p class="compact">${h(sub.field_check.interpretation)} Sampling every ${number(sub.field_check.spacing_arcsec)}″ beyond ${number(sub.field_check.exclusion_arcsec)}″.</p>
      ${sub.kernels?`<p class="compact">Retained stamp mass · ${[sub.kernels.A,sub.kernels.B].map(k=>number(k.retained_fraction_of_stamp*100,2)+"%").join(" / ")} · required support ${sub.kernels.minimum_support*100}%</p>`:""}
      <ol>${sub.preparation.map(step=>`<li>${h(step)}</li>`).join("")}</ol>`:""}
    <p class="compact">${h(d.display_note)} Exclusions appear in pink. Hatching marks missing or withheld values.</p>
    <p class="compact">${d.grid.npix} × ${d.grid.npix} · ${number(d.grid.pixel_arcsec,4)}″ per grid point · ${h(d.grid.orientation)}</p>
    <table class="twin-meta"><thead><tr><th scope="col">Exposure</th><th scope="col">A</th><th scope="col">B</th></tr></thead><tbody>
      ${rows.map(([k,key])=>tableRow(k,d.images.map(im=>finite(im[key])?number(im[key],7):im[key]??"—"))).join("")}
      ${tableRow("Stretch (MJy/sr)",d.images.map(im=>vector(t.opts.stretch==="common"?d.common_stretch:im.display.own_stretch)))}
      ${tableRow("Gaia controls",alignment.frames.map(f=>f.controls_used))}
      ${tableRow("Shift E, N (″)",alignment.frames.map(f=>vector(f.registration_arcsec)))}
      ${tableRow("Shift RMS (″)",alignment.frames.map(f=>number(f.registration_rms_arcsec,4)))}
      ${tableRow("Sample centre (°)",alignment.frames.map(f=>vector(f.sample_centre_deg,7)))}
      ${tableRow("Predicted E, N (″)",alignment.frames.map(f=>vector(f.expected_arcsec)))}
      ${tableRow("Fitted E, N (″)",alignment.frames.map(f=>vector(f.centroid_arcsec)))}
    </tbody></table>
    <button class="text-button" type="button" data-twin="export">Export pair, numerical planes and masks</button>
    </details>`;
}

export function twinHTML(t,popped) {
  const {ctx:c,data:d,opts:o}=t;
  const heading=`<header class="pair-heading"><div><h2 id="twin-heading"><svg><use href="#i-twin"></use></svg>Compare images</h2>
    <span title="${h(c?.investigation)}">${h(c?.name||"Sky")}</span></div>
    <button type="button" class="text-button" data-twin="${popped?"dock":"window"}">${popped?"Dock ↙":"Open window ↗"}</button></header>`;
  if (!c || c.candidates.length<2 || !c.centre) return heading+empty(c?.loading?"Reading the new investigation…":"Choose an investigation with a sky position and two local images.");
  const head=heading+ (t.blocked?empty("Window blocked. Use these controls here or allow pop-ups and try again."):"")+
    (c.synthetic||d?.images.some(im=>im.synthetic)?'<p class="synthetic-flag">SYNTHETIC · NOT REAL DATA</p>':"")+controls(t);
  if (t.loading) return head+`<div class="pair-loading" role="status">${h(t.working||"Aligning local images…")} ${t.working?'<button class="text-button" type="button" data-twin="cancel-search">Stop</button>':""}</div>`;
  if (t.error) return head+empty(t.error.status===404?"An exact file is missing locally. Select another exposure or retrieve the original cutout.":t.error.message,true)+
    '<button data-twin="retry" type="button" class="text-button">Retry alignment</button>';
  if (!d) return head;
  const blink=o.mode==="blink", ack=o.mode==="difference-ack";
  return head+dualFields(t)+(o.mode.startsWith("difference")?subtraction(t):"")+`<div class="pair-layout ${o.mode==="side"?"":"single"}"><div>
    ${ack?"":`<div class="twin-views" data-mode="${o.mode}">${image(t,0)}${o.mode==="side"?image(t,1):""}</div>
      ${blink?`<div class="pair-play">
        <button type="button" class="quiet" data-twin="blink-toggle" aria-pressed="false">Start blink</button>
        <button type="button" class="text-button" data-twin="blink-step">Show other image</button>
        <select name="twin-speed" aria-label="Blink interval">${[400,700,1200,2000].map(ms=>`<option value="${ms}" ${selected(ms,o.blinkMs)}>${ms/1000} s</option>`).join("")}</select>
      </div>`:""}
      ${displaySettings(t)}`}
    </div><div class="pair-inspect">
      ${ack?"":`<div class="pair-probe" aria-live="off"><div class="pair-point"><span data-read="position"></span>
        <button class="text-button" type="button" data-twin="centre">Centre</button></div>
        ${[0,1].map(i=>`<div class="pair-read"><b>${pairID(i)}</b><div><span data-read="light${i}"></span><small data-read="coords${i}"></small></div></div>`).join("")}
        ${o.mode==="difference"?'<div class="pair-read"><b>Δ</b><span data-read="delta"></span></div>':""}
      </div>`}
      <div class="pair-matches">${t.alternative && d.difference?`<button class="text-button" type="button" data-twin="match">${t.alternative.a.obs_id===t.pair.a?"Next match for A":"Next matched pair"} · ${wave(t.alternative.b.wavelength_um)} →</button>`:""}
        ${d.difference && !o.mode.startsWith("difference") ? '<button class="text-button" type="button" data-twin="search">Find clear centre</button>' : ""}
        ${t.searchNote?`<p class="compact" role="status">${h(t.searchNote)}</p>`:""}
        ${t.previous?'<button class="text-button" type="button" data-twin="undo-pair">Restore original pair</button>':""}</div>
      ${t.checked?.length?`<details><summary>Centre checks · ${t.checked.length}</summary>
        ${t.checked.map(r=>`<p class="compact">${h(r.a)} / ${h(r.b)} · ${h(r.why)}</p>`).join("")}</details>`:""}
      ${metadata(t)}
    </div></div>`;
}

export function blinkLabel(t) {
  return `${pairID(t.blinkFrame)} · ${formatEpoch(t.data.images[t.blinkFrame].mjd)}`;
}
