#!/usr/bin/env node
// Drive the running workbench in headless Chrome over the DevTools protocol (no dependencies; Node >= 22).
// Usage: node scripts/browser_check.mjs --base http://127.0.0.1:8777 [--out DIR] [--chrome PATH]
// Exercises the real UI against the real API: records, history, selection, strip, ribbon, twin views, jobs,
// links, keyboard, narrow layout; fails (exit 1) on any assertion, uncaught exception or console error.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg("--base", "http://127.0.0.1:8777");
const OUT = arg("--out", mkdtempSync(join(tmpdir(), "heimdall-browser-")));
const CHROME = arg("--chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
const WRITES = process.argv.includes("--writes"); // write-path checks (review notes); use only against a throwaway state
const SCENE = arg("--scene-version", ""); // a pinned investigation with several fitted local images
const REPEATS = arg("--repeat-version", ""); // at least two measured repeat bands with matched sky controls
const PIXELS = arg("--pixel-version", ""); // a band with a threshold-crossing omission and a native grid
const PEERS = arg("--peer-version", ""); // fitted target with five or more matched stars
const PEAKS = arg("--peak-version", ""); // saved blind result with a nearby peak, a blank image and shared offsets
// --job-flow: the full durable-job journey through the UI (submit -> queued without worker -> reload/reconnect -> worker started
// by this script with the inherited HEIMDALL_* environment -> completion -> result displayed -> a second job cancelled).
// Only for a disposable state: it queues real jobs and starts a worker for whatever state the environment names.
const JOB_FLOW = process.argv.includes("--job-flow");
mkdirSync(OUT, { recursive: true });
const port = 9300 + Math.floor(Math.random() * 400);
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "hcdp-"))}`,
  "--no-first-run", "--no-default-browser-check", "--window-size=1440,1000", "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [], problems = [];
let ws, seq = 0;
const pending = new Map();

async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) { ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; }); break; }
    } catch { /* not up yet */ }
    await sleep(200);
  }
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { const { resolve, reject } = pending.get(msg.id); pending.delete(msg.id); msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result); }
    else if (msg.method === "Runtime.exceptionThrown") problems.push(`exception: ${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
    else if (msg.method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(msg.params.type)) problems.push(`console.${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
    else if (msg.method === "Log.entryAdded" && msg.params.entry.level === "error" && !/\/sky\/spherex\/|favicon\.ico/.test(msg.params.entry.url || "")
      && !(/status of 404/.test(msg.params.entry.text) && /\/api\/v1\//.test(msg.params.entry.url || ""))
      && !(/status of 503/.test(msg.params.entry.text) && /\/api\/v1\/resolve/.test(msg.params.entry.url || ""))) problems.push(`log: ${msg.params.entry.text} ${msg.params.entry.url || ""}`);
  };
}
const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
async function evaluate(expr, userGesture = false) {
  const r = await send("Runtime.evaluate", { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true, userGesture });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
}
async function waitFor(expr, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { try { if (await evaluate(`return Boolean(${expr})`)) return true; } catch { /* page navigating */ } await sleep(150); }
  throw new Error(`timeout waiting for ${expr}`);
}
async function shot(name) {
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(OUT, `${name}.png`), Buffer.from(data, "base64"));
}
async function check(name, fn) {
  const t0 = Date.now();
  try { const detail = await fn(); results.push({ name, ok: true, ms: Date.now() - t0, detail }); console.log(`ok   ${name}${detail ? ` · ${detail}` : ""}`); }
  catch (e) { results.push({ name, ok: false, error: e.message }); console.log(`FAIL ${name}: ${e.message}`); await shot(`fail-${name.replace(/\W+/g, "-")}`).catch(() => {}); }
}
const go = async (path) => {
  await evaluate(`document.body && delete document.body.dataset.booted; return true`).catch(() => {});
  await send("Page.navigate", { url: BASE + path });
  await waitFor(`document.readyState === "complete" && document.body?.dataset.booted`);
};
const click = (sel) => evaluate(`const el = document.querySelector(${JSON.stringify(sel)}); if (!el) throw new Error("missing ${sel.replaceAll('"', "'")}"); el.click(); return true;`);
const text = (sel) => evaluate(`return document.querySelector(${JSON.stringify(sel)})?.textContent || ""`);
const assert = (c, m) => { if (!c) throw new Error(m); };
const KEYS = { Tab: 9, Enter: 13, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, " ": 32 };

async function dragToSky(selector) {
  const { start, end } = await evaluate(`const item = document.querySelector(${JSON.stringify(selector)});
    item.scrollIntoView({block: "center"});
    const r = item.getBoundingClientRect(), sky = document.querySelector("#sky").getBoundingClientRect();
    return {start: {x: r.x + r.width / 2, y: r.y + r.height / 2}, end: {x: sky.x + sky.width * .45, y: sky.y + sky.height * .50}}`);
  const mouse = (type, point, buttons) => send("Input.dispatchMouseEvent", {type, ...point,
    button: type === "mouseMoved" ? "none" : "left", buttons, clickCount: type === "mouseMoved" ? 0 : 1});
  await mouse("mouseMoved", start, 0);
  await mouse("mousePressed", start, 1);
  for (let i = 1; i <= 12; i++) {
    await mouse("mouseMoved", {x: start.x + (end.x - start.x) * i / 12, y: start.y + (end.y - start.y) * i / 12}, 1);
    await sleep(18);
  }
  await mouse("mouseReleased", end, 0);
}

async function press(key, shift = false) { // real keyboard input through the browser's input pipeline
  const base = { key, code: key === " " ? "Space" : key, windowsVirtualKeyCode: KEYS[key], modifiers: shift ? 8 : 0 };
  await send("Input.dispatchKeyEvent", { type: "keyDown", ...base, ...(key === "Enter" ? { text: "\r" } : key === " " ? { text: " " } : {}) });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(60);
}
const focused = () => evaluate(`const a = document.activeElement; return a ? (a.id || a.getAttribute("aria-label") || a.dataset.tab || a.textContent.trim().slice(0, 40) || a.tagName) : null`);

try {
  await connect();
  await send("Runtime.enable"); await send("Log.enable"); await send("Page.enable"); await send("Network.enable");
  const posts = [];
  ws.addEventListener("message", (m) => { const msg = JSON.parse(m.data); if (msg.method === "Network.requestWillBeSent" && msg.params.request.method === "POST") posts.push(msg.params.request.url); });

  if (JOB_FLOW) {
    let worker = null;
    const submitRegion = async (limits) => {
      await click("#open-field");
      await waitFor(`document.querySelector("#region-form")`);
      await evaluate(`const f = document.querySelector("#region-form"); f.pos.value = "150.1 2.2"; f.radius.value = "0.05";
        f.querySelector('input[value="field"]').checked = true; f.querySelector("details.limits").open = true;
        Object.entries(${JSON.stringify(limits)}).forEach(([k, v]) => { f.elements[k].value = v; }); f.requestSubmit(); return true`);
      await waitFor(`document.querySelector("#dialog-content").textContent.includes("Queued as a durable job")`, 20000);
      return evaluate(`return document.querySelector("#dialog-content .job .mono").textContent`);
    };
    try {
      await check("job flow: submit through the UI; queued while no worker runs", async () => {
        await go("/");
        assert((await text("#worker-banner")).includes("No data worker"), "absent-worker banner missing");
        const before = posts.length;
        const id = await submitRegion({ detectors: "2", max_observations: "4", mjd_start: "61169.0", mjd_end: "61169.3" });
        assert(posts.length === before + 1, "exactly one POST expected");
        await evaluate(`document.querySelector("#close-dialog").click()`);
        await waitFor(`!document.querySelector("#job-count").hidden`);
        globalThis.__job = id;
        return `${id} queued`;
      });
      await check("job flow: reload reconnects to the job without resubmitting", async () => {
        const before = posts.length;
        await go("/");
        await click("#show-jobs");
        // The job card's own state chip must come from a fresh poll of the server (not "Checking").
        await waitFor(`[...document.querySelectorAll("#dialog-content .job")].some(j => j.textContent.includes(${JSON.stringify(globalThis.__job)}) && /^(Queued|Discovering|Preparing data)$/.test(j.querySelector("header .chip")?.textContent.trim()))`, 15000);
        const t = await evaluate(`return [...document.querySelectorAll("#dialog-content .job")].find(j => j.textContent.includes(${JSON.stringify(globalThis.__job)})).querySelector("header .chip").textContent`);
        assert(posts.length === before, "reload resubmitted");
        await evaluate(`document.querySelector("#close-dialog").click()`);
        return "tracked job restored from this browser; no POST";
      });
      await check("job flow: worker starts → preparation → completion → result displayed", async () => {
        worker = spawn("python3", ["-m", "heimdall", "data", "worker", "--max-idle", "300"], { stdio: "ignore", env: process.env });
        await click("#show-jobs");
        await waitFor(`[...document.querySelectorAll("#dialog-content .job")].some(j => j.textContent.includes(${JSON.stringify(globalThis.__job)}) && j.querySelector('[data-action="run"]'))`, 180000);
        await evaluate(`[...document.querySelectorAll("#dialog-content .job")].find(j => j.textContent.includes(${JSON.stringify(globalThis.__job)})).querySelector('[data-action="run"]').click(); return true`);
        await waitFor(`location.search.includes("run=R") && document.querySelector(".quick-answer")?.textContent.includes("Field result")`, 20000);
        const chips = await text("#heading-chips");
        assert(/Real data/.test(chips), `origin chip: ${chips}`);
        return `${(await evaluate(`return new URLSearchParams(location.search).get("run")`))} displayed (${chips.replace(/\s+/g, " ").trim()})`;
      });
      await check("job flow: a job needing uncached products is cancelled from the UI", async () => {
        await go("/");
        const id = await submitRegion({ detectors: "2", max_observations: "5" });
        await evaluate(`window.confirm = () => true; return true`);
        await waitFor(`document.querySelector('#dialog-content [data-action="cancel-job"]')`, 15000);
        await click('#dialog-content [data-action="cancel-job"]');
        await click("#close-dialog");
        await click("#show-jobs");
        await waitFor(`[...document.querySelectorAll("#dialog-content .job")].some(j => j.textContent.includes(${JSON.stringify(id)}) && /Cancelled/.test(j.textContent))`, 30000);
        return `${id} cancelled; shared prerequisite jobs untouched`;
      });
    } finally { worker?.kill("SIGTERM"); }
    throw new Error("__job_flow_done__");
  }
  await check("full-viewport sky and collapsible object library without an analysis POST", async () => {
    await go("/");
    await waitFor(`document.querySelectorAll(".library-item").length >= 5`);
    assert((await text("#field-size")).includes("Full sky"), "not all-sky");
    assert(posts.length === 0, `unexpected POST ${posts}`);
    const fullMap = () => evaluate(`const r = document.querySelector("#sky").getBoundingClientRect();
      return r.x === 0 && r.y === 0 && r.width === innerWidth && r.height === innerHeight && document.documentElement.scrollHeight === innerHeight`);
    assert(await fullMap(), "the sky must occupy the viewport");
    await shot("01-fresh");
    await click('button[data-panel="objects"]');
    assert(await evaluate('return document.querySelector(".library-item").checkVisibility()'), "object list did not open");
    assert(await fullMap(), "opening the object list resized the sky");
    await press("Escape");
    assert(await evaluate('return document.querySelector(".workspace").dataset.panel === "none"'), "Escape did not return to the sky");
    return `${await evaluate(`return document.querySelectorAll(".library-item").length`)} targets`;
  });
  await check("directory filters all 88 regions and opens both parts of Serpens on the sky", async () => {
    await click('button[data-panel="objects"]');
    await click('[data-library="constellations"]');
    assert(await evaluate('return document.querySelectorAll(".library-item").length === 88'), "missing regions");
    await evaluate('const e = document.querySelector("#library-filter"); e.value = "serpens"; e.dispatchEvent(new Event("input"));');
    await click('.library-item[data-id="Ser"]');
    await waitFor('document.querySelector("#record").textContent.includes("CDS VI/49") && document.querySelector("#field-size").textContent.includes("Zoom")');
    assert(await evaluate('return location.search.includes("constellation=Ser") && document.querySelector(".workspace").dataset.panel === "none"'), "map or link did not switch");
    assert((await text("#record")).includes("Boundary outlines2"), "both Serpens outlines should be counted");
    assert(posts.length === 0, "opening a published boundary must not POST");
  });
  await check("Deep Dive drops a real exclusion onto its epoch and opens the recorded reasons", async () => {
    await go("/?target=NASA-02");
    await click('button[data-panel="deep-dive"]');
    const flag = "#dive-findings [data-dive-key]";
    await waitFor(`document.querySelector("${flag}")`);
    await shot("deep-dive-review");
    await dragToSky(flag);
    await waitFor('!document.querySelector("#finding-readout").hidden && location.search.includes("frame=") && location.search.includes("version=")');
    assert((await text("#finding-readout")).includes("Motion fit"), "reason missing on the sky");
    await waitFor('document.querySelector("#finding-anchor").checkVisibility()');
    assert((await text("#finding-anchor")) === "Predicted target position", "catalogue prediction lacks attribution");
    const band = await text("#finding-band");
    assert(band.includes("1.469") && band.includes("D2") && band.includes("mosaic"), "missing distinction between the measurement and survey band");
    const beforePan = await evaluate('return document.querySelector("#finding-anchor").style.left');
    await evaluate('document.querySelector("#sky").focus()');
    await press("ArrowRight");
    await waitFor(`document.querySelector("#finding-anchor").style.left !== ${JSON.stringify(beforePan)}`);
    await shot("deep-dive-sky-anchor");
    assert(await evaluate(`return document.querySelector('[data-mark="2025W42_2A_0033_1D2"]').classList.contains("excluded")`), "wavelength strip disagrees with the light-curve exclusion");
    await click("#finding-image");
    await waitFor('document.querySelector("#dialog").open && document.querySelector("#fits-canvas")');
    await click("#close-dialog");
    await click("#finding-anchor");
    assert((await text("#record")).includes("Review flags"), "trace lost the recorded exclusion");
    assert(posts.length === 0, "opening a review flagged a write");
  });
  await check("a named Deep Dive view reopens its pinned version after navigation and reload", async () => {
    await click('button[data-panel="deep-dive"]');
    await evaluate('document.querySelector("#view-name").value="Excluded exposure"; document.querySelector("#save-view").requestSubmit()');
    const pin = '#saved-views [data-dive-key]';
    await waitFor(`document.querySelector("${pin}")`);
    const expected = await evaluate('return JSON.parse(localStorage.getItem(document.querySelector("#saved-views [data-dive-key]").dataset.diveKey)).query');
    await go("/?target=NASA-01");
    await click('button[data-panel="deep-dive"]');
    await evaluate(`document.querySelector("${pin}").focus()`);
    await press("Enter");
    await waitFor('!document.querySelector("#finding-readout").hidden && location.search.includes("NASA-02")');
    assert((await evaluate('return location.search.slice(1)')) === expected, "saved view drifted from the pinned state");
    await evaluate("history.back()");
    await waitFor('document.querySelector("#title").textContent.includes("Barnard") && location.search.includes("target=NASA-01")');
    await click('button[data-panel="deep-dive"]');
    await click("#saved-views [data-forget]");
    assert(!(await evaluate(`return !!document.querySelector("${pin}")`)), "remove failed");
  });
  await check("spatial inspection explains a missing Gaia search and unmeasured neighbour brightness", async () => {
    for (const [id, expected] of [["NASA-05", "Gaia field search failed"], ["NASA-03", "relative G-band brightness is unknown"]]) {
      await go("/?target=" + id + "&tab=deeper");
      await waitFor(`document.querySelector('[data-action="dimension"][data-id="spatial"]')?.textContent.includes(${JSON.stringify(expected)})`);
      await click('[data-action="dimension"][data-id="spatial"]');
      assert((await text("#record")).includes(expected), "spatial detail lost its catalogue qualification");
    }
  });
  await check("cadence sensitivity recalculates power for real observation times and links to exposures", async () => {
    await go("/?target=NASA-02");
    await click('button[data-panel="deep-dive"]');
    await click("#dive-sensitivity");
    await waitFor('document.querySelector("#cadence-form") && document.querySelector("#record meter")');
    const power = await evaluate('return document.querySelector("#record meter").value');
    assert(power > .01 && power < 1, "expected nontrivial power for this sampling");
    await evaluate('const form=document.querySelector("#cadence-form"); form.elements.amplitude.value="0"; form.requestSubmit()');
    await waitFor('Math.abs(document.querySelector("#record meter")?.value - .01) < 1e-8');
    await click('#record [data-action="observation"]');
    assert((await text("#record")).includes("Observation"), "missing source exposure");
    assert(posts.length === 0, "sensitivity calculation wrote to the server");
  });
  await check("saved target NASA-02: gated quick answer, headline claim, status separation", async () => {
    await go("/?target=NASA-02");
    await waitFor(`document.querySelector("#qa-title") && !document.querySelector("#record").textContent.includes("Loading the gated")`);
    const qa = await text(".quick-answer");
    const chips = await text(".status-grid");
    assert(/Execution/.test(chips) && /Scientific test status/.test(chips) && /Claim/.test(chips), "status vocabularies not separated");
    assert(posts.length === 0, "loading a saved target must not POST");
    await shot("02-nasa02");
    return qa.slice(0, 110).replace(/\s+/g, " ");
  });
  await check("map ↔ chart ↔ inspector share one observation identity", async () => {
    await click('button[data-panel="charts"]');
    await waitFor(`document.querySelector("#chart .chart-point.observed")`);
    const id = await evaluate(`const g = document.querySelector("#chart .chart-point.observed"); g.dispatchEvent(new MouseEvent("click", {bubbles: true})); return g.dataset.id;`);
    await waitFor(`location.search.includes("sel=observation")`);
    const sel = new URLSearchParams(await evaluate(`return location.search`)).get("sel");
    assert(sel === `observation:${id}`, `URL selection ${sel} != ${id}`);
    const insp = await text("#record");
    assert(insp.includes(id), "inspector does not show the selected observation");
    return id;
  });
  await check("back/forward restores the previous selection context", async () => {
    const before = await evaluate(`return location.search`);
    await evaluate(`document.querySelector('[data-tab="history"]').click()`);
    await waitFor(`location.search.includes("tab=history")`);
    await evaluate(`history.back()`);
    await waitFor(`!location.search.includes("tab=history")`);
    assert((await evaluate(`return location.search`)) === before, "history did not restore");
    return "ok";
  });
  await check("wavelength strip: 102 planes, blank dichroic 51/52, keyboard stepping, measurement marks", async () => {
    await click('[data-tray="wavelength-instrument"]');
    await waitFor(`document.querySelectorAll("#band-strip .plane").length === 102`);
    const blank = await evaluate(`return [...document.querySelectorAll('#band-strip .plane[data-blank="true"]')].map(e => e.dataset.plane).join(",")`);
    assert(blank === "51,52", `blank planes ${blank}`);
    await evaluate(`const s = document.querySelector("#band-strip"); s.focus(); s.dispatchEvent(new KeyboardEvent("keydown", {key: "End", bubbles: true}));`);
    assert((await text("#wavelength-label")).includes("102/102"), "End key did not select plane 102");
    await evaluate(`document.querySelector('#band-strip .plane[data-plane="51"]').click()`);
    assert((await text("#wavelength-label")).includes("blank"), "blank plane not labelled");
    const marks = await evaluate(`return document.querySelectorAll("#band-strip .mark").length`);
    assert(marks > 0, "no measurement marks for NASA-02");
    return `${marks} measurement marks`;
  });
  await check("Separate / Merge is reversible and labelled illustrative", async () => {
    await click("#separate");
    await waitFor(`document.querySelector("#band-strip").dataset.separated === "true"`);
    assert((await text("#separate-note")).includes("Illustrative"), "separate note missing");
    await shot("03-separated");
    await click("#separate");
    await waitFor(`document.querySelector("#band-strip").dataset.separated === "false"`);
    assert((await text("#separate-note")).includes("does not coadd"), "merge caveat missing");
    return "ok";
  });
  await check("time ribbon: real epochs, elapsed vs equal spacing, keyboard and playback", async () => {
    await click('[data-tray="time-instrument"]');
    await waitFor(`!document.querySelector("#ribbon").hidden`);
    const n = await evaluate(`return document.querySelectorAll("#ribbon-track .epoch").length`);
    const el = await evaluate(`return [...document.querySelectorAll("#ribbon-track .epoch")].map(e => e.style.left).join("|")`);
    await evaluate(`const s = document.querySelector("#spacing"); s.value = "equal"; s.dispatchEvent(new Event("change"));`);
    const eq = await evaluate(`return [...document.querySelectorAll("#ribbon-track .epoch")].map(e => e.style.left).join("|")`);
    assert(n < 3 || el !== eq, "elapsed and equal spacing are indistinguishable");
    await evaluate(`const t = document.querySelector("#ribbon-track"); t.focus(); t.dispatchEvent(new KeyboardEvent("keydown", {key: "Home", bubbles: true}));`);
    await waitFor(`location.search.includes("frame=")`);
    assert((await text("#frame-label")).includes("MJD"), "frame label lacks MJD");
    await click("#play");
    await sleep(1300);
    const playing = await evaluate(`return document.querySelector("#play").getAttribute("aria-label")`);
    await click("#play");
    assert(playing.includes("Pause"), "playback did not start");
    await click("#show-all");
    return `${n} epochs`;
  });
  await check("time lookup reports gaps, selects exact exposures and plays in reverse", async () => {
    const result = await evaluate(`
      const format = document.querySelector("#epoch-format"), input = document.querySelector("#epoch-value");
      const form = document.querySelector("#epoch-search"), output = document.querySelector("#epoch-match-result");
      const change = (el, v) => { el.value = v; el.dispatchEvent(new Event("change")); };
      change(format, "mjd"); input.value = "100000"; change(document.querySelector("#epoch-match"), "next"); form.requestSubmit();
      const gap = output.textContent;
      const epochs = [...document.querySelectorAll("#ribbon-track [data-epoch]")];
      const end = epochs.at(-1).dataset.epoch;
      change(format, "observation"); input.value = end; form.requestSubmit();
      const selected = new URLSearchParams(location.search).get("sel");
      change(document.querySelector("#time-direction"), "-1"); change(document.querySelector("#speed"), "4");
      change(document.querySelector("#spacing"), "equal"); document.querySelector("#play").click();
      return { gap, end, selected, count: epochs.length };
    `);
    assert(result.gap.includes("Observed range"), result.gap);
    assert(result.selected === "observation:" + result.end, "exact exposure was not selected");
    await waitFor(`Number(document.querySelector("#ribbon-track").getAttribute("aria-valuenow")) < ${result.count}`);
    await click("#show-all");
    return "out-of-range interval explained; last exposure selected; playback moved earlier";
  });
  await check("box selection lists plotted records deterministically", async () => {
    await click("#focus-field");
    await sleep(500);
    await click('[data-mode="box"]');
    const r = await evaluate(`const c = document.querySelector("#sky").getBoundingClientRect();
      const ev = (t, x, y) => document.querySelector("#sky").dispatchEvent(new PointerEvent(t, {clientX: c.left + x, clientY: c.top + y, bubbles: true, pointerId: 1, button: 0, isPrimary: true}));
      ev("pointerdown", 20, 20);
      ev("lostpointercapture", 20, 20);
      for (let i = 1; i <= 10; i++) ev("pointermove", 20 + i * (c.width - 40) / 10, 20 + i * (c.height - 60) / 10);
      ev("pointerup", c.width - 20, c.height - 40); return true;`);
    await waitFor(`document.querySelector(".region-block")`);
    const t = await text("#region-title");
    await evaluate(`document.querySelector("#inspector").scrollIntoView(); return true`);
    await shot("04-region");
    assert(/observation/.test(t), `region did not include observations: ${t}`);
    return t;
  });
  await check("filters: counts, hidden selection explained, clear", async () => {
    await evaluate(`document.querySelector('[data-panel="layers"]').click(); const s = document.querySelector("#detector"); s.value = s.options[1]?.value || ""; s.dispatchEvent(new Event("change"));`);
    await waitFor(`!document.querySelector("#filter-count").hidden`);
    const summary = await text("#filter-summary");
    assert(/of \d+ observations shown/.test(summary), summary);
    await click('[data-action="clear-filters"]');
    await waitFor(`document.querySelector("#filter-count").hidden`);
    return summary;
  });
  await check("twin views align real cached products; difference gated by comparability", async () => {
    await click('button[data-panel="twin"]');
    await waitFor(`document.querySelector(".twin-status") || document.querySelector("#twin .empty.error")`, 20000);
    const status = await text(".twin-status");
    const diffDisabled = await evaluate(`return document.querySelector('[data-twin="difference"]').disabled`);
    assert(/COMPARABLE/.test(status), "no comparability shown");
    if (!diffDisabled) {
      await click('[data-twin="difference"]');
      // An explicit acknowledgement precedes the image, and the disclosure stays visible beside it.
      await waitFor(`document.querySelector(".diff-disclosure") && document.querySelector('[data-twin="ack"]')`);
      assert(!(await evaluate(`return Boolean(document.querySelector('.twin-views[data-mode="difference"] canvas'))`)), "difference rendered before acknowledgement");
      await click('[data-twin="ack"]');
      await waitFor(`document.querySelector('.twin-views[data-mode="difference"] canvas')`);
      const disc = await text(".diff-disclosure");
      assert(/Not PSF-matched/.test(disc) && /not evidence of astrophysical change/.test(disc), `disclosure missing: ${disc}`);
    }
    await click('[data-twin="blink"]');
    await waitFor(`document.querySelector('[data-twin="blink-step"]')`);
    // the ribbon drives image B while the comparison panel is open
    const bBefore = await evaluate(`return document.querySelector('[name="twin-b"]').value`);
    await evaluate(`const t = document.querySelector("#ribbon-track"); t.focus(); t.dispatchEvent(new KeyboardEvent("keydown", {key: "End", bubbles: true})); return true`);
    await sleep(300);
    await waitFor(`document.querySelector(".twin-status") && !document.querySelector("#twin").textContent.includes("Aligning")`, 20000);
    const followed = (await evaluate(`return document.querySelector('[name="twin-b"]').value`)) !== bBefore;
    await click('[data-twin="side"]');
    await evaluate(`document.querySelector("#twin-panel").scrollIntoView(); return true`);
    await shot("05-twin");
    await click('[data-twin="blink"]');
    await waitFor(`document.querySelector('[data-twin="blink-step"]')`);
    await click('[data-twin="blink-step"]');
    // choose a cross-detector pair: must be refused
    const refused = await evaluate(`const a = document.querySelector('[name="twin-a"]'), b = document.querySelector('[name="twin-b"]');
      const det = (o) => o.textContent.split("·")[1].trim(); const first = a.options[0]; const other = [...b.options].find(o => det(o) !== det(first));
      if (!other) return "single-detector record"; a.value = first.value; a.dispatchEvent(new Event("change", {bubbles: true}));
      const b2 = document.querySelector('[name="twin-b"]'); b2.value = other.value; b2.dispatchEvent(new Event("change", {bubbles: true})); return "pending";`);
    if (refused === "pending") {
      await waitFor(`document.querySelector(".twin-status")?.textContent.includes("NOT_COMPARABLE")`, 20000);
      assert(await evaluate(`return document.querySelector('[data-twin="difference"]').disabled`), "difference not disabled for a non-comparable pair");
    }
    return `${status.split("\n")[0].trim().slice(0, 60)}; B followed ribbon: ${followed}; cross-detector: ${refused === "pending" ? "refused" : refused}`;
  });
  await check("image wipe, tracked pixel readings, local alternate and linked comparison window", async () => {
    const before = posts.length;
    await go("/?target=NASA-02");
    await click('button[data-panel="twin"]');
    await waitFor('document.querySelector(".pair-probe")');
    await click('[data-twin="wipe"]');
    const rect=await evaluate('const el=document.querySelector(".pair-divider");el.scrollIntoView({block:"center"});const r=el.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}');
    const mouse=(type,x,buttons)=>send("Input.dispatchMouseEvent",{type,x,y:rect.y,button:type==="mouseMoved"?"none":"left",buttons,clickCount:1});
    await mouse("mousePressed",rect.x,1);
    await mouse("mouseMoved",rect.x+55,1);
    await mouse("mouseReleased",rect.x+55,0);
    const slider=()=>evaluate('return Number(document.querySelector(".pair-divider").getAttribute("aria-valuenow"))');
    const after=await slider();
    assert(after>55,"divider did not follow the drag");
    await mouse("mouseMoved",rect.x,0);
    assert(await slider()===after,"divider remained attached after release");
    await evaluate('document.querySelector(".pair-divider").focus()');
    await press("ArrowLeft");
    assert(await slider()===after-1,"divider did not follow keyboard input");
    await evaluate('document.querySelector(".twin-frame").focus()');
    const start=await text('[data-read="position"]');
    await press("ArrowDown");
    assert((await text('[data-read="position"]'))!==start,"arrow did not change the pixel");
    await click('[data-twin="zoom-in"]');
    assert(await evaluate('return new Set([...document.querySelectorAll(".pair-layout canvas")].map(c=>c.style.transform)).size===1'),"wipe cameras disagree");
    const frame=await evaluate('const el=document.querySelector("[name=twin-frame]");if(el.querySelector("option[value=track]").disabled)return false;el.value="track";el.dispatchEvent(new Event("change",{bubbles:true}));return true');
    if (frame) {
      await waitFor('document.querySelector(".pair-probe")');
      const coord=i=>text('[data-read="coords'+i+'"]');
      assert((await coord(0)).split("° ·")[0] !== (await coord(1)).split("° ·")[0],"track used one coordinate for both frames");
    }
    await shot("pair-wipe");
    if (await evaluate('return !document.querySelector("[data-twin=difference]").disabled')) {
      await click("[data-twin=difference]");await click("[data-twin=ack]");
      if (await evaluate('return !document.querySelector("[data-twin=psf]").disabled')) {
        await click("[data-twin=psf]");
        assert((await text(".diff-disclosure")).includes("Central PSFs"),"missing PSF notice");
        await shot("pair-psf");
        if (await evaluate('return !!document.querySelector("[data-twin=search]")')) {
          await click("[data-twin=search]");
          await waitFor('document.querySelector(".pair-matches [role=status]")',20000);
          if (await evaluate('return !!document.querySelector("[data-twin=undo-pair]")')) {
            await click("[data-twin=undo-pair]");
            await waitFor('document.querySelector(".twin-status")');
          }
        }
      }
    }
    await click("[data-twin=side]");
    await evaluate(`const op=window.open.bind(window);window.open=()=>null;
      document.querySelector("[data-twin=window]").click(); window.open=op;`,true);
    assert((await text("#twin")).includes("Window blocked") && await evaluate('return !!document.querySelector("#twin canvas")'),"blocked window lost the images");
    await evaluate(`const op=window.open.bind(window);window.open=(...args)=>(window.pairChild=op(...args));
      document.querySelector("[data-twin=window]").click();window.open=op;`,true);
    await waitFor('pairChild?.document.querySelector(".pair-probe")');
    const first=await evaluate('return pairChild.document.querySelector("[name=twin-a]").value');
    await evaluate('pairChild.document.querySelector("[data-twin=swap]").click()');
    await waitFor('pairChild.document.querySelector(".pair-probe")');
    assert(await evaluate('return document.querySelector("[name=twin-b]").value')===first,"popup did not change docked pair");
    await evaluate('pairChild.document.querySelector("[data-twin=locate]").click()');
    await waitFor('new URLSearchParams(location.search).get("sel")?.startsWith("observation:")');
    assert(await evaluate('return pairChild.document.querySelector("[name=twin-b]").value')===first, "locating A changed B");
    await click('button[data-panel="objects"]');
    await click('.library-item[data-id="NASA-01"]');
    await waitFor('pairChild.document.title.includes("Barnard") && pairChild.document.querySelector(".pair-probe")');
    await evaluate('pairChild.document.querySelector("[data-twin=dock]").click()');
    await waitFor('document.querySelector("#twin").checkVisibility()');
    assert(posts.length===before,"local inspection issued a write");
  });
  await check("evidence traversal forward (claim → observation → product) and reverse lookup", async () => {
    await go("/?target=NASA-02&tab=evidence");
    await waitFor(`document.querySelector('#record [data-action="claim"]')`);
    await click('#record [data-action="claim"]');
    await waitFor(`document.querySelector('#record [data-action="observation"]')`);
    await click('#record [data-action="observation"]');
    await waitFor(`document.querySelector('#record [data-action="product"]')`);
    await click('#record [data-action="product"]');
    await waitFor(`document.querySelector('#record [data-action="lookup"]')`);
    await click('#record [data-action="lookup"]');
    await waitFor(`document.querySelector("#record").textContent.includes("Dependent results") && document.querySelector('#record [data-action="version"]')`);
    return `${await evaluate(`return document.querySelectorAll('#record [data-action="version"]').length`)} dependent versions`;
  });
  await check("history: versions labelled and comparison rendered (refusal respected)", async () => {
    await go("/?target=NASA-02&tab=history");
    await waitFor(`document.querySelector("#compare-version")`);
    const labels = await text("#record");
    assert(labels.includes("Latest usable") && labels.includes("Viewing"), "version labels missing");
    await click('[data-action="compare"]');
    await waitFor(`document.querySelector("#record").textContent.includes("Comparison") && !document.querySelector("#record").textContent.includes("Comparing")`);
    const t = await text("#record");
    assert(/COMPARABLE|NOT_COMPARABLE/.test(t), "comparability not shown");
    await go(`/?cmp=tinv:NASA-01:fd9680e5..tinv:NASA-02:0c714738&target=NASA-02`);
    await waitFor(`document.querySelector("#record").textContent.includes("NOT_COMPARABLE")`);
    assert((await text("#record")).includes("No changes are computed"), "refused comparison shows changes");
    return "comparable + refused pair";
  });
  await check("survey history shares the selected visit, follows the active record and keeps other sources separate", async () => {
    const before = posts.length;
    await go("/?target=NASA-02");
    await click('button[data-panel="surveys"]');
    await waitFor('document.querySelector(".visit-hit,.visit-bar,.history-request,.survey-content .error")');
    assert(posts.length === before, "opening the tool contacted an external survey");
    if (!(await evaluate('return document.querySelectorAll(".visit-hit").length > 1'))) {
      assert(await evaluate('return !!document.querySelector(".history-request,.visit-bar")'), "missing survey status");
      return "explicit collection offered, no local visits";
    }
    await click("[data-history=fit]");
    await click("[data-history=next]");
    assert((await text("[data-count]")).startsWith("2 /"), "next visit did not advance");
    await click(".visit-table summary");
    await click(".frame-id");
    assert(await evaluate('return document.querySelector("[data-marker-info]").textContent.includes(document.querySelector(".frame-id").dataset.index)'), "incorrect frame");
    await click(".visit-table summary");
    await shot("survey-positions");
    await evaluate(`const op = window.open.bind(window);
      window.open = (...args) => (window.historyWindow = op(...args));
      document.querySelector("#survey-popout").click(); window.open = op;`, true);
    await waitFor('window.historyWindow?.document.querySelector(".visit-hit")');
    assert(await evaluate('return historyWindow.document.querySelector("[data-visit]").value === "1"'), "lost time on detach");
    await evaluate('historyWindow.document.querySelector("[data-history=back]").click()');
    await click('button[data-panel="surveys"]');
    assert((await text("[data-count]")).startsWith("1 /"), "side and linked window diverged");
    if (await evaluate('return !!document.querySelector(".position-choice")')) {
      await click(".position-choice");
      await click("[data-history=branch]");
      await waitFor('document.querySelector("#survey-content h3").textContent.includes("ICRS")');
      assert(await evaluate('return document.querySelector("#survey-legend").hidden'), "retained stale markers");
    }
    await click('button[data-panel="objects"]');
    await click('.library-item[data-id="NASA-01"]');
    await waitFor('historyWindow.document.title.includes("Barnard")');
    await evaluate('historyWindow.close()');
    await waitFor('document.querySelector("#survey-legend").hidden');
    assert(posts.length === before, "browsing must never start a survey job");
    return "source switch, exposure, chart and pop-out linked";
  });
  await check("Gaia optical visits, folds, other sources and wider-field searches stay linked", async () => {
    const before = posts.length;
    await go("/?target=NASA-05");
    await click("button[data-panel=surveys]");
    await waitFor('document.querySelector("[data-optical=toggle] small")?.textContent');
    await click("[data-optical=toggle]");
    await waitFor('document.querySelector("[data-optical=search],[data-optical=source],.gaia-outcome,[data-optical=collect]") || document.querySelector("[data-optical-content]")?.textContent.includes("no Gaia")');
    if (!(await evaluate('return !!document.querySelector("[data-optical=period]")'))) {
      assert(posts.length === before, "loading the optical tool must not query external records");
      return "optical status offered without a local period search";
    }
    await click("[data-optical=fit]");
    await waitFor('!document.querySelector("[data-gaia-key]").hidden');
    assert(await evaluate('return document.querySelectorAll(".optical-plots svg").length === 2'), "missing time or phase view");
    await evaluate('document.querySelectorAll(".gaia-visit")[2].dispatchEvent(new MouseEvent("click", {bubbles:true}))');
    assert(await evaluate('return document.querySelectorAll(".gaia-visit[aria-pressed=true]").length === 2'), "visits did not link");
    await click('[data-optical=period][data-value="1"]');
    assert((await text("[data-optical-current]")).includes("Visit 3 /"), "fold reset the current visit");
    await click('[data-optical=period][data-value="0"]');
    await shot("gaia-optical");
    await click('[data-optical=band][data-value="G"]');
    await evaluate(`const op = window.open.bind(window);
      window.open = (...args) => (window.gaiaWindow = op(...args));
      document.querySelector("#survey-popout").click(); window.open = op;`, true);
    await waitFor('gaiaWindow?.document.querySelector(".gaia-outcome")');
    await click('button[data-panel="objects"]');
    await click('.library-item[data-id="NASA-01"]');
    await waitFor('gaiaWindow.document.title.includes("Barnard") && gaiaWindow.document.querySelector("[data-optical=radius]")');
    assert(await evaluate('return !gaiaWindow.document.body.textContent.includes("R Draconis")'), "stale target in companion");
    await evaluate('gaiaWindow.document.querySelector("[data-optical=radius]").click()');
    await waitFor('gaiaWindow.document.querySelector("[data-optical=source],[data-optical=search]")');
    if (await evaluate('return !!gaiaWindow.document.querySelector("[data-optical=source]")')) {
      await evaluate('gaiaWindow.document.querySelector("[data-optical=source]").click()');
      await waitFor('gaiaWindow.document.querySelector(".gaia-source")');
      assert(await evaluate('return gaiaWindow.document.querySelector(".gaia-source").textContent.includes("Separate source")'), "neighbour assigned to target");
    }
    await evaluate('gaiaWindow.close()');
    assert(posts.length === before, "browsing a saved optical series issued a POST");
    return "linked phase, visits, field and companion";
  });
  await check("wavelength sampling, keyboard readout and isolated passband stay linked", async () => {
    await go("/?target=NASA-02&chart=cadence");
    await click('button[data-panel="charts"]');
    await waitFor('document.querySelector("#chart .chart-probe")');
    const value = await evaluate(`
      const all = document.querySelectorAll("#chart .chart-point");
      all[0].focus();
      const first = document.querySelector(".chart-probe").dataset.id;
      all[0].dispatchEvent(new KeyboardEvent("keydown", {key:"End",bubbles:true}));
      const readout = document.querySelector(".chart-probe");
      return [first,readout.dataset.id,document.activeElement.dataset.id,readout.textContent];`);
    assert(value[0] !== value[1] && value[1] === value[2] && value[3].includes("µm") && value[3].includes("UTC"), "probe lost its observation or units");
    await evaluate(`
      const realOpen = window.open.bind(window);
      window.open = (...args) => (window.testProbe = realOpen(...args));
      document.querySelector("#open-measurements-window").click();
      window.open = realOpen;
    `, true);
    await waitFor('window.testProbe?.document.querySelector(".chart-probe")');
    const band = await evaluate(`
      const doc = window.testProbe.document;
      const kind = doc.getElementById("chart-kind");
      kind.value = "flux"; kind.dispatchEvent(new Event("change",{bubbles:true}));
      const picker = doc.querySelector("[data-series-picker]");
      picker.selectedIndex = 1;
      picker.dispatchEvent(new Event("change",{bubbles:true}));
      return picker.value;`);
    assert(band && await evaluate(`return document.querySelector("[data-series-picker]").value === ${JSON.stringify(band)} &&
      document.querySelectorAll("#chart .chart-point").length === window.testProbe.document.querySelectorAll("#chart .chart-point").length`), "passband was not shared");
    const path = await evaluate("window.testProbe.close(); return location.pathname + location.search");
    await go(path);
    await click('button[data-panel="charts"]');
    await waitFor(`document.querySelector("[data-series-picker]")?.value === ${JSON.stringify(band)}`);
    await shot("passband-probe");
    return band;
  });
  if (PEAKS) await check("signal test links positions, simulated fluxes and native pixels to the current exposure",async()=>{
    const before=posts.length;
    await go("/?version="+encodeURIComponent(PEAKS));
    await waitFor('document.querySelector("#record [data-action=peak-open]")');
    await click("#record [data-action=peak-open]");
    await waitFor('!document.querySelector("#peak-focus").hidden');
    await evaluate(`const op=window.open.bind(window);window.open=(...a)=>(window.responseWindow=op(...a));
      document.querySelector("#peak-focus [data-peak=signal]").click()`,true);
    const win="window.responseWindow.document";
    await waitFor('window.responseWindow?.document.querySelector("[data-signal=flux]")');
    assert(await evaluate(`const d=${win};return d.querySelectorAll(".signal-grid").length===2 &&
      d.querySelectorAll(".signal-modes button").length===4 && d.body.scrollWidth<=d.documentElement.clientWidth+1`),"missing patches, filters or overflow");
    await evaluate(`const d=${win};d.querySelector("[data-signal=free]")?.click();d.querySelector("[data-code=paired]").click();
      d.querySelector("[data-signal=zero]").click()`);
    assert(await evaluate(`const d=${win}; return d.querySelector("[data-signal=flux]").value==="0" &&
      d.querySelectorAll("[data-grid=sky] rect:first-child")[0]?.getAttribute("fill")===d.querySelectorAll("[data-grid=sim] rect:first-child")[0]?.getAttribute("fill")`),"zero addition changed the filter map");
    await waitFor('document.querySelector("#native-layer").dataset.aligned');
    await evaluate(`const d=${win};d.querySelector("[data-code='3']").dispatchEvent(new MouseEvent("click",{bubbles:true}));
      d.querySelector("[data-grid]").dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowLeft",bubbles:true}))`);
    assert(await evaluate(`const d=${win};return d.querySelector("[data-signal=flux]").value==="3" &&
      d.querySelector(".signal-cells").textContent.includes("Plane") &&
      d.querySelector(".signal-cells").textContent.split(" · ")[0]===document.querySelector("[data-native=readout]").textContent.split(" · ")[0]`),"cross-window detector probe disagrees");
    await shot("signal-offset");
    await evaluate(`const d=${win};d.querySelector("[data-signal=next]").click();d.querySelector("[data-signal=next]").click()`);
    await waitFor(`${win}.querySelector("[data-signal=export]")`);
    assert(await evaluate(`return ${win}.querySelector("header").textContent.includes(new URLSearchParams(location.search).get("sel").slice("observation:".length))`),"signal test showed an earlier exposure");
    await click("#peak-focus [data-peak=play]");
    await waitFor(`${win}.querySelector("[data-signal=pause]")`);
    await evaluate(`${win}.querySelector("[data-signal=pause]").click()`);
    await waitFor(`${win}.querySelector("[data-signal=export]")`);
    await evaluate("window.responseWindow.close();window.open=()=>null");
    await click("#peak-focus [data-peak=signal]");
    await waitFor('document.querySelector("dialog[open] .signal-review [data-signal=export]")');
    assert(posts.length===before,"the experiment submitted a job");
    await shot("signal-inline");
  });
  if (PEAKS) await check("blind peaks, time, exposure filters, comparison paths and link restoration",async()=>{
    const before=posts.length;
    await go("/");
    await click("[data-panel=objects]");
    await click("[data-library=runs]");
    await waitFor(`[...document.querySelectorAll(".saved-study")].some(s=>s.querySelector('[data-action=version]').dataset.id===${JSON.stringify(PEAKS)})`);
    await shot("saved-studies");
    await evaluate(`[...document.querySelectorAll(".saved-study")].find(s=>s.querySelector('[data-action=version]').dataset.id===${JSON.stringify(PEAKS)}).querySelector("[data-action=study-peaks]").click()`);
    await waitFor('!document.querySelector("#peak-focus").hidden');
    const main=await evaluate("return location.search;");
    const id=new URLSearchParams(main).get("peaks");
    assert(id && new URLSearchParams(main).get("version")===PEAKS,"peak link missing or unpinned");
    await shot("blind-peak");
    await evaluate(`const op=window.open.bind(window);window.open=(...a)=>(window.peakChild=op(...a));
      document.querySelector("#peak-focus [data-peak=table]").click()`,true);
    await waitFor('window.peakChild?.document.querySelector(".peak-list [aria-current=true]")');
    await waitFor('window.peakChild.document.styleSheets.length && window.peakChild.document.querySelector(".peak-list").clientHeight>0');
    assert(await evaluate(`const d=window.peakChild.document, list=d.querySelector(".peak-list"),
      chosen=list.querySelector("[aria-current=true]"),rect=chosen.getBoundingClientRect();
      return rect.top>=list.getBoundingClientRect().top-1 && rect.bottom<=list.getBoundingClientRect().bottom+1 &&
        d.body.scrollWidth<=d.documentElement.clientWidth+1`),"selected exposure offscreen in linked window");
    const first=await evaluate(`const d=window.peakChild.document;d.querySelector("[data-group=empty]").click();
      const row=d.querySelector("[data-peak=row]");row.click();return Number(row.dataset.idx);`);
    await waitFor(`Number(document.querySelector("[data-peak=scrub]").value)===${first}`);
    await evaluate('window.peakChild.document.querySelector("[data-peak=offset]").click()');
    await waitFor('new URLSearchParams(location.search).has("offset")');
    assert(await evaluate('return window.peakChild.document.querySelector("[data-peak=offset][aria-pressed=true] svg rect")!==null'),"selected path not plotted");
    const query=await evaluate("window.peakChild.close();return location.search;");
    await go("/"+query);
    await waitFor('!document.querySelector("#peak-focus").hidden');
    const restored=new URLSearchParams(await evaluate("return location.search;"));
    for(const key of ["sel","offset","peaks","offsets"]) assert(restored.get(key)===new URLSearchParams(query).get(key),"lost "+key);
    await shot("blind-offset");
    await evaluate('window.open=()=>null;');
    await click("#peak-focus [data-peak=table]");
    await waitFor('document.querySelector("dialog[open] .peak-table [data-peak=row]")');
    await click("dialog [data-group=accepted]");
    await click("dialog [data-peak=row]");
    await click("#close-dialog");
    await click("#peak-focus [data-peak=play]");
    await waitFor('document.querySelector("#peak-focus [data-peak=play]").textContent==="Pause"');
    await press("Escape");
    await waitFor('document.querySelector("#peak-focus [data-peak=play]").textContent==="Play"');
    await click("#peak-focus [data-peak=close]");
    assert(!new URLSearchParams(await evaluate("return location.search;")).has("peaks"),"peak overlay link survived dismissal");
    assert(posts.length===before,"viewing saved peaks submitted a job");
    return id+" · linked window, inline fallback and playback";
  });
  if (PEERS) await check("star omission shows a fourth reference, preserves the original three and reopens at its Gaia ID",async()=>{
    const before=posts.length;
    await go("/?version="+encodeURIComponent(PEERS));
    await click("[data-panel=deep-dive]");
    await waitFor('document.querySelector("#auto-review [data-action=review-report]")');
    await click("#auto-review [data-action=review-report]");
    await waitFor('document.querySelector("[data-peer]")');
    const [id,obs]=await evaluate(`const all=[...document.querySelectorAll("[data-peer]")];
      const b=all.find(x=>x.closest("tr").innerText.includes("changed") && !x.textContent.includes(" · ")) ||
        all.find(x=>!x.textContent.includes(" · "));
      if (!b) throw new Error("No optional reference");
      for(let node=b;node;node=node.parentElement) if (node.tagName==="DETAILS") node.open=true;
      b.scrollIntoView({block:"center"});return [b.dataset.peer,b.dataset.id];`);
    await shot("omitted-reference");
    await click('[data-peer="'+id+'"][data-id="'+obs+'"]');
    await waitFor('document.querySelector("#comparison-info").textContent.includes("Star D")');
    assert((await text("#comparison-info")).includes(id),"incorrect Gaia reference on the sky");
    assert(await evaluate('return document.querySelectorAll(".comparison-choices [data-control]").length===4'),"lost nearest peers");
    await click("#frame-controls");
    await waitFor('document.querySelectorAll(".control-point:not([hidden])").length===4');
    await sleep(150); await shot("four-references");
    const link=await evaluate('return location.pathname+location.search');
    assert(new URL(link,BASE).searchParams.get("star")===id,"lost selected reference");
    await go(link);
    await waitFor('document.querySelector("#comparison-info").textContent.includes("Star D")');
    assert(await evaluate('return document.querySelector("#comparison-more").value==='+JSON.stringify(id)),"wrong peer after reload");
    await evaluate('const s=document.querySelector("#comparison-more");s.value="";s.dispatchEvent(new Event("change",{bubbles:true}));');
    await waitFor('document.querySelectorAll(".comparison-choices [data-control]").length===3');
    assert(posts.length===before,"review submitted data");
    return id;
  });
  if (PIXELS) await check("pixel omissions link the exact sample across visits, sky and refit windows",async()=>{
    const before=posts.length;
    await go("/?version="+encodeURIComponent(PIXELS));
    await waitFor('document.querySelector("[data-action=repeat-band]") && document.querySelector("[data-id=pixel_dependence]")');
    await click("[data-action=repeat-band]");
    await waitFor('document.querySelector("#chart .pixel-summary [data-action=repeat-inspect]")');
    const obs=await evaluate('return document.querySelector("#chart .pixel-summary [data-action=repeat-inspect]").dataset.id');
    assert(await evaluate('return document.querySelectorAll("#chart .pixel-distribution rect").length>0'),"omission counts missing");
    await evaluate('document.querySelector("#chart .pixel-summary").scrollIntoView({block:"center"})');
    await sleep(210);await shot("omission-plot");
    await evaluate(`const op=window.open.bind(window); window.open=(...args)=>(window.pixelChart=op(...args));
      document.querySelector("#open-measurements-window").click();window.open=op;`,true);
    await waitFor('window.pixelChart?.document.querySelector("[data-action=repeat-pixel]")');
    await evaluate('window.pixelChart.document.querySelector("[data-action=repeat-pixel]").click()');
    await waitFor('document.querySelector("#native-layer").dataset.patch==="omission" && !document.querySelector("#dive-pointer").hidden');
    const ref=await text("[data-trace=step]");
    assert(ref.includes("Band S/N") && ref.includes("omissions"),"omission coverage not shown");
    assert((await text("[data-trace=source]"))===obs,"incorrect marker exposure");
    assert((await text("[data-trace=run]"))==="Play","direct inspection should stay paused");
    await sleep(310);await shot("omission-sky");
    await evaluate(`const op=window.open.bind(window); window.open=(...args)=>(window.pixelWindow=op(...args));
      document.querySelector("[data-trace=go]").click();window.open=op;`,true);
    await waitFor('window.pixelWindow?.document.querySelector("[data-stamp=omission]")');
    const current=await evaluate('const d=window.pixelWindow.document; return [d.querySelector("[data-pixel-effect]").textContent,d.querySelector("[data-scene]").dataset.scene,d.querySelector("[data-scene]").dataset.pixel]');
    assert(current[1]===obs && ref.startsWith(current[0]),"wrong pixel or fit in the linked window");
    await evaluate('const d=window.pixelWindow.document;d.querySelector("[data-stamp=omission]").dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowRight",bubbles:true}));');
    await waitFor('window.pixelWindow.document.querySelector("[data-scene]").dataset.pixel!=='+JSON.stringify(current[2]));

    await click("[data-trace=close]");
    await click("#finding-dismiss");
    await click("[data-panel=investigations]");
    await click("#tab-answer");
    await waitFor('document.querySelector("[data-id=pixel_dependence]")');
    await click("[data-id=pixel_dependence]");
    await waitFor('document.querySelector("#native-layer").dataset.patch==="omission"');
    await click("[data-panel=objects]");
    await waitFor('!document.querySelector("#native-layer").dataset.patch');
    await click('[data-action=target][data-id="NASA-01"]');
    await waitFor('window.pixelWindow.document.querySelector(".record-kind")?.textContent.includes("tinv:NASA-01") && !window.pixelChart.document.querySelector(".pixel-summary")');
    assert(!await evaluate('return !!window.pixelWindow.document.querySelector("[data-stamp=omission]")'),"pixel map survived target change");
    await evaluate("window.pixelWindow.close();window.pixelChart.close()");
    assert(posts.length===before,"pixel inspection submitted data");
    return obs;
  });
  if (REPEATS) await check("Deep Dive projects the local model, steps through residuals and returns control", async () => {
    const before=posts.length;
    await go("/?version="+encodeURIComponent(REPEATS));
    await click("[data-panel=deep-dive]");
    await waitFor('document.querySelector("#dive-repeats button") && !document.querySelector("#dive-cue").hidden');
    await dragToSky("#dive-repeats button");
    await waitFor('document.querySelector("#finding-trace").checkVisibility()');
    const view=await evaluate('return new URLSearchParams(location.search).get("span")');
    await click("#finding-trace");
    await waitFor('document.querySelector("[data-trace=run]").getAttribute("aria-pressed")==="true"');
    await press("Escape");
    assert(await evaluate('return document.querySelector("[data-trace=run]").textContent==="Play"'),"Escape did not pause");
    await click("#dive-trace [data-kind=observed]");
    await waitFor('document.querySelector("#native-layer").dataset.patch==="observed"');
    await click("#dive-trace [data-kind=model]");
    await waitFor('document.querySelector("#native-layer").dataset.patch==="model"');
    await click("#dive-trace [data-kind=residual]");
    await waitFor('document.querySelector("#native-layer").dataset.patch==="residual" && !document.querySelector("#dive-pointer").hidden');
    assert((await text("[data-trace=step]")).includes("pixel"),"no influential pixel was explained");
    await sleep(240); await shot("trace-pixel");
    await click("[data-trace=close]");
    await waitFor('document.querySelector("#finding-readout").checkVisibility() && !document.querySelector("#native-layer").dataset.patch');
    assert((await evaluate('return new URLSearchParams(location.search).get("span")'))===view,"return changed the camera");
    await send("Emulation.setEmulatedMedia",{features:[{name:"prefers-reduced-motion",value:"reduce"}]});
    try {
      await send("Emulation.setDeviceMetricsOverride",{width:390,height:844,deviceScaleFactor:1,mobile:true});
      await click("#finding-trace");
      await click("#dive-trace [data-kind=residual]");
      await waitFor('document.querySelector("#native-layer").dataset.patch==="residual" && !document.querySelector("#dive-pointer").hidden');
      assert(await evaluate('const bounds=s=>document.querySelector(s).getBoundingClientRect();return bounds(".map-tools").right<=bounds("#native-layer").left && bounds("#dive-trace").bottom<=bounds(".instrument-dock").top && bounds(".instrument-dock").bottom<=bounds(".map-footer").top'),"narrow trace obscures a control");
      await shot("trace-narrow");
      await click('[data-native="mosaic"]');
      await waitFor('document.querySelector("#dive-trace").hidden && !document.querySelector("#native-layer").dataset.patch && document.querySelector("#finding-anchor").checkVisibility()');
      await send("Emulation.clearDeviceMetricsOverride");
      await click("#finding-trace");
      await waitFor('document.querySelector("[data-trace=unit]").textContent.length');
      assert(await evaluate('return document.querySelector("[data-trace=run]").getAttribute("aria-pressed")==="false"'),"unexpected autoplay");
      await click("#dive-trace [data-index]:last-child");
      await waitFor('document.querySelector("[data-trace=go]").textContent.includes("matched visits")');
      await click("[data-trace=go]");
      await waitFor('document.querySelector("#repeat-focus").checkVisibility()');
      assert(!await evaluate('return !!document.querySelector("#native-layer").dataset.patch'),"residual leaked onto another exposure");
    } finally {
      await send("Emulation.setEmulatedMedia",{features:[]});
      await send("Emulation.clearDeviceMetricsOverride");
    }
    assert(posts.length===before,"evidence trace issued a write");
  });
  if (REPEATS) await check("signed repeats link nearby sky, matched playback, measurement window and image pair", async () => {
    await go("/?version="+encodeURIComponent(REPEATS));
    await waitFor('document.querySelector("[data-action=repeat-band]")');
    await click("[data-action=repeat-band]");
    await waitFor('document.querySelector("#chart .sky-reference") && document.querySelector("#chart .repeat-mean")');
    await sleep(220);
    await shot("repeat-band");
    const id=await evaluate('return document.querySelector("#chart [data-series-picker]").value');
    assert(id.startsWith("RPT:") && (await text("#chart")).includes("Remove one epoch"),"missing band context");
    await evaluate('document.querySelector(".sky-reference g").dispatchEvent(new MouseEvent("click",{bubbles:true}))');
    await waitFor('document.querySelector("#native-layer").dataset.aligned && document.querySelector("#repeat-focus output")?.textContent.includes("this visit")');
    const old = await evaluate('return document.querySelector("#native-layer").dataset.aligned');
    const first = await text("#repeat-focus output");
    await shot("repeat-sky");
    await click("[data-repeat=next]");
    await waitFor(`document.querySelector("#native-layer").dataset.aligned && document.querySelector("#native-layer").dataset.aligned!==${JSON.stringify(old)}`);
    const next = await text("#repeat-focus output");
    assert(first!==next && first.split(" · ")[0]===next.split(" · ")[0],"comparison track did not follow the visit");
    await click("[data-repeat=play]");
    await waitFor('document.querySelector("[data-repeat=play]").textContent==="Pause"');
    await click("[data-repeat=play]");
    await click("[data-repeat=plot]");
    await evaluate(`const op=window.open.bind(window); window.open=(...args)=>(window.testRepeat=op(...args));
      document.querySelector("#open-measurements-window").click();window.open=op;`,true);
    await waitFor('window.testRepeat?.document.querySelector("#chart [data-series-picker]")');
    const changed=await evaluate(`const s=window.testRepeat.document.querySelector("[data-series-picker]");
      s.selectedIndex=(s.selectedIndex+1)%s.options.length; s.dispatchEvent(new Event("change",{bubbles:true})); return s.value;`);
    assert(changed!==id && (await evaluate('return new URLSearchParams(location.search).get("series")'))===changed,"series did not follow child");
    await evaluate('window.testRepeat.document.querySelector("[data-action=repeat-pair]").click()');
    await waitFor('document.querySelector("#twin canvas")?.checkVisibility()');
    const pair=await evaluate('return new URLSearchParams(location.search).get("twin")');
    assert(pair===(await evaluate('return ["a","b"].map(k=>document.querySelector("[name=twin-"+k+"]").value).join(",")')),"paired images differ from the link");
    await evaluate("window.testRepeat.close()");
    return pair;
  });
  if (SCENE) await check("local image fits share a native pixel probe and a live companion", async () => {
    await go("/?version="+encodeURIComponent(SCENE));
    await waitFor('document.querySelector("#qa-title")');
    await click('button[data-panel="investigations"]');
    await waitFor('[...document.querySelectorAll("#record button")].some(b=> b.textContent.includes("Inspect pixels"))');
    await evaluate('const b=[...document.querySelectorAll("#record button")].find(b=>b.textContent.includes("Inspect pixels")); b.click()');
    await waitFor('document.querySelector("[data-scene]")?.checkVisibility()');
    await waitFor('document.querySelector("#native-layer").dataset.aligned===document.querySelector("[data-scene]").dataset.scene');
    assert(await evaluate('return document.querySelector(".plane-context").checkVisibility()'),"mosaic wavelength could be mistaken for the native image");
    await click('[data-native="mosaic"]');
    assert(await evaluate('return !document.querySelector("#native-layer").dataset.aligned'),"FITS stayed active after switching to mosaic");
    await click('[data-native="image"]');
    await waitFor('document.querySelector("#native-layer").dataset.aligned');
    await click('[data-native="lock"]');
    await click('[data-native="mask"]');
    await waitFor('document.querySelector("#native-layer").dataset.aligned && document.querySelector(\'[data-native="mask"]\').getAttribute("aria-pressed")==="true"');
    const heldRange = await evaluate('return document.querySelector(\'[data-native="lock"]\').title.split(". Display")[0]');
    assert(heldRange.startsWith("Fixed range"),"hold range did not engage");
    await evaluate('const el=document.querySelector("#sky"); el.dispatchEvent(new PointerEvent("pointermove",{clientX:innerWidth/2,clientY:innerHeight/2,bubbles:true}))');
    await waitFor('document.querySelector(\'[data-native="readout"]\').textContent.includes("MJy/sr")');
    await evaluate('document.querySelector("[data-scene]").scrollIntoView({block:"start"})');
    await sleep(220);
    await shot("scene-pixels");
    const svg = '.native-pixels svg';
    assert(await evaluate('return document.querySelectorAll(".native-pixels svg").length===3'),"no triptych");
    await click('.pixel-tools button:nth-child(2)');
    assert((await text('[data-native="readout"]')).includes(" · net "),"FITS and background-subtracted readings were not distinguished");
    const before = await text(".scene-inspector output");
    await evaluate(`const s=document.querySelector("${svg}"), n=s.viewBox.baseVal.width;
      const key=Number(s.closest("[data-scene]").dataset.pixel)%n===n-1?"ArrowLeft":"ArrowRight";
      s.focus();s.dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true}));`);
    assert((await text(".scene-inspector output"))!==before,"keyboard did not update the actual pixel");
    assert(await evaluate('return new Set([...document.querySelectorAll(".probe-cross")].map(p=>p.getAttribute("transform"))).size===1'),"probes do not agree");
    await evaluate(`const op=window.open; window.open=()=>null; document.querySelector("[data-scene-open]").click(); window.open=op;`);
    assert((await text("[data-popup-message]")).includes("blocked"),"blocked window loses the tools");
    await evaluate(`const op=window.open.bind(window); window.open=(...args)=>(window.testScene=op(...args));
      document.querySelector("[data-scene-open]").click();window.open=op;`,true);
    await waitFor('window.testScene?.document.querySelector("[data-stamp]")');
    const id=await evaluate(`const doc=window.testScene.document; const options=doc.querySelector("select");
      options.selectedIndex = (options.selectedIndex+1)%options.options.length;
      options.dispatchEvent(new Event("change",{bubbles:true})); return options.value;`);
    await waitFor(`new URLSearchParams(location.search).get("sel")==="observation:"+${JSON.stringify(id)}`);
    await waitFor(`document.querySelector("#native-layer").dataset.aligned===${JSON.stringify(id)}`);
    assert((await evaluate('return document.querySelector(\'[data-native="lock"]\').title')).startsWith(heldRange),"brightness range drifted across observations");
    assert(await evaluate(`return window.testScene.document.querySelector("[data-scene]").dataset.scene === ${JSON.stringify(id)}`),"child retained an old observation");
    await click('button[data-panel="objects"]');
    await click('.library-item[data-id="NASA-01"]');
    await waitFor('window.testScene.document.querySelector(".record-kind")?.textContent.includes("tinv:NASA-01")');
    assert(await evaluate('return !window.testScene.document.querySelector("[data-stamp]")'),"old pixels survived target change");
    assert(await evaluate('return document.querySelector("#native-layer").hidden'),"the previous target left an exposure on the sky");
    await evaluate("window.testScene.close()");
  });
  await check("native measurements window follows the sky and returns an exact observation selection", async () => {
    await go("/?target=NASA-02");
    await waitFor(`document.querySelector("#qa-title")`);
    await click('button[data-panel="charts"]');
    await evaluate(`
      const realOpen = window.open.bind(window);
      window.open = (...args) => (window.testMeasurements = realOpen(...args));
      document.querySelector("#open-measurements-window").click();
      window.open = realOpen;
    `, true);
    await waitFor(`window.testMeasurements?.document.querySelector(".chart-point.observed")`);
    const id = await evaluate(`
      const doc = window.testMeasurements.document;
      doc.querySelector("#chart-table").click();
      const observation = doc.querySelector('button[data-action="observation"]');
      observation.click();
      return observation.dataset.id;
    `);
    await waitFor(`new URLSearchParams(location.search).get("sel") === "observation:" + ${JSON.stringify(id)}`);
    assert(await evaluate(`return document.querySelector("#record").textContent.includes(${JSON.stringify(id)})`), "sky did not inspect the exact observation");
    await click('button[data-panel="objects"]');
    await click('.library-item[data-id="NASA-01"]');
    await waitFor(`window.testMeasurements.document.querySelector(".record-kind").textContent.includes("tinv:NASA-01")`);
    await evaluate(`window.testMeasurements.close()`);
    await click('button[data-panel="charts"]');
    const blocked = await evaluate(`
      const realOpen = window.open;
      window.open = () => null;
      document.querySelector("#open-measurements-window").click();
      window.open = realOpen;
      return document.querySelector("#window-status").textContent && document.querySelector("#chart").checkVisibility();
    `);
    assert(blocked, "blocked pop-up did not retain its inline instrument");
    return id + " linked across windows; record switch and blocked-window fallback verified";
  });
  await check("limited result NASA-01 shown as a complete outcome", async () => {
    await go("/?target=NASA-01");
    await waitFor(`document.querySelector(".status-grid")`);
    const t = await text("#record");
    assert(/Limited by data/i.test(t), "LIMITED_BY_DATA not presented");
    return "ok";
  });
  await check("evidence paths lead to a flagged image, source candidates and a version-specific plan", async () => {
    const before = posts.length;
    await go("/?target=NASA-01");
    await waitFor('document.querySelector(\'[data-id="saturation"]\')');
    await shot("saturated");
    await click('#record [data-id="saturation"]');
    await waitFor('location.search.includes("sel=observation")');
    await go("/?target=NASA-03");
    await click('#record [data-action="inspect-path"][data-id="identity"]');
    await waitFor('document.querySelector("#record").textContent.includes("Catalogue candidates")');
    await go("/?target=NASA-02");
    await click('#record [data-action="inspect-path"][data-id="systematics"]');
    await waitFor('document.querySelector("#trace-label").textContent.includes("exposure review")');
    await go("/?target=NASA-01");
    await click('#record [data-action="followup"]');
    await waitFor('document.querySelector("#plan-budget")');
    assert((await text("#record")).includes("Test unused detectors"), "no alternate detector path");
    await shot("followup");
    await evaluate('const f = document.querySelector("#plan-budget"); f.elements.budget.value=0; f.requestSubmit()');
    await waitFor('document.querySelector("#plan-budget") && !document.querySelector(\'[data-action="followup-run"]\')');
    assert(posts.length === before, "reading a plan or changing a budget queued a job");
  });
  await check("all five NASA targets open through the common workflow", async () => {
    const out = [];
    for (const id of ["NASA-01", "NASA-02", "NASA-03", "NASA-04", "NASA-05"]) {
      await go(`/?target=${id}`);
      await waitFor(`document.querySelector(".status-grid") || document.querySelector("#record .empty.error")`);
      out.push(`${id}:${(await text(".status-grid .chip.warn")).trim() || "?"}`);
    }
    assert(posts.length === 0, "a target view issued a POST");
    return out.join(" ");
  });
  await check("saved field run: candidates, footprints, synthetic watermark when synthetic", async () => {
    const runs = await (await fetch(`${BASE}/api/v1/runs`)).json();
    const real = runs.runs.find((r) => r.data_origin === "REAL");
    if (!real) {
      await go("/");
      await click('[data-library="runs"]');
      await waitFor(`document.querySelector("#library").textContent.includes("No saved field runs")`);
      return "no saved runs on this server: the library says so";
    }
    const syn = runs.runs.find((r) => r.data_origin === "SYNTHETIC");
    await go(`/?run=${real.run_id}`);
    await waitFor(`document.querySelector(".quick-answer")?.textContent.includes("candidate")`);
    if (syn) {
      await go(`/?run=${syn.run_id}`);
      await waitFor(`document.querySelector(".synthetic-flag")`);
      assert((await text("#map-banner")).includes("SYNTHETIC"), "map banner lacks synthetic marking");
    }
    return `${real.run_id}${syn ? ` + synthetic ${syn.run_id}` : ""}`;
  });
  await check("field controls: recoveries, noise checks, new limits and linked exposures", async () => {
    const before = posts.length;
    const { runs } = await (await fetch(`${BASE}/api/v1/runs`)).json();
    const row = runs.find(r => r.data_origin === "REAL" && r.n_controls);
    if (!row) return "no real field controls in this store";
    await go(`/?run=${row.run_id}`);
    await waitFor('document.querySelector("#record").textContent.includes("Field controls")');
    if (!await evaluate('return document.querySelector("#record").checkVisibility()')) await click('button[data-panel="investigations"]');
    await click('#record [data-action="tab"][data-id="deeper"]');
    await waitFor('document.querySelector("#record").textContent.includes("Procedure records")');
    const count = await evaluate('return document.querySelectorAll("#record .recovery-row").length');
    if (count) {
      assert(await evaluate('const r=document.querySelector(".recovery");return r.checkVisibility() && r.clientWidth > 0 && r.scrollWidth<=r.clientWidth+1'), "recovery plot hidden or overflowing");
      await shot("field-controls");
    }
    if (await evaluate('return !!document.querySelector(\'#record [data-action="field-controls"]\')')) {
      await click('#record [data-action="field-controls"]');
      assert(await evaluate(`const f=document.querySelector("#region-form");return f.run_validation.checked && f.intent.value==="field" &&
        Number(f.radius.value)>${Number(row.region[2])}`), "new limits missing or unconfirmed");
      await click('#region-form input[value="MOVING_OBJECT"]');
      assert(!await evaluate('return document.querySelector(".control-option").checkVisibility()'), "field controls leaked to position requests");
      await press("Escape");
    }
    if (await evaluate('return !!document.querySelector(\'#record [data-action="observation"]\')')) {
      await click('#record [data-action="observation"]');
      await waitFor('location.search.includes("observation")');
    }
    assert(posts.length === before, "control inspection submitted a new job");
    return `${row.run_id} · ${row.n_controls} procedures`;
  });
  await check("coordinate coverage browsing never POSTs an analysis", async () => {
    const before = posts.length;
    await go("/?field=150.1,2.2,0.05");
    await waitFor(`document.querySelector(".quick-answer")?.textContent.includes("Coverage only")`);
    assert(posts.length === before, "coverage browsing POSTed");
    return await text(".quick-answer h3");
  });
  await check("invalid link explains the missing record and keeps the context", async () => {
    await go("/?version=tinv:NASA-02:deadbeef&plane=40&ra=331&dec=-56.8&span=0.2");
    await waitFor(`document.querySelector("#record .empty.error")`);
    const t = await text("#record");
    assert(/not on this server/.test(t), t);
    assert((await text("#wavelength-label")).includes("Plane 40"), "plane not kept");
    await go("/?target=NASA-9&token=abc");
    await waitFor(`!document.querySelector("#notice").hidden`);
    assert((await text("#notice")).includes("ignored"), "bad link not explained");
    return "ok";
  });
  await check("search: target name, identifier and coordinates", async () => {
    await go("/");
    await evaluate(`const i = document.querySelector("#omni-input"); i.value = "barnard"; i.dispatchEvent(new Event("input"));`);
    await waitFor(`document.querySelector("#omni-list li")`);
    await evaluate(`document.querySelector("#omnibox").requestSubmit()`);
    await waitFor(`location.search.includes("target=NASA-01")`);
    await evaluate(`const i = document.querySelector("#omni-input"); i.value = "17:57:48.5 +04:41:36"; i.dispatchEvent(new Event("input")); document.querySelector("#omnibox").requestSubmit();`);
    await waitFor(`location.search.includes("field=269.4")`);
    return "name + sexagesimal";
  });
  await check("jobs dialog reconnects to server jobs without resubmitting", async () => {
    const before = posts.length;
    await click("#show-jobs");
    await waitFor(`document.querySelector("#server-jobs table") || document.querySelector("#server-jobs .empty")`);
    await evaluate(`document.querySelector("#close-dialog").click()`);
    assert(posts.length === before, "jobs dialog POSTed");
    return "ok";
  });
  await check("data status renders capabilities (per-detector validation)", async () => {
    await click("#show-system");
    await waitFor(`document.querySelector("#dialog-content").textContent.includes("NOT_VALIDATED")`);
    await evaluate(`document.querySelector("#close-dialog").click()`);
    return "ok";
  });
  await check("method status shows paired ML recovery and measured false alarms on simulated data", async () => {
    await click("#show-system");
    await waitFor(`document.querySelector('[data-action="ranking-benchmark"]')`);
    await click('[data-action="ranking-benchmark"]');
    await waitFor('document.querySelector("#dialog-content").textContent.includes("Adjusted p")');
    assert((await text("#dialog-content")).includes("Simulated light curves"), "benchmark missing simulation scope");
    await click('[data-action="system-status"]');
    await waitFor('document.querySelector("#dialog-content").textContent.includes("Detectors")');
    await click("#close-dialog");
  });
  await check("worker/offline banner and run options follow /health and /capabilities", async () => {
    const health = await (await fetch(`${BASE}/api/v1/health`)).json();
    await go("/?target=NASA-02");
    const banner = await text("#worker-banner");
    if (health.offline) assert(banner.includes("Offline mode"), `offline banner missing: ${banner}`);
    else if (!health.worker?.running) assert(banner.includes("No data worker"), "absent-worker banner missing");
    else assert(!banner, "banner shown while a worker runs");
    await click("#open-field");
    await waitFor(`document.querySelector('#region-form input[value="field"]')`);
    const disabled = await evaluate(`return [...document.querySelectorAll('#region-form input[name="intent"]')].filter(i => i.disabled).length`);
    if (health.offline) assert((await text("#dialog-content")).includes("Offline mode"), "offline note missing in run dialog");
    await evaluate(`document.querySelector("#close-dialog").click()`);
    await evaluate(`document.querySelector('[data-tab="deeper"]').click()`);
    await waitFor(`document.querySelector("#record").textContent.includes("Not available in this backend")`);
    assert((await text("#record")).includes("Period search"), "not_available capabilities not listed");
    return `${health.offline ? "offline" : "online"}, worker ${health.worker?.running ? "running" : "absent"}, ${disabled} disabled options`;
  });
  await check("accessibility: every control has an accessible name; text contrast ≥ 4.5:1", async () => {
    await go("/?target=NASA-02");
    await waitFor(`document.querySelector(".status-grid")`);
    for (const panel of ["investigations", "charts", "twin", "layers"]) { await click(`button[data-panel="${panel}"]`); await sleep(400); }
    const res = await evaluate(`
      const named = (el) => (el.getAttribute("aria-label") || el.getAttribute("aria-labelledby") || el.textContent.trim() || el.title || (el.id && document.querySelector('label[for="' + el.id + '"]')) || el.closest("label") || el.placeholder);
      const visible = (el) => el.offsetParent !== null || el.getClientRects().length;
      const unnamed = [...document.querySelectorAll("button, input, select, textarea, [role=button], [role=slider], [role=listbox], [role=option]")].filter((el) => visible(el) && !named(el)).map((el) => el.outerHTML.slice(0, 80));
      const lum = (c) => { const m = c.match(/[0-9.]+/g).map(Number); const f = (v) => (v /= 255) <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; return .2126 * f(m[0]) + .7152 * f(m[1]) + .0722 * f(m[2]); };
      const bg = (el) => { for (let e = el; e; e = e.parentElement) { const c = getComputedStyle(e).backgroundColor; const m = c.match(/[0-9.]+/g); if (m && (m.length < 4 || Number(m[3]) > .5)) return c; } return "rgb(255,255,255)"; };
      const low = [];
      for (const el of document.querySelectorAll(".compact, .chip, .lane-label, .lane-label small, .band-note, .map-footer, .ribbon-controls, .gap small, .facts dt, .library-item small, th, .record-kind, .image-credit, #subtitle, .status-grid span")) {
        if (!visible(el) || !el.textContent.trim()) continue;
        const fg = getComputedStyle(el).color, back = bg(el);
        if (!fg.startsWith("rgb") || !back.startsWith("rgb")) { low.push("unparsed " + el.className + " " + fg + " on " + back); continue; }
        const a = lum(fg), b = lum(back); const r = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
        if (r < 4.5) low.push(el.className + " " + r.toFixed(2));
      }
      return { unnamed, low: [...new Set(low)] };`);
    assert(!res.unnamed.length, `unnamed controls: ${res.unnamed.slice(0, 4).join(" | ")}`);
    assert(!res.low.length, `low contrast: ${res.low.slice(0, 6).join(", ")}`);
    return "all visible controls named; sampled text ≥ 4.5:1";
  });
  await check("large dataset: the real SkyMap draws 20 000 synthetic points within budget (synthetic load test)", async () => {
    const r = await evaluate(`const { SkyMap } = await import("/sky.js");
      const c = document.createElement("canvas"); c.style.cssText = "position:fixed;left:0;top:0;width:1200px;height:700px"; document.body.append(c);
      const tip = document.createElement("div");
      const m = new SkyMap(c, () => {}, () => {}, tip, () => {});
      m.survey.visible = false;
      const pts = Array.from({ length: 20000 }, (_, i) => ({ ra: 150 + (i % 200) * .0005, dec: 2 + Math.floor(i / 200) * .0005, id: "s" + i, kind: "detection" }));
      m.view = { ra: 150.05, dec: 2.05, span: .12 };
      m.setData({ detections: pts }, { detections: true }, null);
      const t = []; for (let k = 0; k < 10; k++) { const t0 = performance.now(); m.draw(); t.push(performance.now() - t0); }
      c.remove(); t.sort((a, b) => a - b); return { median: t[5], max: t[9], hits: m.points.length };`);
    assert(r.median < 50, `draw median ${r.median} ms`);
    return `20 000 points: median ${r.median.toFixed(1)} ms, max ${r.max.toFixed(1)} ms per full redraw, ${r.hits} hit targets`;
  });
  await check("search offers explicit name resolution with disclosure", async () => {
    await go("/");
    await evaluate(`const i = document.querySelector("#omni-input"); i.value = "Vega"; i.dispatchEvent(new Event("input"));`);
    await waitFor(`[...document.querySelectorAll("#omni-list li")].some(li => li.textContent.includes("CDS Sesame"))`);
    const health = await (await fetch(`${BASE}/api/v1/health`)).json();
    await evaluate(`[...document.querySelectorAll("#omni-list li")].find(li => li.textContent.includes("CDS Sesame")).dispatchEvent(new MouseEvent("mousedown", {bubbles: true}))`);
    if (health.offline) {
      await waitFor(`document.querySelector("#omni-error").textContent.includes("unavailable")`);
      return "offline: refused without network, explained";
    }
    await waitFor(`location.search.includes("field=279.2") || document.querySelector("#omni-error").textContent.includes("unavailable")`, 15000);
    return (await evaluate(`return location.search.includes("field=279.2")`)) ? "Vega resolved → coverage view at its position" : "resolver unreachable: explained";
  });
  await check("guided demonstration autoplays and stops on any input", async () => {
    await click("#show-guide");
    await waitFor(`document.querySelector('[data-action="tour-autoplay"]')`);
    await click('[data-action="tour-autoplay"]');
    await waitFor(`document.querySelector("#notice").textContent.includes("Demonstration 1/")`);
    await evaluate(`window.dispatchEvent(new KeyboardEvent("keydown", {key: "x"})); return true`);
    await waitFor(`document.querySelector("#notice").textContent.includes("Demonstration stopped")`);
    return "ok";
  });
  await check("automatic inspection links fit controls, the measured time gap and both endpoint images", async () => {
    const initialPosts = posts.length;
    await go("/?target=NASA-02");
    await click('button[data-panel="deep-dive"]');
    await waitFor('document.querySelector("#auto-review")?.textContent.includes("5 of 16")');
    await dragToSky("#auto-review [data-dive-key]");
    await waitFor('document.querySelector("#finding-readout").checkVisibility()');
    assert((await text("#finding-readout")).includes("First fitted exposure after"), "automatic row lost its finding");
    await waitFor('document.querySelector("#comparison-info").textContent.includes("3 of 3")');
    await click("#frame-controls");
    await waitFor('[...document.querySelectorAll(".control-point")].filter(b=>b.checkVisibility()).length === 3');
    await waitFor('[...document.querySelectorAll(".control-point")].every(b => {const r=b.getBoundingClientRect(); return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2) === b})');
    await click('.control-point[data-control="1"]');
    assert((await text("#comparison-info")).includes("Reconstructed from cached Gaia DR3") && (await text("#comparison-info")).includes("reduced χ²"), "missing star provenance or fit");
    assert(await evaluate('return document.querySelector(\'.comparison-choices [data-control="1"]\').getAttribute("aria-pressed")==="true"'), "map and readout disagree");
    await shot("exposure-comparison-stars");
    const starLink = await evaluate('return location.pathname + location.search');
    assert(new URL(starLink, BASE).searchParams.get("star") === "6412594259800093568", "link lost the exact Gaia source ID");
    await go(starLink);
    await waitFor('document.querySelector("#comparison-info").textContent.includes("Star B · Gaia DR3 6412594259800093568")');
    await click("#finding-report");
    await waitFor('document.querySelector("#record .sampling-diagram")');
    assert((await text("#record")).includes("Exposures without a comparison (11)"), "missing skipped fits");
    assert((await text("#record")).includes("Gaia DR3 source"), "missing comparison stars");
    assert((await text("#record")).includes("169.2 days"), "missing measured gap");
    await shot("exposure-review-report");
    const before = "2025W45_2A_0041_1D5", after = "2026W17_2A_0308_3D2";
    await click(`#record button[data-action="review-exposure"][data-id="${before}"]`);
    await waitFor('document.querySelector("#finding-readout").checkVisibility() && !document.querySelector("#finding-report").hidden');
    assert((await text("#finding-readout")).includes("Last fitted exposure before"), "incorrect side of the gap");
    const link = await evaluate('return location.pathname + location.search');
    await go(link);
    await waitFor('document.querySelector("#finding-readout").checkVisibility()');
    assert((await text("#finding-readout")).includes("Last fitted exposure before"), "link lost the review");
    await click("#finding-report");
    await click('#record [data-action="review-compare"]');
    await waitFor('document.querySelector(".workspace").dataset.panel === "twin"');
    assert(await evaluate(`return document.querySelector('[name="twin-a"]').value === "${before}" && document.querySelector('[name="twin-b"]').value === "${after}"`), "the pair changed when loaded");
    assert(posts.length === initialPosts, "automatic inspection issued a POST");
  });
  await check("Deep Dive follows repeated field stars when no target fit qualifies", async () => {
    const before = posts.length;
    await go("/?target=NASA-04");
    await click('button[data-panel="deep-dive"]');
    await waitFor('document.querySelector("#auto-review")?.textContent.includes("Repeated stars checked")');
    await dragToSky("#auto-review [data-dive-key]");
    await waitFor('document.querySelector("#comparison-info")?.textContent.includes("largest field ratios")');
    assert((await text("#finding-readout")).includes("Repeated field stars"), "lost the field diagnostic");
    await click(".comparison-choices button");
    assert((await text("#comparison-info")).includes("ln(fit ratio)"), "missing repeated-star comparison");
    await click("#finding-report");
    await waitFor('document.querySelector(".field-checks")');
    await click(".field-check summary");
    await evaluate('document.querySelector(".field-checks").scrollIntoView({block:"start"})');
    await waitFor('document.querySelector(".field-check svg").getBoundingClientRect().width > 100');
    assert(await evaluate('return document.querySelector(\'[data-action="review-field-pair"] span\').getBoundingClientRect().width > 150'), "action label collapsed");
    await sleep(180);
    await shot("field-star-test");
    await click('[data-action="review-field-pair"]');
    await waitFor('document.querySelector(".workspace").dataset.panel === "twin"');
    const pair = await evaluate(`return [...document.querySelectorAll('[name="twin-a"],[name="twin-b"]')].map(s=>s.value)`);
    assert(pair.join(",") === "2026W09_2A_0503_1D5,2026W11_1A_0042_1D5", "field comparison lost its reference");
    const link = await evaluate("return location.pathname + location.search");
    assert(new URL(link, BASE).searchParams.get("review") === "auto:exposure-review/3", "wrong automatic method");
    await go(link);
    await waitFor('document.querySelector(".workspace").dataset.panel === "twin"');
    assert(posts.length === before, "field test changed state");
  });
  if (WRITES) await check("a requested review reopens across targets and reloads with its exact method and scope", async () => {
    await go("/?target=NASA-02");
    await click('button[data-panel="deep-dive"]');
    await waitFor('document.querySelector("#request-review").checkVisibility()');
    const submit = () => evaluate('const f=document.querySelector("#request-review"); f.elements.scope.value="motion_sampling"; f.requestSubmit();');
    await submit();
    await waitFor('document.querySelector("#review-status").textContent.includes("Motion sampling saved") && !document.querySelector("#request-review button").disabled');
    const findHolder = '[...document.querySelectorAll("#requested-reviews [data-dive-key]")].find(b => b.textContent.includes("Epsilon Indi") && b.textContent.includes("Motion sampling"))';
    const key = await evaluate(`return (${findHolder}).dataset.diveKey`);
    await submit();
    await waitFor('!document.querySelector("#request-review button").disabled');
    await go("/?target=NASA-01");
    await click('button[data-panel="deep-dive"]');
    const holder = `#requested-reviews [data-dive-key="${key}"]`;
    await waitFor(`document.querySelector(${JSON.stringify(holder)})`);
    assert(await evaluate(`return document.querySelectorAll(${JSON.stringify(holder)}).length === 1`), "duplicate after retry");
    await dragToSky(holder);
    await waitFor('document.querySelector("#finding-readout").checkVisibility() && location.search.includes("NASA-02")');
    const url = await evaluate('return location.pathname + location.search');
    assert(new URL(url, BASE).searchParams.get("review") === key, "saved report identity missing");
    await go(url);
    await waitFor('document.querySelector("#finding-readout").checkVisibility()');
    await click("#finding-report");
    assert((await text("#record")).includes("Motion sampling") && !(await text("#record")).includes("Point-source image fits"), "wrong requested scope");
  });
  if (WRITES) await check("rechecking measurements opens a separate version with its original and visit checks", async () => {
    await go("/?target=NASA-02");
    await waitFor('document.querySelector(".recheck-actions [data-action=recheck],.recheck-actions [data-action=version]")');
    await click(".recheck-actions [data-action=recheck],.recheck-actions [data-action=version]");
    await waitFor('document.querySelector(".recheck-origin") && document.querySelector(".visit-review")');
    const before = await evaluate('return document.querySelector(".recheck-origin [data-action=version]").dataset.id');
    const pin = new URLSearchParams(await evaluate("return location.search")).get("version");
    assert(pin && before !== pin && pin.startsWith("tinv:NASA-02:"), "missing separate version");
    await click(".recheck-origin summary");
    await shot("motion-recheck");
    await click(".recheck-origin [data-action=compare-parent]");
    await waitFor('new URLSearchParams(location.search).has("cmp") && document.querySelector("#record").textContent.includes("Shared inputs")');
    await go("/?version=" + encodeURIComponent(pin));
    await click(".recheck-origin summary");
    await click(".recheck-origin [data-action=version]");
    await waitFor(`new URLSearchParams(location.search).get("version")===${JSON.stringify(before)} && !document.querySelector(".recheck-origin")`);
    return before + " linked to " + pin;
  });
  if (WRITES) await check("review notes: saved, labelled as human notes, persisted across reload", async () => {
    await go("/?target=NASA-02&tab=history");
    await waitFor(`document.querySelector("#note-form")`);
    await evaluate(`const f = document.querySelector("#note-form"); f.text.value = "Browser check note: registration caveat reviewed."; f.author.value = "browser-check"; f.requestSubmit(); return true`);
    await waitFor(`document.querySelector(".note")?.textContent.includes("Browser check note")`);
    await go("/?target=NASA-02&tab=history");
    await waitFor(`document.querySelector(".note")?.textContent.includes("Browser check note")`);
    assert((await text(".note")).includes("Human note"), "note not labelled");
    return "persisted";
  });
  await check("keyboard: skip link, dialog focus and return, tab arrows, strip, ribbon, search, focus-visible", async () => {
    await go("/?target=NASA-02");
    await waitFor(`document.querySelector(".status-grid")`);
    await evaluate(`document.activeElement?.blur(); window.scrollTo(0, 0); return true`);
    await press("Tab");
    assert((await focused()) === "skip-inspector", `first Tab should reach the skip link, got ${await focused()}`);
    assert(await evaluate(`return document.activeElement.matches(":focus-visible")`), "skip link focus not visible");
    await press("Enter");
    assert((await focused()) === "inspector", `skip link should move focus to the inspector, got ${await focused()}`);
    await click("#service-menu summary");
    await evaluate(`document.querySelector("#show-jobs").focus(); return true`);
    await press("Enter");
    await waitFor(`document.querySelector("#dialog").open`);
    assert(await evaluate(`return document.querySelector("#dialog").contains(document.activeElement)`), "focus did not move into the dialog");
    await press("Escape");
    await waitFor(`!document.querySelector("#dialog").open`);
    assert((await focused()) === "show-jobs", `focus not returned to the opener, got ${await focused()}`);
    await evaluate(`document.querySelector("#tab-answer").focus(); return true`);
    await press("ArrowRight");
    assert((await focused()) === "tab-evidence", `ArrowRight should move to the Evidence tab, got ${await focused()}`);
    await press("End");
    assert((await focused()) === "tab-history", "End should reach the History tab");
    await click('[data-tray="wavelength-instrument"]');
    await evaluate(`document.querySelector("#band-strip").focus(); return true`);
    await press("Home"); await press("ArrowRight"); await press("ArrowRight");
    assert((await text("#wavelength-label")).includes("Plane 3/102"), `strip arrows: ${await text("#wavelength-label")}`);
    await click('[data-tray="time-instrument"]');
    await evaluate(`document.querySelector("#ribbon-track").focus(); return true`);
    await press("Home"); await press("ArrowRight");
    assert((await evaluate(`return document.querySelector("#ribbon-track").getAttribute("aria-valuenow")`)) === "2", "ribbon ArrowRight");
    await press(" ");
    assert((await evaluate(`return document.querySelector("#play").getAttribute("aria-label")`)).includes("Pause"), "Space should start playback");
    await press(" ");
    await evaluate(`const i = document.querySelector("#omni-input"); i.focus(); i.value = "draconis"; i.dispatchEvent(new Event("input")); return true`);
    await press("ArrowDown"); await press("Enter");
    await waitFor(`location.search.includes("target=NASA-05")`);
    return "skip link → inspector; dialog focus in/out; tabs; strip; ribbon; search — all by key events";
  });
  await check("screen-reader semantics: Chrome accessibility tree exposes landmarks, roles, names and states", async () => {
    await go("/?target=NASA-02");
    await waitFor(`document.querySelector(".status-grid")`);
    await send("Accessibility.enable");
    await click('[data-tray="wavelength-instrument"]');
    const { nodes } = await send("Accessibility.getFullAXTree");
    await click('[data-tray="time-instrument"]');
    const timeTree = await send("Accessibility.getFullAXTree");
    assert(timeTree.nodes.some(n => n.role?.value === "slider" && n.name?.value === "Observation epoch"), "time instrument has no accessible epoch slider");
    const role = (n) => n.role?.value, name = (n) => n.name?.value || "";
    const has = (r, re) => nodes.some((n) => role(n) === r && (!re || re.test(name(n))));
    const need = [["banner"], ["main"], ["search"], ["navigation", /Workbench panels/], ["tablist", /Investigation views/], ["tab", /Quick answer/], ["tab", /History/],
      ["listbox", /wavelength planes/i], ["option", /Plane 51.*blank/i], ["application", /sky map/i], ["combobox", /Search targets/i], ["status"]];
    const missing = need.filter(([r, re]) => !has(r, re)).map(([r, re]) => `${r}${re ? ` ${re}` : ""}`);
    const tabs = nodes.filter((n) => role(n) === "tab");
    const selected = tabs.filter((n) => n.properties?.some((p) => p.name === "selected" && p.value.value === true)).map(name);
    const slider = nodes.find((n) => role(n) === "slider");
    const unnamedButtons = nodes.filter((n) => role(n) === "button" && !n.ignored && !name(n).trim()).length;
    assert(!missing.length, `missing in the accessibility tree: ${missing.join(", ")}`);
    assert(selected.length === 1, `exactly one selected tab expected, got ${selected}`);
    assert(!unnamedButtons, `${unnamedButtons} buttons without an accessible name`);
    return `${nodes.length} AX nodes; landmarks and roles present; selected tab "${selected[0]}"; slider value "${slider?.value?.value ?? ""}"`;
  });
  await check("IAU constellation boundaries layer: real CDS VI/49 data with attribution, or an explained outage", async () => {
    await go("/?layers=survey,planes,constellations");
    await waitFor(`document.querySelector("#constellation-credit:not([hidden])") || document.querySelector("#map-banner").textContent.includes("Constellation boundaries unavailable")`, 30000);
    if (await evaluate(`return !document.querySelector("#constellation-credit").hidden`)) {
      const credit = await text("#constellation-credit");
      assert(credit.includes("Davenhall & Leggett") && credit.includes("VI/49"), credit);
      await click('button[data-panel="layers"]');
      const n = await evaluate(`return Number(document.querySelector('input[data-layer="constellations"]').closest("label").textContent.match(/\\((\\d+)\\)/)?.[1] || 0)`);
      await evaluate(`document.querySelector(".map-panel").scrollIntoView(); return true`);
      await shot("07-constellations");
      return `boundaries drawn with attribution${n ? ` (${n} outlines)` : ""}`;
    }
    return `outage explained: ${await text("#map-banner")}`;
  });
  await check("guided tour is skippable and opens real records", async () => {
    await click("#show-guide");
    await waitFor(`document.querySelector("[data-tour-go]")`);
    await click('[data-tour="1"]');
    await click("[data-tour-go]");
    await waitFor(`location.search.includes("target=NASA-02")`);
    await click("#show-guide");
    await click('[data-tour="end"]');
    assert(!(await evaluate(`return document.querySelector("#dialog").open`)), "skip did not close");
    return "ok";
  });
  await check("narrow (390 px) layout: no horizontal page scroll, caveats visible", async () => {
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await go("/?target=NASA-01");
    await waitFor(`document.querySelector(".status-grid")`);
    const overflow = await evaluate(`return document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    await shot("06-mobile");
    await send("Emulation.clearDeviceMetricsOverride");
    assert(overflow <= 1, `horizontal overflow ${overflow}px`);
    return "ok";
  });
  await check("narrow sky fits all reference stars above the active readout", async () => {
    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    try {
      await go("/?target=NASA-02");
      await click('button[data-panel="deep-dive"]');
      await waitFor('document.querySelector("#auto-review [data-dive-key]")');
      await click("#auto-review [data-dive-key]");
      await waitFor('document.querySelector("#frame-controls").checkVisibility()');
      await click("#frame-controls");
      await waitFor('[...document.querySelectorAll(".control-point")].filter(b => {const r=b.getBoundingClientRect();return document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===b}).length === 3');
      assert(await evaluate('return document.querySelector(".map-tools").getBoundingClientRect().bottom < document.querySelector("#finding-readout").getBoundingClientRect().top'), "map toolbar overlaps the exposure readout");
      await shot("mobile-comparison-stars");
    } finally { await send("Emulation.clearDeviceMetricsOverride"); }
  });
  const panFields = [
    ["Epsilon Indi B", "/?target=NASA-02"],
    ["unnamed field at the RA seam", "/?ra=359.98&dec=28.4&span=0.4"],
    ["unnamed southern field", "/?ra=71.733&dec=-71.862&span=1.7"],
  ];
  for (const [name, path] of panFields) {
    await check(`pan responsiveness · ${name}`, async () => {
      await send("Page.bringToFront");
      await go(path);
      await waitFor(`/DR1 mosaic|Plane unavailable/.test(document.querySelector("#image-status").textContent)`);
      const stats = await evaluate(`const {SurveyImage} = await import("/hips.js");
        const render = SurveyImage.prototype.render, rasters = [], frames = [];
        SurveyImage.prototype.render = function(...args) {
          const start = performance.now();
          const result = render.apply(this, args);
          rasters.push(performance.now() - start);
          return result;
        };
        const canvas = document.querySelector("#sky"), box = canvas.getBoundingClientRect();
        const pointer = (type, x) => canvas.dispatchEvent(new PointerEvent(type, {pointerId: 7, button: 0,
          clientX: box.left + x, clientY: box.top + box.height / 2, bubbles: true}));
        let prev;
        try {
          pointer("pointerdown", 300);
          for (let i = 1; i <= 65; i++) {
            const t = await new Promise(requestAnimationFrame);
            if (prev != null) frames.push(t - prev);
            prev = t;
            pointer("pointermove", 300 + i * 2);
          }
        } finally {
          pointer("pointerup", 430);
          SurveyImage.prototype.render = render;
        }
        function summarize(samples) {
          const sorted = samples.slice(5).sort((a, b) => a - b);
          return {n: sorted.length, p50: sorted[Math.floor(sorted.length * .5)], p95: sorted[Math.floor(sorted.length * .95)]};
        }
        return {frame: summarize(frames), raster: summarize(rasters), image: document.querySelector("#image-status").textContent};`);
      assert(stats.frame.n >= 50, "Too few animation frames to measure panning");
      const hasMosaic = stats.image.includes("DR1 mosaic");
      if (hasMosaic) assert(stats.raster.n >= 10, "Mosaic was visible but did not update during the drag");
      const format = (s) => `p50 ${s.p50.toFixed(1)} ms, p95 ${s.p95.toFixed(1)} ms (${s.n} samples)`;
      return `frames ${format(stats.frame)}; survey ${hasMosaic ? format(stats.raster) : stats.image}`;
    });
  }
} catch (e) {
  if (e.message !== "__job_flow_done__") { results.push({ name: "harness", ok: false, error: e.message }); console.log("FAIL harness:", e.message); }
} finally {
  const failed = results.filter((r) => !r.ok);
  const errs = [...new Set(problems)];
  writeFileSync(join(OUT, "results.json"), JSON.stringify({ base: BASE, results, problems: errs }, null, 1));
  console.log(`\n${results.length - failed.length}/${results.length} checks passed; ${errs.length} console/exception problem(s)${errs.length ? `:\n  ${errs.join("\n  ")}` : ""}\nartifacts: ${OUT}`);
  chrome.kill();
  process.exit(failed.length || errs.length ? 1 : 0);
}
