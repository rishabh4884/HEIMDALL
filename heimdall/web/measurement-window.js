// One native measurements window per sky workspace. The two views share the same
// loaded record and selection. Opening a window never requests or starts a job.
import { renderChart } from "./charts.js";

export function measurementWindow({ state, matches, changeChart, toggleTable, act, onBlocked }) {
  let view = null;

  function refresh() {
    if (!view || view.win.closed) return;
    const { doc, plot, subject, subtitle } = view;
    const name = state.doc?.target?.name || state.record?.id || (state.record?.field ? "Selected region" : "Sky");
    const version = state.doc?.investigation_id || state.doc?.run_id;
    doc.title = `${name} · Measurements · HEIMDALL`;
    subject.textContent = [name, version, state.doc?.data_origin, state.selection?.id].filter(Boolean).join(" · ");
    doc.getElementById("chart-kind").value = state.chart;
    doc.getElementById("chart-table").setAttribute("aria-pressed", String(state.tableView));
    const focused = plot.contains(doc.activeElement) ? doc.activeElement.dataset : null;
    renderChart(plot, subtitle, state, matches);
    if (focused?.action) {
      const controls = plot.querySelectorAll("[data-action]");
      const restored = [...controls].find(el => el.dataset.action === focused.action && el.dataset.id === focused.id);
      restored?.focus({ preventScroll: true });
    }
  }

  function open() {
    if (view && !view.win.closed) { view.win.focus(); return true; }
    const win = window.open("", "_blank", "popup,width=900,height=650,resizable=yes,scrollbars=yes");
    if (!win) { onBlocked(); return false; }
    win.opener = null;
    const doc = win.document;
    doc.documentElement.lang = document.documentElement.lang;
    const sheet = doc.createElement("link");
    sheet.rel = "stylesheet";
    sheet.href = document.querySelector('link[rel="stylesheet"]').href;
    doc.head.append(sheet);
    doc.body.className = "measurement-window";
    const main = doc.createElement("main");
    const header = doc.importNode(document.querySelector("#chart-panel .chart-header"), true);
    const subject = doc.createElement("p");
    subject.className = "record-kind";
    header.querySelector("h2").after(subject);
    const plot = doc.createElement("div");
    plot.id = "chart";
    main.append(header, plot);
    doc.body.append(doc.importNode(document.querySelector(".sprite"), true), main);
    view = { win, doc, plot, subject, subtitle: doc.getElementById("chart-subtitle") };
    doc.getElementById("chart-kind").onchange = e => changeChart(e.target.value);
    doc.getElementById("chart-table").onclick = toggleTable;
    plot.onchange = e => {
      if (e.target.matches("[data-series-picker]")) {
        changeChart(state.chart, e.target.value);
        plot.querySelector("[data-series-picker]")?.focus({ preventScroll: true });
      }
    };
    plot.addEventListener("click", e => {
      const el = e.target.closest("[data-action]");
      if (el) act(el);
    });
    plot.addEventListener("keydown", e => {
      if (["Enter", " "].includes(e.key) && e.target.matches("g[data-action]")) {
        e.preventDefault();
        act(e.target);
      }
    });
    win.addEventListener("resize", refresh);
    win.addEventListener("pagehide", () => { if (view?.win === win) view = null; }, { once: true });
    sheet.addEventListener("load", refresh, { once: true });
    refresh();
    return true;
  }

  window.addEventListener("pagehide", () => { view?.win.close(); view = null; });
  return { open, refresh };
}
