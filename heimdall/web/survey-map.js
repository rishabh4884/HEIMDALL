// Sky positions here are catalogue entries. Never interpolate measurements between visits.
import { finite, number } from "./records.js";
import { mjdToDate } from "./timeline.js";

export function surveyMarkers(catalogues) {
  const w = catalogues?.neowise;
  const groups = new Map(), points = [];
  for (const row of w?.matches || []) {
    if (!groups.has(row.visit)) groups.set(row.visit, []);
    groups.get(row.visit).push(row);
  }
  for (const [i, visit] of (w?.visits || []).entries()) {
    const rows = groups.get(visit.index) || [];
    const id = visit.bands.W2.representative || visit.bands.W1.representative;
    const row = rows.find(r => r.id === id) || rows[0];
    if (row) points.push({ id: `visit:${i}`, row, rows, kind: "visit" });
  }
  const mass = catalogues?.["2mass"]?.matches?.[0];
  if (mass) points.push({ id: "mass", kind: "mass", row: mass });
  for (const [i, row] of (w?.other_positions || []).entries()) points.push({ id: `nearby:${i}`, kind: "nearby", row, index: i });
  return points;
}

// Spherical mean and maximum angular radius also work where the track crosses RA 0 or a pole.
export function surveyBounds(points) {
  const rad = Math.PI / 180;
  const vectors = points.filter(p => finite(p.ra_deg) && finite(p.dec_deg)).map(p => {
    const l = p.ra_deg * rad, b = p.dec_deg * rad;
    return [Math.cos(l)*Math.cos(b), Math.sin(l)*Math.cos(b), Math.sin(b)];
  });
  if (!vectors.length) return null;
  const sum = vectors.reduce((v, p) => v.map((x, i) => x + p[i]), [0, 0, 0]);
  const centre = sum.map(x => x / Math.hypot(...sum));
  const radius = vectors.reduce((r, v) => Math.max(r, 2 * Math.asin(Math.min(1, Math.hypot(...v.map((x, i) => x - centre[i])) / 2))), 0);
  return { ra: Math.atan2(centre[1], centre[0]) / rad, dec: Math.asin(centre[2]) / rad, radius: radius / rad };
}

export function frameSurvey(sky, points, panelWidth) {
  const b = surveyBounds(points);
  if (!b) return;
  const g = sky.geometry();
  const covered = panelWidth < g.w - 260 ? panelWidth : 0;
  const gutter = covered || g.w > 740 ? 125 : 0;
  const extent = Math.max(130, Math.min(g.w - covered - gutter - 65, g.h - 215));
  const span = Math.max(.0019, 2.5 * b.radius) * Math.min(g.w, 2 * g.h) / extent;
  sky.setView(b.ra, b.dec, span);
  if (covered) {
    const c = sky.world(g.cx + (covered - gutter) / 2, g.cy);
    if (c) sky.setView(...c, span);
  }
}

export function surveyMarkerLabel(mark, row) {
  if (mark.kind === "nearby") return `Position ${mark.index + 1} · ${row.visits} visits`;
  const name = mark.kind === "mass" ? "2MASS" : "NEOWISE";
  const usable = Object.values(row.bands).filter(b => b.accepted).length;
  return `${name} · ${mjdToDate(row.mjd).toISOString().slice(0, 10)}${usable ? "" : " · excluded"}`;
}

export function drawSurvey(sky, g, marks, active, chosen) {
  const c = sky.ctx;
  c.save();
  c.font = "600 12px system-ui, sans-serif";
  c.textAlign = "center";
  c.textBaseline = "middle";
  for (const mark of [...marks.filter(m => m !== active), ...(active ? [active] : [])]) {
    const current = mark === active;
    const row = current && chosen || mark.row, ra = row.ra_deg, dec = row.dec_deg;
    const [x, y] = sky.xy(ra, dec, g);
    if (!(x >= g.left && x <= g.right && y >= g.top && y <= g.bottom)) continue;
    const label = surveyMarkerLabel(mark, row);
    const nearby = mark.kind === "nearby";
    const colour = nearby ? "#a4caff" : mark.kind === "mass" ? "#f0ccff" : "#91d7ff";
    const good = nearby || Object.values(row.bands).some(b => b.accepted);
    c.strokeStyle = colour;
    c.fillStyle = good && !nearby ? colour : "#101426";
    c.lineWidth = 1.6;
    c.beginPath();
    if (nearby) c.rect(x - 9, y - 9, 18, 18);
    else if (mark.kind === "mass") {
      c.moveTo(x, y - 7); c.lineTo(x + 7, y); c.lineTo(x, y + 7); c.lineTo(x - 7, y); c.closePath();
    } else c.arc(x, y, current ? 4.5 : 3.2, 0, Math.PI*2);
    c.fill(); c.stroke();
    if (nearby) { c.fillStyle = colour; c.fillText(mark.index + 1, x, y + .5); }
    sky.points.push({ x, y, item: { kind: "survey", id: mark.id, ra, dec, label: `${label} · ${number(ra,6)}°, ${number(dec,6)}°` } });
    if (!current) continue;
    c.strokeStyle = "#e3e9ff";
    c.lineWidth = 1.3;
    c.beginPath(); c.arc(x, y, nearby ? 15 : 11, 0, Math.PI*2); c.stroke();
    if (finite(row.predicted_ra_deg) && finite(row.predicted_dec_deg)) {
      const [u, v] = sky.xy(row.predicted_ra_deg, row.predicted_dec_deg, g);
      if (Math.hypot(u - x, v - y) > 4) {
        c.strokeStyle = "#92d2ff";
        c.setLineDash([3, 4]); c.beginPath(); c.moveTo(x, y); c.lineTo(u, v); c.stroke(); c.setLineDash([]);
        c.beginPath(); c.moveTo(u-5, v); c.lineTo(u+5, v); c.moveTo(u, v-5); c.lineTo(u, v+5); c.stroke();
      }
    }
    const width = c.measureText(label).width + 16;
    const cx = Math.max(g.left + width/2, Math.min(x, g.right - width/2)), cy = y < 118 ? y + 33 : y - 33;
    c.fillStyle = "#0e1020ef"; c.fillRect(cx-width/2, cy-12, width, 24);
    c.fillStyle = "#ecedff"; c.fillText(label, cx, cy);
  }
  c.restore();
}
