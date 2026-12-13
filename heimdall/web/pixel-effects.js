// Each cell references a saved conditional refit. The residual map and
// the effect on estimated signal-to-noise are different quantities.
import { finite, list, number } from "./records.js";

export function pixelEffects(doc,m) {
  const scene=m?.local_scene, stamp=scene?.stamp, omitted=scene?.pixel_omissions;
  if (!stamp || omitted?.method!=="joint_pixel_omissions/1") return null;
  const n=stamp.size**2, fs=omitted.flux_ujy, ss=omitted.sigma_ujy;
  if (![fs,ss,stamp.data_mjy_sr].every(a=>Array.isArray(a) && a.length===n) ||
      !finite(scene.formal_sigma_ujy) || scene.formal_sigma_ujy<=0 || !finite(scene.snr)) return null;
  const valid=stamp.data_mjy_sr.map(finite);
  if (valid.filter(Boolean).length!==omitted.n || !omitted.n || valid.some((ok,i)=>ok ?
      !finite(fs[i]) || !finite(ss[i]) || ss[i]<scene.formal_sigma_ujy*(1-1.e-10) || !finite(fs[i]/ss[i]) :
      fs[i]!==null || ss[i]!==null)) return null;
  const bands=list(doc?.analyses?.variability?.signed_repeats?.bands).filter(b=>
    list(b.rows).some(r=>r.obs_id===m.obs_id));
  const b=bands.length===1 ? bands[0] : null;
  const test=b?.estimate?.pixel_stress;
  const row=list(test?.exposures).find(r=>r.obs_id===m.obs_id);
  const a=row?.snr_by_pixel;
  const combined=row?.coverage==="ALL_PIXELS" && row.n_tests===omitted.n && finite(test?.reference?.snr) &&
    Array.isArray(a) && a.length===n && a.every((v,i)=>valid[i]?finite(v):v===null);
  const original=combined ? test.reference.snr : scene.snr;
  const values=valid.map((v,i)=>v?(combined?a[i]:fs[i]/ss[i]):null);
  const change=values.map(v=>finite(v)?v-original:null);
  const loss=valid.map((v,i)=>v?Math.max(0,1-(scene.formal_sigma_ujy/ss[i])**2):null);
  const indices=values.map((v,i)=>i).filter(i=>valid[i]);
  const weakest=indices.reduce((a,b)=>values[a]<=values[b]?a:b);
  const strongest=indices.reduce((a,b)=>values[a]>=values[b]?a:b);
  const influential=indices.reduce((a,b)=>Math.abs(change[a])>=Math.abs(change[b])?a:b);
  const highlight=combined && test.inspect?.obs_id===m.obs_id && indices.includes(test.inspect.index) ?
    test.inspect.index : influential;
  const extremes=Math.max(...change.filter(finite).map(Math.abs));
  const scale=Math.max(.25,Math.ceil(extremes*4)/4);
  const crosses=indices.filter(i=>(original>=3)!==(values[i]>=3));
  return {combined:!!combined, original, values, change, loss, scale, crosses, weakest, strongest, highlight,
    flux:fs, sigma:ss, count:indices.length, label:combined?"Band":"Local fit",
    bandId:combined?b.band_id:null};
}

export function pixelEffectText(p,i,short=false) {
  if (!p || !finite(p.values[i])) return "";
  const v=number(p.values[i],2);
  const snr=`${p.label} S/N ${number(p.original,2)} → ${v}`;
  const formal=`${number(100*p.loss[i],1)}% of local flux information lost`;
  if (short) return snr+" · "+formal;
  return `Without this pixel · ${snr} · local fit ${number(p.flux[i],2)} ± ${number(p.sigma[i],2)} µJy · ${formal}`;
}

export function effectCaption(p) {
  return `Δ S/N · ${p.combined?"combined band":"one exposure"} · ±${number(p.scale,2)} · blue + / violet −`;
}
