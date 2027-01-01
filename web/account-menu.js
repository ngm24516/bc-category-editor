// The account menu at the top right of every page: the Discord avatar, and a dropdown with who is signed in
// and what they can do. Signed out, the same spot holds "Log in with Discord".
//
//   AccountMenu.mount(root, me, { items: [{ label, href } | { label, onClick }], onLogout })
//     me = the /api/me answer, or null when signed out. Items whose `show` is false are left out; `show` can
//     also be a function, checked each time the menu opens (for entries that depend on the page's state).
//     An item with `items` is a submenu (opens on hover, click, or the right arrow key); its `label` and its
//     items' `label`/`sub` (a second, smaller line) can also be functions, worked out each time the menu opens.
(function () {
  "use strict";
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const initials = name => (String(name || "?").trim().split(/\s+/).map(w => w[0]).join("").slice(0, 2) || "?").toUpperCase();
  const face = (me, size) => me.avatarUrl
    ? '<img class="avatar" src="' + esc(me.avatarUrl) + '" alt="" width="' + size + '" height="' + size + '">'
    : '<span class="avatar initials" style="width:' + size + 'px;height:' + size + 'px" aria-hidden="true">' + esc(initials(me.displayName)) + "</span>";

  function mount(root, me, opts = {}) {
    root.hidden = false;
    if (!me) {
      root.innerHTML = '<a class="btn discord" href="/auth/discord/login">Log in with Discord</a>';
      return;
    }
    // Signed in with a Stockroom team invite opened while signed out (web/stockroom.html keeps it): sign-in
    // lands on the editor, so go back to the Stockroom to finish joining.
    try { if (localStorage.getItem("bcedit.join.v1") && location.pathname !== "/stockroom") { location.replace("/stockroom"); return; } } catch (e) { /* storage unavailable */ }
    const items = (opts.items || []).filter(i => i.show !== false);
    const visible = it => it.show !== false && (typeof it.show === "function" ? !!it.show() : true);
    const val = v => (typeof v === "function" ? v() : v);
    const entry = (it, id) => {
      const inner = '<span class="mi-label">' + esc(val(it.label)) + '</span>' + (it.sub ? '<small>' + esc(val(it.sub) || "") + '</small>' : "");
      return it.href
        ? '<a role="menuitem" data-i="' + id + '" href="' + esc(it.href) + '">' + inner + '</a>'
        : '<button type="button" role="menuitem" data-i="' + id + '">' + inner + '</button>';
    };
    // Built each time the menu opens, so labels and what's shown follow the page (the profile's server, say).
    const body = () => items.map((it, i) => {
      if (!visible(it)) return "";
      if (!it.items) return entry(it, i);
      const kids = it.items.map((k, j) => (visible(k) ? entry(k, i + "." + j) : "")).join("");
      return '<div class="menu-subwrap"><button type="button" role="menuitem" class="menu-subbtn" aria-haspopup="menu" aria-expanded="false" data-sub="' + i + '">' +
        '<span class="mi-label">' + esc(val(it.label)) + '</span>' + (it.sub ? '<small>' + esc(val(it.sub) || "") + '</small>' : "") +
        '<span class="menu-chev" aria-hidden="true">‹</span></button>' +
        '<div class="submenu" role="menu" aria-label="' + esc(val(it.label)) + '">' + (kids || '<span class="menu-empty">Nothing here yet</span>') + '</div></div>';
    }).join("");
    const itemOf = id => { const [a, b] = String(id).split("."); return b == null ? items[+a] : items[+a].items[+b]; };
    root.innerHTML =
      '<button type="button" class="avatar-btn" aria-haspopup="menu" aria-expanded="false" title="Account: ' + esc(me.displayName) + '">' +
        face(me, 32) + '<span class="caret" aria-hidden="true">▾</span></button>' +
      '<div class="menu" role="menu" hidden>' +
        '<div class="menu-head">' + face(me, 40) + '<div class="who"><b>' + esc(me.displayName) + '</b>' +
          '<span>@' + esc(me.username) + (me.role === "admin" ? ' <span class="badge running">Admin</span>' : "") + '</span></div></div>' +
        '<div class="menu-items"></div>' +
        '<div class="menu-sep" role="separator"></div>' +
        '<button type="button" role="menuitem" data-logout="1">Log out</button>' +
      '</div>';

    const btn = root.querySelector(".avatar-btn"), menu = root.querySelector(".menu");
    // Menu items you can reach with the arrow keys right now: the open submenu's, else the top level's.
    const openSub = () => menu.querySelector(".menu-subwrap.open");
    const entries = () => {
      const w = openSub();
      return w ? [...w.querySelectorAll('.submenu [role="menuitem"]')] : [...menu.querySelectorAll('[role="menuitem"]')].filter(e => !e.closest(".submenu"));
    };
    const sub = (w, on, focus) => {
      for (const x of menu.querySelectorAll(".menu-subwrap.open")) if (x !== w || !on) { x.classList.remove("open"); x.firstChild.setAttribute("aria-expanded", "false"); }
      if (!w || !on) return;
      w.classList.add("open"); w.firstChild.setAttribute("aria-expanded", "true");
      if (focus) w.querySelector('.submenu [role="menuitem"]')?.focus();
    };
    const open = focusFirst => {
      menu.querySelector(".menu-items").innerHTML = body();
      menu.hidden = false; btn.setAttribute("aria-expanded", "true");
      if (focusFirst) entries()[0]?.focus();
    };
    const close = refocus => {
      if (menu.hidden) return;
      sub(null, false); menu.hidden = true; btn.setAttribute("aria-expanded", "false");
      if (refocus) btn.focus();
    };
    btn.onclick = () => (menu.hidden ? open(false) : close(false));
    btn.onkeydown = e => { if (e.key === "ArrowDown") { e.preventDefault(); open(true); } };
    root.addEventListener("keydown", e => {
      if (e.key === "Escape" && !menu.hidden) { e.preventDefault(); e.stopPropagation(); close(true); }
    });
    menu.addEventListener("mouseover", e => {
      const w = e.target.closest(".menu-subwrap");
      if (w) sub(w, true, false); else if (e.target.closest('[role="menuitem"]')) sub(null, false);
    });
    menu.onkeydown = e => {
      const list = entries(), at = list.indexOf(document.activeElement);
      const w = document.activeElement && document.activeElement.closest(".menu-subwrap");
      if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && w) {
        e.preventDefault();
        const inSub = !!document.activeElement.closest(".submenu");
        // The submenu opens to the left of the menu, so ← goes in and → comes back out (and either opens it).
        if (!inSub) sub(w, true, true); else if (e.key === "ArrowRight") { sub(null, false); w.firstChild.focus(); }
        return;
      }
      if (!list.length) return;
      if (e.key === "ArrowDown") { e.preventDefault(); list[(at + 1) % list.length].focus(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); list[(at - 1 + list.length) % list.length].focus(); }
      else if (e.key === "Tab") close(false);
    };
    menu.onclick = async e => {
      const sb = e.target.closest(".menu-subbtn");
      if (sb) { const w = sb.parentElement; sub(w, !w.classList.contains("open"), e.detail === 0); return; }
      const b = e.target.closest("button[role=menuitem]");
      if (!b) { if (e.target.closest("a[role=menuitem]")) close(false); return; }
      close(false);
      if (b.dataset.logout) {
        if (opts.onLogout) await opts.onLogout();
        await fetch("/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => {});
        location.href = "/";
      } else itemOf(b.dataset.i).onClick();
    };
    document.addEventListener("click", e => { if (!root.contains(e.target)) close(false); });
  }

  window.AccountMenu = { mount };
})();
