import { describe } from "./api.js";
import { opticalTool } from "./optical-tool.js";
import { groundTool } from "./ground-tool.js";
import { finite, h, number, para } from "./records.js";
import { drawSurvey, frameSurvey, surveyMarkerLabel, surveyMarkers } from "./survey-map.js";
import { frameSummary, surveyView, visitDetail } from "./survey-view.js";

export function surveySubject(state, override, field) {
  const doc = state.doc;
  if (state.loading) return { name: "Loading selection…", disabledCentre: true, disabled: "Waiting for its saved position." };
  if (doc?.data_origin === "SYNTHETIC") return { name: "Synthetic field", disabledCentre: true, disabled: "Choose a real sky position to use survey catalogues." };
  if (!override && doc?.investigation_id)
    return { name: doc.target?.name || doc.investigation_id, query: { version: doc.recheck?.parent || doc.investigation_id } };
  if (!override && state.error) return { name: "Selection unavailable", disabled: "Use the map centre or select another record." };
  const { ra, dec } = override || field;
  return { name: `ICRS ${number(ra, 7)}°, ${number(dec, 7)}°`, override: !!override, query: { ra, dec } };
}

export function createSurveyTool({ client, state, sky, openPanel, fieldCenter, openField, download, stopPlayback }) {
  const panel = document.getElementById("survey-panel"), body = document.getElementById("survey-content");
  const key = document.getElementById("survey-legend");
  let side = false, popup, revision = 0, poll, timer, request = false;
  let generation, subject = {}, override, chosen, active, markers = [], index = 0;
  const linked = () => popup && !popup.win.closed;
  const visible = () => side || linked();
  const roots = () => [...(side ? [body] : []), ...(linked() ? [popup.root] : [])];
  const visits = () => subject.data?.catalogues?.neowise?.visits || [];
  const fit = () => {
    focusGaia(false);
    frameSurvey(sky, markers.map(m => (m === active && chosen) || m.row), side ? panel.offsetWidth + 16 : 0);
  };
  let gaiaFocused = false;
  function focusGaia(on) {
    if (on) pause();
    gaiaFocused = on;
    const label = key.querySelector("[data-gaia-key]");
    if (label) label.hidden = !on;
    key.hidden = !on && !markers.length;
    sky.requestDraw();
  }
  const panelWidth = () => side ? panel.offsetWidth + 16 : 0;
  const ground = groundTool({ client, sky, panelWidth, download, pause: () => { pause(); stopPlayback(); },
    openSurveys: () => linked() ? popup.win.focus() : openPanel("surveys") });
  const optical = opticalTool({ client, sky, visible, roots, panelWidth, openField, download, pause, focusGaia,
    openGround: q => ground.open(subject, state.gen, q), changeStar: ground.starChanged });
  sky.historyLayer = (map, g) => {
    if (visible() && markers.length) drawSurvey(map, g, markers, gaiaFocused ? null : active, chosen);
    if (visible() && gaiaFocused) optical.draw(map, g);
    ground.draw(map, g);
  };

  function render() {
    key.hidden = markers.length === 0;
    key.innerHTML = [markers.some(m => m.kind === "visit") ? "<span>● NEOWISE · ○ excluded</span>" : "",
      markers.some(m => m.kind === "mass") ? "<span>◆ 2MASS</span>" : "",
      markers.some(m => m.kind === "nearby") ? "<span>□ Other positions</span>" : "",
      '<span data-gaia-key hidden>G · Gaia J2016.0</span>'].join("");
    for (const root of roots()) {
      root.innerHTML = surveyView(subject);
      if (!subject.error) updateVisit(root);
    }
    optical.render();
    if (linked()) popup.win.document.title = `${subject.name} · Survey history · HEIMDALL`;
    sky.requestDraw();
  }

  function updateVisit(root) {
    const v = visits()[index];
    const visitActive = active?.kind === "visit";
    if (v && root.querySelector("[data-visit]")) {
      const slider = root.querySelector("[data-visit]");
      slider.value = index;
      slider.setAttribute("aria-valuetext", `Visit ${index+1} of ${visits().length}, MJD ${number(v.mjd, 3)}`);
      root.querySelector("[data-count]").textContent = `${index+1} / ${visits().length}`;
      for (const el of root.querySelectorAll('[data-history="visit"]')) {
        const current = Number(el.dataset.index) === index;
        el.setAttribute("aria-pressed", String(current && visitActive));
        if (el.matches(".visit-hit")) el.setAttribute("tabindex", current ? "0" : "-1");
      }
      root.querySelector('[data-history="back"]').disabled = !index;
      root.querySelector('[data-history="next"]').disabled = index === visits().length-1;
      const play = root.querySelector('[data-history="play"]');
      play.disabled = slider.disabled = visits().length < 2;
      play.textContent = timer ? "Pause" : "Play";
      play.setAttribute("aria-label", `${timer ? "Pause" : "Play"} observed infrared visits`);
      const detail = root.querySelector("[data-visit-detail]");
      if (detail.dataset.index !== String(index)) {
        const expanded = detail.querySelector("details")?.open;
        detail.innerHTML = visitDetail(v, subject.data.catalogues.neowise.matches, visitActive && chosen?.id);
        detail.dataset.index = index;
        if (expanded) detail.querySelector("details").open = true;
      }
      for (const el of detail.querySelectorAll(".frame-id")) el.setAttribute("aria-pressed", String(visitActive && el.dataset.index === chosen?.id));
    }
    for (const el of root.querySelectorAll('[data-history="nearby"]')) el.setAttribute("aria-pressed", String(active?.id === "nearby:" + el.dataset.index));
    const actions = root.querySelector("[data-position-action]");
    if (actions) actions.hidden = active?.kind !== "nearby";
    const info = root.querySelector("[data-marker-info]");
    if (!info || !active) return;
    const row = chosen || active.row;
    info.hidden = false;
    const detail = row.bands ? frameSummary(row) : "Separate recurrent location. Open its own search to check the measurements.";
    info.innerHTML = `<strong>${h(surveyMarkerLabel(active, row))}</strong>
      <span>${number(row.ra_deg,7)}°, ${number(row.dec_deg,7)}°</span>
      ${para([row.id, detail].filter(Boolean).join(" · "))}
      ${finite(row.separation_arcsec) ? para(`Offset ${number(row.separation_arcsec, 3)}″ from expected position (+).${visitActive && !chosen ? " Marked frame nearest the W2 median, then W1, or first excluded frame." : ""}`) : ""}`;
  }

  function pause() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    roots().forEach(updateVisit);
  }
  function pick(id, frame, playing = false) {
    if (!playing) pause();
    if (id.startsWith("ztf:")) return ground.pick(id.slice(4));
    if (id.startsWith("gaia:")) return optical.choose(id.slice(5));
    if (gaiaFocused) focusGaia(false);
    const mark = markers.find(m => m.id === id);
    if (!mark || !visible()) return;
    if (mark.kind === "visit") index = Number(id.split(":")[1]);
    active = mark;
    chosen = frame ? mark.rows?.find(r => r.id === frame) : null;
    roots().forEach(updateVisit);
    sky.requestDraw();
  }
  function play() {
    if (timer) return pause();
    stopPlayback();
    if (index + 1 === visits().length) index = 0;
    timer = setInterval(() => {
      if (!visible() || index + 1 >= visits().length) return pause();
      pick("visit:" + (index+1), null, true);
      if (index + 1 === visits().length) pause();
    }, 850);
    pick("visit:" + index, null, true);
  }

  function reset() {
    optical.reset();
    gaiaFocused = false;
    ++revision;
    clearTimeout(poll);
    pause();
    request = false;
    active = chosen = null;
    key.hidden = true;
    markers = [];
    index = 0;
    sky.requestDraw();
  }
  async function read(collect = false) {
    if (request || !subject.query || !visible()) return;
    const rev = ++revision;
    clearTimeout(poll);
    request = true;
    subject.error = "";
    if (collect) for (const root of roots()) root.querySelector('[data-history="collect"]').disabled = true;
    try {
      const result = collect ? await client.post("/survey-history", subject.query) :
        await client.get("/survey-history", { params: subject.query, fresh: true });
      if (revision !== rev) return;
      const prev = subject.data;
      subject.data = result;
      if (result.status === "COLLECTING") poll = setTimeout(() => read(), 1200);
      if (result.status === "COLLECTING" && result.status === prev?.status && result.active === prev.active) return;
      pause();
      markers = surveyMarkers(result.catalogues);
      active = markers[0];
      index = 0;
      chosen = null;
    } catch (e) {
      if (revision !== rev) return;
      subject.error = describe(e).message;
      markers = [];
      active = chosen = null;
    } finally {
      if (revision === rev) request = false;
    }
    render();
  }

  function sync(force = false) {
    if (!visible() && !ground.active()) return;
    if (generation !== state.gen) {
      generation = state.gen;
      override = null;
      force = true;
    }
    if (!force && subject.loading === !!state.loading) return;
    reset();
    subject = { ...surveySubject(state, override, fieldCenter() || sky.view), offline: state.health?.offline, loading: !!state.loading };
    ground.sync(subject, state.gen);
    if (!visible()) return;
    optical.sync(subject);
    for (const el of roots()) el.parentElement.scrollTop = 0;
    if (linked()) popup.win.document.body.scrollTop = 0;
    render();
    read();
  }
  function show(on) {
    if (on === side) return;
    const wasVisible = visible();
    side = on;
    if (!visible()) return reset();
    if (!wasVisible) sync(true);
    else if (side) render();
  }
  function action(el) {
    const { history: name, index: value } = el.dataset;
    const other = active?.kind === "nearby" && active.row;
    switch (name) {
      case "centre": override = { ra: sky.view.ra, dec: sky.view.dec }; return sync(true);
      case "return": override = null; return sync(true);
      case "ground": return ground.open(subject, state.gen);
      case "fit": return fit();
      case "export": return download(JSON.stringify(subject.data, null, 2), `survey-${subject.data.key}.json`, "application/json");
      case "collect": return read(true);
      case "reload": return read();
      case "visit": return pick("visit:" + value);
      case "back": return pick("visit:" + (index - 1));
      case "next": return pick("visit:" + (index + 1));
      case "play": return play();
      case "frame": return pick("visit:" + index, value);
      case "mass": pick("mass"); return fit();
      case "nearby": pick("nearby:" + value); return fit();
      case "branch":
        if (other) { override = { ra: other.ra_deg, dec: other.dec_deg }; sync(true); }
        return;
      case "field": if (other) openField(other.ra_deg, other.dec_deg); return;
    }
  }
  function bind(root) {
    optical.bind(root);
    root.addEventListener("click", e => {
      const el = e.target.closest("[data-history]");
      if (el) action(el);
    });
    root.addEventListener("input", e => { if (e.target.matches("[data-visit]")) pick("visit:" + e.target.value); });
    root.addEventListener("keydown", e => {
      if (!e.target.matches(".visit-hit")) return;
      if (["Enter", " "].includes(e.key)) { e.preventDefault(); action(e.target); }
      if (["ArrowLeft", "ArrowRight"].includes(e.key)) {
        e.preventDefault();
        pick("visit:" + (index + (e.key === "ArrowLeft" ? -1 : 1)));
        root.querySelector('.visit-hit[tabindex="0"]')?.focus({ preventScroll: true });
      }
    });
  }

  function popout() {
    if (linked()) { popup.win.focus(); openPanel("none"); return; }
    const win = window.open("", "_blank", "popup,width=840,height=780,resizable=yes,scrollbars=yes");
    document.getElementById("survey-window-status").textContent = win ? "" : "Window blocked. Allow pop-ups here, or use this panel.";
    if (!win) return;
    win.opener = null;
    const doc = win.document;
    doc.documentElement.lang = document.documentElement.lang;
    const sheet = doc.createElement("link");
    sheet.rel = "stylesheet";
    sheet.href = document.querySelector('link[rel="stylesheet"]').href;
    doc.head.append(sheet);
    doc.body.className = "survey-window";
    const main = doc.createElement("main"), root = doc.createElement("div");
    root.className = "survey-content";
    main.innerHTML = '<div class="survey-heading"><h2>Survey history</h2><button type="button" class="text-button">Dock in sky</button></div>';
    main.querySelector("button").onclick = () => { openPanel("surveys"); win.close(); };
    main.append(root);
    doc.body.append(doc.importNode(document.querySelector(".sprite"), true), main);
    popup = { win, root };
    bind(root);
    win.addEventListener("pagehide", () => {
      if (popup?.win !== win) return;
      popup = null;
      if (!side) reset();
    }, { once: true });
    render();
    openPanel("none");
  }

  bind(body);
  document.getElementById("survey-popout").onclick = popout;
  document.addEventListener("visibilitychange", () => { if (document.hidden && !linked()) pause(); });
  window.addEventListener("pagehide", () => { reset(); popup?.win.close(); });
  return { sync, show, pick, pause };
}
