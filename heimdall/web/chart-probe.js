import { finite, list, number } from "./records.js";
import { formatEpoch } from "./timeline.js";

export function pointReading(model, p) {
  const when = model.kind === "spectrum" ? `${number(p.x, 6)} µm${finite(p.mjd) ? " · " + formatEpoch(p.mjd) : ""}` : formatEpoch(p.x);
  const unit = ["motion","residuals"].includes(model.kind) ? "″" : model.kind === "cadence" ? "µm" : "µJy";
  const status = { reference: "Predicted", excluded: "Excluded", limit: "Upper limit", observed: "Measured" }[p.cls];
  const sigma = finite(p.sigma) ? ` ± ${number(p.sigma, 5)}` : "";
  const width = p.yerr ?? p.xerr;
  const band = finite(width) ? ` · width ${number(2*width, 5)} µm` :
    finite(p.wavelength) ? ` · ${number(p.wavelength, 5)} µm` : "";
  return [`${status} · ${number(p.y, 5)}${sigma} ${unit}${band}`, `${when} · ${p.group}`,
    [p.id, ...(p.cls === "excluded" ? list(p.reasons) : [])].join(" · ")];
}

// Use coordinates in the chart's own SVG, including when the plot lives in a second window.
export function chartProbe(root, model, points, active, px, py, bounds) {
  const chart = root.querySelector("svg.chart");
  const target = chart.querySelector(".probe-mark"), ring = target.querySelector("circle"), guide = target.querySelector("path");
  const readout = root.querySelector(".chart-probe");
  const ordered = points.map((p,i) => ({p,i,x:px(p.x),y:py(p.y)})).sort((a,b) => a.x-b.x || a.y-b.y);
  const byIndex = new Map(ordered.map((v,i) => [v.i,i]));
  let current;
  function show(i) {
    if (current === i || !ordered[i]) return;
    current = i;
    const {p,x,y} = ordered[i];
    ring.setAttribute("cx",x);
    ring.setAttribute("cy",y);
    guide.setAttribute("d",`M${bounds.left} ${y}H${x} V${bounds.bottom}`);
    target.setAttribute("visibility","visible");
    readout.dataset.id = p.id;
    const labels = pointReading(model,p);
    labels.forEach((text,i) => readout.children[i].textContent = text);
  }
  const selected = ordered.findIndex(({p}) => active.has(p.id) && p.cls !== "reference");
  show(selected < 0 ? Math.max(0,ordered.findIndex(({p}) => p.cls === "observed")) : selected);
  chart.addEventListener("pointermove", e => {
    const mark = e.target.closest("[data-index]");
    if (mark) { show(byIndex.get(Number(mark.dataset.index))); return; }
    const screen = chart.getScreenCTM();
    if (!screen) return;
    const m = chart.createSVGPoint();
    m.x = e.clientX; m.y = e.clientY;
    const c = m.matrixTransform(screen.inverse());
    if (c.x < bounds.left || c.x > bounds.right || c.y < bounds.top || c.y > bounds.bottom) return;
    let nearest, cost = Infinity;
    ordered.forEach(({x,y}, i) => {
      const d = (c.x-x)**2 + (c.y-y)**2;
      if (d < cost) { nearest = i; cost = d; }
    });
    show(nearest);
  });
  chart.addEventListener("focusin", e => show(byIndex.get(Number(e.target.dataset.index))));
  chart.addEventListener("keydown", e => {
    const index = byIndex.get(Number(e.target.dataset.index));
    if (index == null || e.altKey || e.metaKey || e.ctrlKey) return;
    const next = {ArrowLeft:index-1, ArrowRight:index+1, Home:0, End:ordered.length-1}[e.key];
    if (next == null) return;
    e.stopPropagation();
    e.preventDefault();
    if (ordered[next]) {
      // A linked or background browser window can change activeElement without firing focusin.
      show(next);
      chart.querySelector(`[data-index="${ordered[next].i}"]`)?.focus({preventScroll:true});
    }
  });
}
