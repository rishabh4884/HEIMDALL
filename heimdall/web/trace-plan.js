import { finite, list, number } from "./records.js";
import { scenePixel } from "./scene-view.js";
import { pixelEffects, pixelEffectText } from "./pixel-effects.js";

const radians=Math.PI/180;
const valid=p=>finite(p?.ra_deg)&&finite(p?.dec_deg)&&p.ra_deg>=0&&p.ra_deg<360&&Math.abs(p.dec_deg)<=90;
const point=p=>valid(p)?{ra:p.ra_deg,dec:p.dec_deg}:null;
const rounded=(n,unit)=>finite(n)?number(n,3)+unit:"—";
const channel=m=>[m.detector?"D"+m.detector:null,finite(m.wavelength_um)?number(m.wavelength_um,5)+" µm":null,
  finite(m.mjd)?"MJD "+number(m.mjd,4):null].filter(Boolean).join(" · ");

// Follow the shortest great circle across the RA seam, including near the poles.
// Only the camera interpolates. Every position, date and spectral sample is recorded.
export function sightline(start, end, t) {
  if (t<=0) return {...start};
  if (t>=1) return {...end};
  const unit=p=>[Math.cos(radians*p.ra)*Math.cos(radians*p.dec),
    Math.sin(radians*p.ra)*Math.cos(radians*p.dec),Math.sin(radians*p.dec)];
  const a=unit(start), b=unit(end);
  const dot=Math.min(1,Math.max(-1,a.reduce((s,x,i)=>s+x*b[i],0)));
  const angle=Math.acos(dot), sine=Math.sin(angle);
  if (dot<-.9999999 || start.span===360 || end.span===360) return {...end};
  const mix=u=>sine<1e-8?u:Math.sin(u*angle)/sine;
  const [x,y,z]=a.map((v,i)=>v*mix(1-t)+b[i]*mix(t));
  const span=Math.exp(Math.log(start.span)*(1-t)+Math.log(end.span)*t);
  return {ra:(Math.atan2(y,x)/radians+360)%360,dec:Math.atan2(z,Math.hypot(x,y))/radians,span};
}

export function separation(a,b) {
  const dx=(b.ra-a.ra)*radians/2, dy=(b.dec-a.dec)*radians/2;
  const h=Math.sin(dy)**2+Math.cos(radians*a.dec)*Math.cos(radians*b.dec)*Math.sin(dx)**2;
  return 7200*Math.asin(Math.sqrt(Math.min(1,Math.max(0,h))))/radians;
}

function repeatFor(doc, id) {
  return list(doc?.analyses?.variability?.signed_repeats?.bands).find(b=>
    b.n_epochs>=2 && list(b.rows).some(r=>r.obs_id===id));
}

