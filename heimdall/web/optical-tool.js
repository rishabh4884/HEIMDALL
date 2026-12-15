import { describe } from "./api.js";
import { opticalSummary, opticalView, visitInfo } from "./optical-view.js";
import { frameSurvey } from "./survey-map.js";

function fresh(radius = 3) {
  return { radius, field: null, selected: "", series: null, visit: 0, band: "G", period: null, error: "" };
}

export function opticalTool({ client, sky, roots, visible, panelWidth, openField, download, pause, focusGaia, openGround, changeStar }) {
  let query, timer, rev = 0, s = fresh(), expanded = false, pending = false;

  function reset() {
    ++rev;
    clearTimeout(timer);
    query = null;
    pending = false;
    s = fresh();
  }
  function sync(subject) {
    reset();
    query = subject.query;
    s.offline = subject.offline;
    if (query) read();
  }
  function render() {
    for (const root of roots()) {
      const b = root.querySelector('[data-optical="toggle"]');
      if (!b) continue;
      b.setAttribute("aria-expanded", String(expanded));
      b.querySelector("small").textContent = opticalSummary(s);
      const region = root.querySelector("[data-optical-content]");
      region.hidden = !expanded;
      region.innerHTML = expanded ? opticalView(s) : "";
    }
    focusGaia(expanded && !!s.field?.sources?.length);
    sky.requestDraw();
  }
  async function read(collect = false) {
    if (pending || !query || !visible()) return;
    const generation = ++rev;
    const series = !!s.selected;
    const req = { ...query, radius: s.radius, ...(series ? { source_id: s.selected } : {}) };
    clearTimeout(timer);
    pending = true;
    s.error = "";
    if (collect) {
      s[series ? "series" : "field"] = { status: "COLLECTING" };
      render();
    }
    try {
      const data = collect ? await client.post("/optical-history", req) :
        await client.get("/optical-history", { params: req, fresh: true });
      if (generation !== rev) return;
      const name = series ? "series" : "field";
      const previous = s[name];
      s[name] = data;
      if (data.status === "COLLECTING") {
        timer = setTimeout(() => read(), 1100);
        if (previous?.status === data.status) return;
      }
      if (series && data.status === "COMPLETED") {
        s.band = data.analysis.default_band;
        s.visit = 0;
        s.period = null;
      }
      if (!series && data.status === "COMPLETED") {
        // Only a resolved, matching ID can select itself, and only from disk.
        const match = data.sources.find(p => p.identity === "SAVED_REFERENCE");
        if (match) return choose(match.source_id, false);
      }
    } catch (e) {
      if (generation !== rev) return;
      s.error = describe(e).message;
    } finally {
      if (generation === rev) pending = false;
    }
    render();
  }
  function fit() {
    focusGaia(true);
    if (s.field?.sources?.length) frameSurvey(sky, [s.field.cone, ...s.field.sources], panelWidth());
  }
  function choose(id, focus = true) {
    if (!s.field?.sources?.some(p => p.source_id === id)) return;
    changeStar?.(id);
    ++rev;
    pending = false;
    clearTimeout(timer);
    s.selected = id;
    s.series = null;
    s.error = "";
    if (focus) { pause(); expanded = true; fit(); }
    render();
    read();
  }
  function visit(n) {
    const visits = s.series?.analysis?.bands?.[s.band]?.visits;
    if (!visits?.[n]) return;
    focusGaia(true);
    s.visit = n;
    for (const root of roots()) {
      const info = root.querySelector("[data-optical-current]");
      if (!info) continue;
      info.innerHTML = visitInfo(s);
      const slider = root.querySelector("[data-optical-slider]");
      slider.value = n;
      slider.setAttribute("aria-valuetext", info.textContent);
      for (const el of root.querySelectorAll('[data-optical="visit"]')) {
        const current = Number(el.dataset.value) === n;
        el.setAttribute("aria-pressed", String(current));
        if (el.matches(".gaia-visit")) el.setAttribute("tabindex", current ? "0" : "-1");
      }
    }
  }
  function act(el) {
    const { optical, value } = el.dataset;
    switch (optical) {
      case "toggle":
        expanded = !expanded;
        if (expanded) pause();
        return render();
      case "search": case "collect": return read(true);
      case "retry": return read();
      case "radius":
        changeStar?.(null);
        ++rev;
        pending = false;
        s = { ...fresh(s.radius === 3 ? 12 : 3), offline: s.offline };
        render();
        return read();
      case "source": return choose(value);
      case "ground":
        if (s.selected && s.series?.status === "COMPLETED" && s.series.source.source_id === s.selected)
          openGround({ ...query, radius: s.radius, source_id: s.selected });
        return;
      case "fit": return fit();
      case "field": {
        const p = s.field.sources.find(r => r.source_id === s.selected);
        if (p) openField(p.ra_deg, p.dec_deg);
        return;
      }
      case "field-export": case "export": {
        const d = optical === "export" ? s.series : s.field;
        return download(JSON.stringify(d, null, 2), `gaia-${d.key}.json`, "application/json");
      }
      case "visit": return visit(+value);
      case "band":
        s.band = value;
        s.period = null;
        s.visit = 0;
        break;
      case "period":
        s.period = +value === 0 ? null : s.series.analysis.bands[s.band].screen.alternatives[+value-1].period_days;
        break;
      default: return;
    }
    const root = el.closest("[data-optical-content]");
    render();
    [...root.querySelectorAll("[data-optical]")].find(x => x.dataset.optical === optical && x.dataset.value === value)?.focus({preventScroll: true});
  }
  function bind(root) {
    root.addEventListener("click", e => {
      const el = e.target.closest("[data-optical]");
      if (el) act(el);
    });
    root.addEventListener("input", e => { if (e.target.matches("[data-optical-slider]")) visit(+e.target.value); });
    root.addEventListener("keydown", e => {
      if (!e.target.matches(".gaia-visit")) return;
      if (["Enter"," "].includes(e.key)) { e.preventDefault(); act(e.target); }
      if (["ArrowLeft","ArrowRight"].includes(e.key)) {
        e.preventDefault();
        visit(s.visit + (e.key === "ArrowLeft" ? -1 : 1));
        e.target.closest("svg").querySelector('[tabindex="0"]')?.focus({preventScroll: true});
      }
    });
  }
  function draw(map, g) {
    if (!expanded || !s.field?.sources?.length) return;
    const c = map.ctx;
    c.save();
    c.font = "600 11px system-ui, sans-serif";
    c.textBaseline = "middle";
    c.textAlign = "center";
    for (const [i, p] of s.field.sources.entries()) {
      const ra = p.ra_deg, dec = p.dec_deg, id = p.source_id;
      const [x,y] = map.xy(ra, dec, g);
      if (!(x >= g.left && x <= g.right && y >= g.top && y <= g.bottom)) continue;
      const focus = s.selected === id;
      const name = `G${i+1}`;
      c.strokeStyle = focus ? "#ecc1ff" : "#bd9cdd";
      c.fillStyle = focus ? "#ecc1ff" : "#170f23";
      c.lineWidth = 1.6;
      c.beginPath();
      c.arc(x, y, focus ? 10 : 6, 0, Math.PI*2);
      c.stroke();
      const tagY = y > g.bottom-42 ? y-21 : y+21;
      c.fillRect(x-16, tagY-9, 32, 18);
      c.fillStyle = focus ? "#24112d" : "#dec4ff";
      c.fillText(name, x, tagY);
      const item = {kind: "survey", id: "gaia:" + id, ra, dec, label: `${name} · Gaia DR3 ${id} · J2016.0`};
      map.points.push({ x, y, item }, { x, y: tagY, item });
    }
    c.restore();
  }
  return { reset, sync, render, draw, bind, choose };
}
