import { describe } from "./api.js";
import { companion } from "./linked-window.js";
import { frameSurvey } from "./survey-map.js";
import { date, scanPlot } from "./ground-plots.js";
import {
  beginSeries,
  chooseNight,
  chooseRow,
  chosenDetail,
  currentPeriod,
  exposureTable,
  filtered,
  groundView,
  nearest,
  perPage,
  plots,
  reading,
  yearPlot,
} from "./ground-view.js";

// Only the selected row is drawn on the sky. Never connect different filters,
// independent IDs, or a rejected exposure to a fitted track.
export function drawGround(map, g, v) {
  const r = v?.rows.get(v.expid);
  if (!r) return;
  const [x, y] = map.xy(r.ra, r.dec, g),
    [a, b] = map.xy(r.expected_ra, r.expected_dec, g);
  if (!(x >= g.left && x <= g.right && y >= g.top && y <= g.bottom)) return;
  const ctx = map.ctx,
    excluded = r.reasons.length > 0;
  ctx.save();
  ctx.strokeStyle = excluded ? "#d79dfb" : "#95d8ff";
  ctx.lineWidth = 1.7;
  ctx.beginPath();
  ctx.arc(x, y, 8, 0, 2 * Math.PI);
  ctx.stroke();
  if (a >= g.left && a <= g.right && b >= g.top && b <= g.bottom) {
    ctx.strokeStyle = "#e0bdff";
    ctx.beginPath();
    ctx.moveTo(a - 5, b);
    ctx.lineTo(a + 5, b);
    ctx.moveTo(a, b - 5);
    ctx.lineTo(a, b + 5);
    ctx.stroke();
    if (Math.hypot(x - a, y - b) > 14) {
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(a, b);
      ctx.stroke();
    }
  }
  const text = `ZTF ${v.s.filtercode} · ${date(r.mjd)}${excluded ? " · excluded" : ""}`;
  ctx.font = "600 11px system-ui, sans-serif";
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  const w = ctx.measureText(text).width + 16,
    lx = Math.max(g.left + w / 2, Math.min(g.right - w / 2, x));
  const ly = y < g.top + 35 ? y + 22 : y - 22;
  ctx.fillStyle = "#101425";
  ctx.fillRect(lx - w / 2, ly - 10, w, 20);
  ctx.fillStyle = excluded ? "#e3b8ff" : "#bde7ff";
  ctx.fillText(text, lx, ly);
  ctx.restore();
  const item = {
    kind: "survey",
    id: "ztf:" + r.expid,
    ra: r.ra,
    dec: r.dec,
    label: text + ` · ${r.separation_arcsec.toFixed(3)}″ from + expected`,
  };
  map.points.push({ x, y, item }, { x: lx, y: ly, item });
}