export function tracePlan(doc,focus) {
  const flag=focus?.flag;
  if (!doc || !flag || flag.kind!=="observation" ||
      (focus.report && focus.report.investigation_id!==doc.investigation_id)) return [];
  const m=list(doc.measurements).find(m=>m.obs_id===flag.id);
  const origin=point(m?.expected);
  if (!origin) return [];
  const scene=m.local_scene, stamp=scene?.stamp;
  const size=stamp?.size||11, scale=m.pixel_scale_arcsec||6.2;
  const span=Math.min(.13,Math.max(.018,size*scale/3600*2.3));
  const title=doc.reference?.status==="COORDINATE_ONLY"?"Requested position":"Predicted position";
  const measured=point(m.centroid);
  const summary=m.centroid?.fit_status==="CONVERGED" && measured ?
    `Fitted centre ${number(separation(origin,measured),3)}″ from this position before registration.`:flag.detail;
  const out=[{name:"Position",label:title,anchor:origin,span:.12,detail:channel(m)+" · "+summary}];
  if (stamp) {
    const pixel=scenePixel(stamp,scene.most_influential_pixel?.index);
    const omit=scene.most_influential_pixel;
    const error=finite(omit?.sigma_without_ujy)?` ± ${rounded(omit.sigma_without_ujy,"")}`:"";
    const n=list(stamp.data_mjy_sr).filter(finite).length;
    out.push({name:"Observed",label:"Background removed",overlay:"observed",anchor:origin,span,
      detail:`${n} of ${size*size} detector samples used. The inset shows the fitted area of this exposure in MJy/sr.`});
    out.push({name:"Model",label:"Local model",overlay:"model",anchor:origin,span,
      detail:`Target + sky plane${scene.n_neighbours?` + ${scene.n_neighbours} nearby source${scene.n_neighbours===1?"":"s"}`:""}. Signed fit ${rounded(scene.flux_ujy,"")} ± ${rounded(scene.formal_sigma_ujy," µJy")} · reduced χ² ${number(scene.chi2_red)}.`});
    out.push({name:"Residual",label:pixel?"Largest effect on flux":"Fit residuals",overlay:"residual",anchor:origin,span,pixel,
      detail:pixel?`Omitting pixel (${pixel.x}, ${pixel.y}) gives ${rounded(omit.flux_without_ujy,"")}${error} µJy. Shift ${number(omit.max_change_sigma,2)}σ using the original error. Pixel residual ${number(pixel.residual)}σ.`:
        "Residual is observed minus fitted light in detector noise units. Check surrounding structure."});
    const effects=pixelEffects(doc,m);
    if (effects) {
      const i=effects.highlight, sample=scenePixel(stamp,i);
      const crosses=effects.crosses.length;
      const explanation=crosses ? `S/N 3 crossed in ${crosses} of ${effects.count} omissions here.` :
        `All ${effects.count} omissions here stay on the same side of S/N 3.`;
      out.push({name:"Pixel test",label:`Omit (${sample.x}, ${sample.y})`,overlay:"omission",anchor:origin,span,pixel:sample,
        detail:pixelEffectText(effects,i)+". "+explanation});
    }
  }
  const controls=list(focus.stars).filter(s=>valid(s.position));
  for (const star of controls) {
    const anchor=point(star.position);
    const distance=separation(origin,anchor);
    if (!finite(distance) || distance>900) continue;
    const note=finite(star.logRatio)?` · ln(fit ratio) ${number(star.logRatio,3)}`:"";
    const effect=star.omission?` Without this star ${number(star.omission.ratio)}× expected. ${star.changes?"Review flag changes.":"Review flag unchanged."}`:"";
    out.push({name:"Star "+star.letter,label:`Reference ${star.letter} · ${number(distance,1)}″`,
      anchor,span:Math.max(.08,Math.min(.33,2.75*distance/3600)),star,
      detail:`Gaia DR3 ${star.gaia_source_id} · S/N ${number(star.snr,1)} · reduced χ² ${number(star.chi2_red)}${note}.${effect} ${star.position.origin||""}`});
  }
  const band=repeatFor(doc,flag.id);
  if (band) {
    const label=band.estimate ? `${number(band.estimate.flux_ujy,2)} ± ${number(band.estimate.sigma_ujy,2)} µJy across ${band.n_epochs} visits.` :
      `${band.n_epochs} visits · combined fit withheld.`;
    out.push({name:"Repeats",label:`${number(band.minimum_um,4)}–${number(band.maximum_um,4)} µm`,band:band.band_id,
      anchor:origin,span:.12,detail:`${label} ${list(band.reasons)[0]||"Inspect the individual visits."}`});
  }
  const gap=focus.report?.motion_sampling;
  if (gap?.from_obs && gap.to_obs && [gap.from_obs,gap.to_obs].includes(flag.id)) {
    const id=flag.id===gap.from_obs?gap.to_obs:gap.from_obs;
    const other=list(doc.measurements).find(x=>x.obs_id===id);
    const destination=point(other?.expected);
    if (destination && finite(gap.gap_days)) {
      const distance=separation(origin,destination);
      out.push({name:"Gap",label:"Other epoch · prediction",anchor:destination,span:Math.max(.012,5*distance/3600),
        pair:{a:gap.from_obs,b:gap.to_obs}, detail:`${number(gap.gap_days,1)} d between fitted visits · ${number(distance,2)}″ predicted displacement. Marker only. The underlying exposure has not changed.`});
    }
  }
  return out;
}

// Repeated bands are reachable even when no image-fit or trajectory test qualifies.
export function repeatFindings(doc) {
  const measurements=new Map(list(doc?.measurements).map(m=>[m.obs_id,m]));
  return list(doc?.analyses?.variability?.signed_repeats?.bands).flatMap(b=>{
    const p=b.estimate?.pixel_stress;
    const candidates=list(b.rows).map(r=>measurements.get(r.obs_id)).filter(q=>q?.local_scene?.stamp && valid(q.expected));
    const m=candidates.find(q=>q.obs_id===p?.inspect?.obs_id)||candidates[0];
    if (!m || b.n_epochs<2) return [];
    const anchor=point(m.expected);
    const tag={CHECK_PIXELS:"Sensitive to one pixel",REPEAT_SIGNAL:"Repeated positive fit",CHECK_VISITS:"Visit-dependent fit",CONDITIONAL_LIMIT:"Conditional bound",
      WITHHELD:"Combined fit withheld",REVIEW:"Fit needs review"}[b.status] || "Repeated band";
    const count=`D${b.detector} · ${number(b.minimum_um,4)}–${number(b.maximum_um,4)} µm · ${b.n_epochs} visits`;
    return [{kind:"observation",id:m.obs_id,band:b.band_id,anchor:{...anchor,label:doc.reference?.status==="COORDINATE_ONLY"?"Requested sky position":"Predicted target position"},
      camera:{...anchor,span:.12},title:tag+" · "+count,detail:list(b.reasons)[0]||"Inspect the fits at both times.",
      detector:m.detector,wavelength:m.wavelength_um,status:b.status}];
  }).sort((a,b)=>{
    const priority={CHECK_PIXELS:2,REPEAT_SIGNAL:1};
    return (priority[b.status]||0)-(priority[a.status]||0);
  });
}
