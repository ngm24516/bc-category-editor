// The item window (editor and Stockroom): the item's key prices at a glance and a chart of its marketplace prices
// per day, from GET /api/markets/:id/history. Hovering a day lists every listing up that day: price, quantity, seller.
//
//   PriceHistory.open({ ft, name, iconHtml?, facts?, market?: { id, name } })   facts: see web/item-card.js
(function () {
  const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = v => v == null ? "–" : (Math.round(v * 100) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 });
  const RANGES = [["7", "7D"], ["30", "30D"], ["90", "90D"], ["all", "All"]];
  const RANGE_KEY = "bcedit.chartrange.v1";
  const TIP_ROWS = 8;
  let box = null, state = null;

  function el() {
    if (box) return box;
    box = document.createElement("div");
    box.className = "modal ph-modal"; box.id = "priceHistory";
    box.innerHTML = `<div class="box" role="dialog" aria-modal="true" aria-labelledby="phTitle">
      <header class="ph-head">
        <span class="ph-icon"></span>
        <div class="ph-names"><h2 id="phTitle"></h2><div class="ph-sub"><span class="mono ph-ft"></span><span class="ph-mkt"></span></div></div>
        <button class="ph-close" aria-label="Close" title="Close (Esc)">✕</button>
      </header>
      <div class="ph-tiles"></div>
      <section class="ph-chartwrap">
        <div class="ph-bar"><h3>Price per day</h3><div class="ph-ranges" role="group" aria-label="Range">${RANGES.map(([v, l]) => `<button data-r="${v}">${l}</button>`).join("")}</div></div>
        <div class="ph-chart"></div>
        <div class="ph-legend"><span><i class="k-low"></i>Daily low</span><span><i class="k-avg"></i>Average</span><span><i class="k-band"></i>Low – high</span><span><i class="k-qty"></i>Quantity listed</span><span class="ph-hint">Hover a day for its listings</span></div>
        <div class="ph-tip" hidden></div>
      </section>
      <div class="ph-notes"></div>
    </div>`;
    document.body.appendChild(box);
    const close = () => { box.classList.remove("on"); state = null; };
    box.querySelector(".ph-close").onclick = close;
    box.addEventListener("mousedown", e => { if (e.target === box) close(); });
    document.addEventListener("keydown", e => { if (e.key === "Escape" && box.classList.contains("on")) { e.stopPropagation(); close(); } }, true);
    box.querySelector(".ph-ranges").onclick = e => {
      const b = e.target.closest("button"); if (!b || !state) return;
      state.range = b.dataset.r; try { localStorage.setItem(RANGE_KEY, state.range); } catch { /* storage unavailable */ }
      draw();
    };
    new ResizeObserver(() => { if (state && box.classList.contains("on")) draw(); }).observe(box.querySelector(".ph-chart"));
    return box;
  }

  // The key numbers as tiles: the marketplace first, then what Server Economy pays or charges.
  function tiles(f) {
    const t = [], m = f && f.market;
    const tile = (label, value, sub, cls = "") => `<div class="ph-tile ${cls}"><span>${label}</span><b>${value}</b>${sub ? `<small>${sub}</small>` : ""}</div>`;
    if (m) {
      t.push(m.now != null
        ? tile("Cheapest now", "$" + money(m.now), (m.qty != null ? `${m.qty.toLocaleString()} listed · ` : "") + esc(m.owner || m.shop || ""), "lead")
        : tile("Cheapest now", "Not listed", "", "lead muted"));
      if (m.mine) t.push(tile(m.mine.undercut ? "⚠ Your listing" : "Your listing", "$" + money(m.mine.price),
        m.mine.undercut ? `$${money(m.mine.price - m.now)} above the cheapest` : "You're the cheapest", m.mine.undercut ? "warn" : "ok"));
      if (m.avgLow != null) t.push(tile("Avg daily low", "$" + money(m.avgLow), `over ${m.days} day${m.days === 1 ? "" : "s"}`));
      t.push(tile("Average", "$" + money(m.avg), `${m.n.toLocaleString()} listing${m.n === 1 ? "" : "s"}`));
      t.push(tile("Low – high", `$${money(m.low)} – $${money(m.high)}`, "all time"));
    }
    if (f && f.atm) t.push(tile("ATM pays", "$" + money(f.atm.each), f.atm.condition ? "at full condition" : ""));
    if (f && f.store) t.push(tile("Server store", "$" + money(f.store.price), f.store.fluct ? `± up to ${f.store.fluct}% with stock` : ""));
    if (f && f.blackMarket) t.push(tile("Black Market", "≈ $" + money(f.blackMarket.each), `≈ $${money(f.blackMarket.dmz)} at DMZ sites`));
    if (f && f.weight != null) t.push(tile("Weight", esc(f.weight), f.qty != null ? `you have ${f.qty.toLocaleString()}` : ""));
    else if (f && f.qty != null) t.push(tile("You have", f.qty.toLocaleString(), ""));
    return t.join("");
  }

  async function open(opt) {
    const b = el();
    let range = "30"; try { range = localStorage.getItem(RANGE_KEY) || "30"; } catch { /* storage unavailable */ }
    state = { ...opt, range, days: null, listings: [], error: null };
    b.querySelector("#phTitle").textContent = opt.name;
    b.querySelector(".ph-ft").textContent = opt.ft;
    b.querySelector(".ph-mkt").textContent = opt.market ? opt.market.name : "";
    b.querySelector(".ph-icon").innerHTML = opt.iconHtml || "";
    b.querySelector(".ph-tiles").innerHTML = tiles(opt.facts);
    b.querySelector(".ph-notes").textContent = opt.facts && opt.facts.settings ? opt.facts.settings : "";
    b.classList.add("on");
    draw();
    if (!opt.market) return;
    const mine = state;
    try {
      const r = await fetch(`/api/markets/${encodeURIComponent(opt.market.id)}/history?ft=${encodeURIComponent(opt.ft)}`, { credentials: "same-origin" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      if (state === mine) { state.days = j.days; state.listings = j.listings || []; draw(); }
    } catch {
      if (state === mine) { state.error = "Couldn't load the price history. Try again."; draw(); }
    }
  }

  function addDays(day, n) { const t = new Date(day + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); }
  const fmtDay = (d, year) => new Date(d + "T00:00:00Z").toLocaleDateString(undefined, { month: "short", day: "numeric", ...(year ? { year: "numeric" } : {}), timeZone: "UTC" });

  // Every day of the range; days with no listing are gaps. The range ends today (or the last day seen).
  function series() {
    const all = state.days || [];
    if (!all.length) return [];
    const byDay = new Map(all.map(d => [d[0], d]));
    const today = new Date().toISOString().slice(0, 10);
    const last = all.at(-1)[0] > today ? all.at(-1)[0] : today;
    const first = state.range === "all" ? all[0][0] : addDays(last, -(Number(state.range) - 1));
    const out = [];
    for (let d = first; d <= last; d = addDays(d, 1)) out.push(byDay.get(d) || [d, null, null, null, 0, null]);
    return out;
  }

  function draw() {
    const b = el(), host = b.querySelector(".ph-chart");
    for (const x of b.querySelectorAll(".ph-ranges button")) x.classList.toggle("on", x.dataset.r === state.range);
    b.querySelector(".ph-ranges").hidden = b.querySelector(".ph-legend").hidden = !state.market;
    b.querySelector(".ph-tip").hidden = true;
    const empty = html => { host.innerHTML = `<div class="ph-empty">${html}</div>`; };
    if (!state.market) return empty("Pick a marketplace under <b>Prices from</b> to see this item's prices over time.");
    if (state.error) return empty(esc(state.error));
    if (!state.days) return empty("Loading…");
    const pts = series();
    if (!pts.some(p => p[1] != null)) return empty(state.days.length ? "Not listed in this period. Try a longer range." : "Never listed on this marketplace.");

    const W = Math.max(320, Math.round(host.clientWidth || 640)), H = 280, L = 58, R = 16, T = 14, B = 26;
    const pw = W - L - R, ph = H - T - B;
    const vals = pts.flatMap(p => p[1] == null ? [] : [p[1], p[3]]);
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (hi === lo) { hi += Math.max(1, hi * 0.1); lo = Math.max(0, lo - Math.max(1, lo * 0.1)); }
    const pad = (hi - lo) * 0.08; lo = Math.max(0, lo - pad); hi += pad;
    const qOf = p => p[5] ?? (p[4] || 0), qmax = Math.max(1, ...pts.map(qOf));
    const n = pts.length, step = pw / n;
    const x = i => L + step * (i + 0.5), y = v => T + ph - (v - lo) / (hi - lo) * ph, yq = v => T + ph - v / qmax * ph * 0.22;
    const line = k => { let d = "", pen = false; pts.forEach((p, i) => { if (p[k] == null) { pen = false; return; } d += (pen ? "L" : "M") + x(i).toFixed(1) + " " + y(p[k]).toFixed(1); pen = true; }); return d; };
    let band = "", run = [];
    const flush = () => { if (run.length) band += "M" + run.map(i => x(i).toFixed(1) + " " + y(pts[i][3]).toFixed(1)).join("L") + "L" + run.slice().reverse().map(i => x(i).toFixed(1) + " " + y(pts[i][1]).toFixed(1)).join("L") + "Z"; run = []; };
    pts.forEach((p, i) => { if (p[1] == null) flush(); else run.push(i); }); flush();
    const ticks = niceTicks(lo, hi, 4), labelEvery = Math.max(1, Math.ceil(n / Math.max(3, Math.floor(pw / 90))));
    const bw = Math.max(1.5, Math.min(16, step * 0.55));
    const dots = n <= 45;   // one dot per day when there's room: the "recorded points"
    host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" class="ph-svg" role="img" aria-label="Price per day">
      ${ticks.map(t => `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/><text class="ax" x="${L - 8}" y="${(y(t) + 4).toFixed(1)}" text-anchor="end">$${money(t)}</text>`).join("")}
      ${pts.map((p, i) => { const q = qOf(p); return q ? `<rect class="qty" x="${(x(i) - bw / 2).toFixed(1)}" y="${yq(q).toFixed(1)}" width="${bw.toFixed(1)}" height="${(T + ph - yq(q)).toFixed(1)}" rx="1.5"/>` : ""; }).join("")}
      <path class="band" d="${band}"/><path class="avg" d="${line(2)}"/><path class="low" d="${line(1)}"/>
      ${pts.map((p, i) => p[1] != null && (dots || i === 0 || pts[i - 1][1] == null || i === n - 1 || pts[i + 1][1] == null) ? `<circle class="lowdot" cx="${x(i).toFixed(1)}" cy="${y(p[1]).toFixed(1)}" r="3"/>` : "").join("")}
      ${pts.map((p, i) => i % labelEvery === 0 ? `<text class="ax" x="${x(i).toFixed(1)}" y="${H - 6}" text-anchor="middle">${fmtDay(p[0])}</text>` : "").join("")}
      <line class="cursor" y1="${T}" y2="${T + ph}" x1="-99" x2="-99"/><circle class="hot" r="5" cx="-99" cy="-99"/>
      <rect class="hit" x="${L}" y="${T}" width="${pw}" height="${ph}"/></svg>`;

    const svg = host.querySelector("svg"), tip = b.querySelector(".ph-tip"), cur = svg.querySelector(".cursor"), hot = svg.querySelector(".hot");
    const hit = svg.querySelector(".hit");
    hit.addEventListener("mousemove", e => {
      const r = svg.getBoundingClientRect(), sx = (e.clientX - r.left) / r.width * W;
      const i = Math.max(0, Math.min(n - 1, Math.floor((sx - L) / step))), p = pts[i];
      cur.setAttribute("x1", x(i)); cur.setAttribute("x2", x(i));
      if (p[1] != null) { hot.setAttribute("cx", x(i)); hot.setAttribute("cy", y(p[1])); } else { hot.setAttribute("cx", -99); }
      tip.innerHTML = tipHtml(p);
      tip.hidden = false;
      const wrap = b.querySelector(".ph-chartwrap").getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
      let left = e.clientX - wrap.left + 16;
      if (left + w > wrap.width) left = e.clientX - wrap.left - w - 16;
      tip.style.left = Math.max(0, left) + "px";
      tip.style.top = Math.max(0, Math.min(wrap.height - h, e.clientY - wrap.top - h / 2)) + "px";
    });
    hit.addEventListener("mouseleave", () => { tip.hidden = true; cur.setAttribute("x1", -99); cur.setAttribute("x2", -99); hot.setAttribute("cx", -99); });
  }

  // A day's numbers and every listing that was up that day, cheapest first: price, quantity, seller and shop.
  function tipHtml(p) {
    const head = `<div class="tt-day">${esc(fmtDay(p[0], true))}</div>`;
    if (p[1] == null) return head + '<div class="tt-none">Nothing listed</div>';
    const up = state.listings.filter(l => l[4] <= p[0] && p[0] <= l[5]);
    const rows = up.slice(0, TIP_ROWS).map((l, k) => `<tr class="${k === 0 ? "best" : ""}"><td class="pr">$${money(l[0])}</td>` +
      `<td class="q">${l[1] != null ? "×" + l[1].toLocaleString() : ""}</td><td class="who">${esc(l[2] || "Unknown seller")}${l[3] ? `<small>${esc(l[3])}</small>` : ""}</td></tr>`).join("");
    return head +
      `<div class="tt-stats"><span>Low <b>$${money(p[1])}</b></span><span>Avg <b>$${money(p[2])}</b></span><span>High <b>$${money(p[3])}</b></span></div>` +
      (rows ? `<table class="tt-list">${rows}</table>` : "") +
      (up.length > TIP_ROWS ? `<div class="tt-more">+ ${up.length - TIP_ROWS} more listing${up.length - TIP_ROWS === 1 ? "" : "s"}</div>` : "") +
      `<div class="tt-foot">${p[4]} listing${p[4] === 1 ? "" : "s"}${p[5] != null ? ` · ${p[5].toLocaleString()} for sale` : ""}</div>`;
  }

  function niceTicks(lo, hi, count) {
    const raw = (hi - lo) / count, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
    const step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag;
    const out = [];
    for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) out.push(Math.round(t * 100) / 100);
    return out;
  }

  window.PriceHistory = { open };
})();
