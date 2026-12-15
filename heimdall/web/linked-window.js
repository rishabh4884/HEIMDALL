// One native, same-origin companion per tool. It never loads a separate investigation.
export function companion({ title, className, width=940, height=740, mount, dispose=()=>{} }) {
  let view = null;
  function current() {
    if (!view || view.win.closed) return null;
    try { return view.win.document === view.doc ? view : null; } catch { return null; }
  }
  function open(initiator=window) {
    if (current()) { view.win.focus(); return view; }
    // A click in a detached tool gives that window the browser's user
    // activation. Open there while the sky still owns the linked state.
    const win = initiator.open("", "_blank", `popup,width=${width},height=${height},resizable=yes,scrollbars=yes`);
    if (!win) return null;
    win.opener = null;
    const doc = win.document;
    doc.title = title + " · HEIMDALL";
    doc.documentElement.lang = document.documentElement.lang;
    const sheet = doc.createElement("link");
    sheet.rel = "stylesheet";
    sheet.href = document.querySelector('link[rel="stylesheet"]').href;
    doc.head.append(sheet);
    doc.body.className = className;
    const root = doc.createElement("main");
    doc.body.append(doc.importNode(document.querySelector(".sprite"), true), root);
    const next = view = {win,doc,root,sheet};
    win.addEventListener("pagehide", () => {
      if (view === next) { dispose(next); view = null; }
    }, {once:true});
    mount(next);
    return next;
  }
  window.addEventListener("pagehide", () => { current()?.win.close(); view = null; });
  return { open, current };
}