export function groundTool({ client, sky, panelWidth, download, openSurveys, pause }) {
  let subject = null,
    local = null,
    stamp = 0,
    timer = null,
    waiting = false,
    info = {},
    root = null,
    gen;
  const native = companion({
    title: "ZTF DR24",
    className: "ztf-window",
    width: 1040,
    height: 820,
    mount(view) {
      mount(view.root);
    },
    dispose(view) {
      if (view.root === root) dispose();
    },
  });
  const select = q => root?.querySelector(q);
  function clear() {
    ++stamp;
    clearTimeout(timer);
    waiting = false;
    info = {};
    sky.requestDraw();
  }
  function dispose() {
    clear();
    root = null;
    subject = null;
    local?.remove();
    local = null;
  }
  function close() {
    const win = native.current()?.win;
    dispose();
    win?.close();
  }
  function mount(element) {
    root = element;
    root.classList.add("ztf");
    root.addEventListener("click", click);
    root.addEventListener("input", e => {
      if (e.target.matches("[data-ztf-slider]")) setNight(+e.target.value);
    });
    root.addEventListener("change", change);
    root.addEventListener("keydown", keydown);
  }
  function showWindow() {
    if (local) {
      local.focus();
      return;
    }
    if (native.open()) return;
    // A popup blocker should never make the measurements inaccessible.
    local = document.createElement("dialog");
    local.className = "ztf-local";
    local.addEventListener("cancel", e => {
      e.preventDefault();
      close();
    });
    document.body.append(local);
    mount(local);
    local.show();
  }
  function paint() {
    if (!root) return;
    root.innerHTML = groundView(info);
    if (native.current()) root.ownerDocument.title = `${info.query?.source_id || info.name} · ZTF DR24 · HEIMDALL`;
    sky.requestDraw();
  }
  function follow(s, g, star = null) {
    const was = !!root && gen === g && info.query && JSON.stringify(info.query) === JSON.stringify(star || s.query);
    subject = s;
    gen = g;
    if (was) return;
    clear();
    info = { name: s.name, offline: s.offline, disabled: s.disabled, query: star || s.query };
    if (!root) return;
    if (local) local.scrollTop = 0;
    else root.ownerDocument.defaultView.scrollTo(0, 0);
    paint();
    if (info.query) read();
  }
  function open(s, g, star) {
    pause();
    showWindow();
    follow(s, g, star);
  }
  // Updates never trigger network collection. A new investigation invalidates
  // both the image marker and outstanding reads for the previous field.
  function sync(s, g) {
    if (
      root &&
      (gen !== g || s.loading !== subject?.loading || JSON.stringify(s.query) !== JSON.stringify(subject?.query))
    )
      follow(s, g);
  }
  function starChanged(id) {
    if (root && info.query?.source_id && id !== info.query.source_id) follow(subject, gen);
  }
  async function read(collect = false, extended = false) {
    if (!root || waiting || !info.query) return;
    const token = ++stamp,
      q = info.query;
    clearTimeout(timer);
    waiting = true;
    info.error = "";
    if (collect) {
      info.data = { ...info.data, status: "COLLECTING", active: "objects" };
      paint();
    }
    try {
      const d = collect
        ? await client.post("/ground-history", extended ? { ...q, long_wait: true } : q)
        : await client.get("/ground-history", { params: q, fresh: true });
      if (token !== stamp) return;
      const before = info.data;
      info.data = d;
      if (d.status === "COLLECTING") {
        timer = setTimeout(() => read(), 1800);
        if (before?.status === d.status && before.active === d.active && before.key === d.key) return;
      }
      if (d.status === "COMPLETED") info.view = beginSeries(d);
    } catch (e) {
      if (token !== stamp) return;
      info.error = describe(e).message;
    } finally {
      if (stamp === token) waiting = false;
    }
    paint();
  }
  function locate() {
    const v = info.view,
      r = v?.rows.get(v.expid);
    const points = r
      ? [
          { ra_deg: r.ra, dec_deg: r.dec },
          { ra_deg: r.expected_ra, dec_deg: r.expected_dec },
        ]
      : [info.data.subject];
    pause();
    frameSurvey(sky, points, panelWidth());
  }
  function rows(refocus) {
    const element = select("[data-ztf-rows]");
    if (!element) return;
    element.innerHTML = exposureTable(info.view);
    if (refocus) select(refocus)?.focus({ preventScroll: true });
  }
  function point(plot, key, id) {
    const old = plot.querySelector('[tabindex="0"]');
    const next = id != null ? plot.querySelector(`[data-ztf-${key}="${id}"]`) : null;
    if (old === next && old?.getAttribute("aria-pressed") === "true") return;
    const halo = plot.querySelector(".ztf-halo");
    for (const coordinate of ["cx", "cy"]) halo?.setAttribute(coordinate, next?.getAttribute(coordinate) ?? "-100");
    if (old) {
      old.setAttribute("aria-pressed", "false");
      old.setAttribute("tabindex", "-1");
    }
    if (next) {
      next.setAttribute("aria-pressed", "true");
      next.setAttribute("tabindex", "0");
    } else plot.querySelector(`[data-ztf-${key}]`)?.setAttribute("tabindex", "0");
  }
  function refresh(oldYear) {
    const v = info.view,
      n = v.s.nights[v.night];
    const val = (q, s) => {
      const el = select(q);
      if (el) el.value = s;
    };
    const html = (q, s) => {
      const el = select(q);
      if (el) el.innerHTML = s;
    };
    val("[data-ztf-date]", n ? date(n.mjd) : "");
    val("[data-ztf-slider]", v.night ?? 0);
    val("[data-ztf-count]", `${n ? v.night + 1 : "—"} / ${v.s.nights.length}`);
    select("[data-ztf-slider]")?.setAttribute(
      "aria-valuetext",
      n ? `${date(n.mjd)} · ${n.mag.toFixed(4)} mag` : "Excluded exposure"
    );
    for (const el of root.querySelectorAll('[data-ztf="move"]'))
      el.disabled = v.night === (+el.dataset.value < 0 ? 0 : v.s.nights.length - 1);
    for (const el of root.querySelectorAll('[data-ztf="exposure"]'))
      el.setAttribute("aria-pressed", String(el.dataset.value === v.expid));
    const focus = select("[data-ztf-member]") === root.ownerDocument.activeElement;
    html("[data-ztf-reading]", reading(v));
    if (focus) select("[data-ztf-member]")?.focus({ preventScroll: true });
    html("[data-ztf-position]", chosenDetail(v));
    if (oldYear !== v.year) {
      html("[data-ztf-year-plot]", yearPlot(v));
      for (const el of root.querySelectorAll('[data-ztf="year"]'))
        el.setAttribute("aria-pressed", String(+el.dataset.value === v.year));
    }
    for (const plot of root.querySelectorAll("[data-ztf-plot]"))
      if (plot.dataset.ztfPlot === "offset") point(plot, "exposure", v.expid);
      else point(plot, "night", v.night);
    sky.requestDraw();
  }
  function setNight(i) {
    const v = info.view,
      old = v?.year;
    if (v && chooseNight(v, i)) refresh(old);
  }
  function exposure(id) {
    const v = info.view,
      old = v?.year;
    if (v && chooseRow(v, id)) refresh(old);
  }
  function replot(focus) {
    const v = info.view;
    select("[data-ztf-plots]").innerHTML = plots(v);
    const scan = select("[data-ztf-scan]");
    if (scan) scan.innerHTML = scanPlot(v.s, currentPeriod(v));
    if (focus) select(`[data-ztf-plots] [data-ztf="fold"][data-value="${v.fold}"]`)?.focus({ preventScroll: true });
  }
  function click(e) {
    const el = e.target.closest("[data-ztf],[data-ztf-night],[data-ztf-exposure]");
    if (!el) return;
    const { ztf: key, value, ztfNight, ztfExposure } = el.dataset;
    if (ztfNight != null) return setNight(+ztfNight);
    if (ztfExposure != null) return exposure(ztfExposure);
    const d = info.data,
      v = info.view;
    switch (key) {
      case "close":
        return close();
      case "surveys":
        return openSurveys();
      case "export":
        return download(JSON.stringify(d, null, 2), `ztf-${d.key}.json`, "application/json");
      case "field":
        return follow(subject, gen);
      case "collect":
        return read(true);
      case "extend":
        return read(true, true);
      case "reload":
        return read();
      case "locate":
        return locate();
      case "exposure":
        return exposure(value);
      case "move": {
        const i = v.night ?? nearest(v, v.rows.get(v.expid)?.mjd);
        return setNight(v.night == null ? i : i + Number(value));
      }
      case "extreme": {
        const extreme = v.s.nights.reduce(
          (k, n, i, ns) => ((value === "min" ? n.mag < ns[k].mag : n.mag > ns[k].mag) ? i : k),
          0
        );
        return setNight(extreme);
      }
      case "fold":
        v.fold = value === "gaia" ? value : Number(value);
        return replot(true);
      case "year":
        return setNight(v.blocks[+value]?.indices[0]);
      case "reason":
        v.filter = value;
        v.page = 0;
        select("[data-ztf-table]").open = true;
        rows();
        select("[data-ztf-table]").scrollIntoView({ block: "nearest" });
        return;
      case "page":
        v.page += Number(value);
        return rows(`[data-ztf="page"][data-value="${value}"]`);
      case "reveal":
        v.filter = "all";
        v.page = Math.floor(v.s.rows.findIndex(r => r.expid === v.expid) / perPage);
        return rows('[data-ztf="exposure"][aria-pressed="true"]');
    }
  }
  function change(e) {
    const el = e.target,
      v = info.view;
    if (!v) return;
    if (el.matches("[data-ztf-series]")) {
      info.view = beginSeries(info.data, el.value);
      paint();
      select("[data-ztf-series]")?.focus({ preventScroll: true });
    } else if (el.matches("[data-ztf-filter]")) {
      v.filter = el.value;
      v.page = 0;
      rows("[data-ztf-filter]");
    } else if (el.matches("[data-ztf-member]")) exposure(el.value);
    else if (el.matches("[data-ztf-errors]")) {
      v.errors = el.checked;
      replot(false);
    } else if (el.matches("[data-ztf-date]") && el.value)
      setNight(nearest(v, el.valueAsNumber / 86400000 + 40587 + 0.5));
  }
  function keydown(e) {
    if (local) e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      return close();
    }
    if (!e.target.matches("svg [role=button]")) return;
    if (["Enter", " "].includes(e.key)) {
      e.preventDefault();
      return click(e);
    }
    const plot = e.target.closest("[data-ztf-plot]"),
      v = info.view;
    if (!plot || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    const offset = e.key === "ArrowRight" ? 1 : -1;
    if (plot.dataset.ztfPlot === "offset") {
      const i = v.s.rows.findIndex(r => r.expid === v.expid);
      exposure(v.s.rows[i + offset]?.expid);
    } else if (plot.dataset.ztfPlot === "year") {
      const ix = v.blocks[v.year].indices;
      setNight(ix[ix.indexOf(+e.target.dataset.ztfNight) + offset]);
    } else setNight(+e.target.dataset.ztfNight + offset);
    plot.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
  }
  return {
    open,
    sync,
    starChanged,
    active: () => !!root,
    draw: (map, g) => {
      if (root) drawGround(map, g, info.view);
    },
    pick(id) {
      if (info.view?.expid === id) {
        native.current()?.win.focus();
        select("[data-ztf-reading]")?.scrollIntoView({ block: "nearest" });
      }
    },
  };
}
