// Every dialog (.modal) gets an ✕ at its top right, and Escape closes the dialog on top. Closing goes through
// the dialog's own close or cancel button when it has one, so whatever that button does (stop a timer, forget a
// pending answer) still happens; otherwise the dialog is just hidden. Dialogs that draw their own ✕ (.ph-close,
// .pk-x, [data-modal-x]) are left as they are. Works for dialogs added to the page later too.
(function () {
  "use strict";
  const OWN_X = ".ph-close, .pk-x, .modal-x, [data-modal-x]";
  // The button that closes this dialog the way its own code expects.
  function closer(modal) {
    return modal.querySelector(OWN_X + ", [data-modal-close]") ||
      [...modal.querySelectorAll("button")].find(b => /(close|cancel)$/i.test(b.id) && !b.hidden && !b.disabled) || null;
  }
  function close(modal) {
    const b = closer(modal);
    if (b && !b.classList.contains("modal-x")) b.click(); else modal.classList.remove("on");
  }
  function addX(modal) {
    const box = modal.querySelector(":scope > .box");
    if (!box || box.querySelector(OWN_X)) return;
    const x = document.createElement("button");
    x.type = "button"; x.className = "modal-x"; x.setAttribute("aria-label", "Close"); x.title = "Close (Esc)"; x.textContent = "✕";
    x.onclick = () => close(modal);
    box.prepend(x);
  }
  function scan(root) {
    if (root.nodeType !== 1) return;
    if (root.matches(".modal")) addX(root);
    for (const m of root.querySelectorAll(".modal")) addX(m);
  }
  function start() {
    scan(document.body);
    new MutationObserver(list => { for (const r of list) for (const n of r.addedNodes) scan(n); })
      .observe(document.body, { childList: true, subtree: true });
    // Escape closes only the dialog on top (the last one open in the page). It's caught before anything else sees
    // it, so the page underneath (Profile settings, say) doesn't close as well.
    window.addEventListener("keydown", e => {
      if (e.key !== "Escape") return;
      const open = [...document.querySelectorAll(".modal.on")];
      if (!open.length) return;
      e.preventDefault(); e.stopPropagation();
      close(open[open.length - 1]);
    }, true);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
