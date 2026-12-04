// The item window (editor and Stockroom): what the item is worth where (the hover card's facts) and a chart of its
// marketplace prices per day, from GET /api/markets/:id/history.
//
//   PriceHistory.open({ ft, name, iconHtml?, facts?, market?: { id, name } })
(function () {
  const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = v => v == null ? "–" : (Math.round(v * 100) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 });
  const RANGES = [["7", "7 days"], ["30", "30 days"], ["90", "90 days"], ["all", "All"]];
  const RANGE_KEY = "bcedit.chartrange.v1";
  let box = null, state = null;

  function el() {
    if (box) return box;
    box = document.createElement("div");
    box.className = "modal ph-modal"; box.id = "priceHistory";
    box.innerHTML = `<div class="box" role="dialog" aria-modal="true" aria-labelledby="phTitle">
      <div class="ph-head"><span class="ph-icon"></span><div><h2 id="phTitle"></h2><div class="mono ph-ft"></div></div>
        <button class="ph-close" aria-label="Close">✕</button></div>
      <div class="ph-body"><div class="ph-chartwrap">
        <div class="ph-bar"><b class="ph-mkt"></b><div class="seg ph-ranges">${RANGES.map(([v, l]) => `<button data-r="${v}">${l}</button>`).join("")}</div></div>
        <div class="ph-chart"></div><div class="ph-legend">
          <span><i class="k-low"></i>Daily low</span><span><i class="k-avg"></i>Average</span><span><i class="k-band"></i>Low – high</span><span><i class="k-qty"></i>Quantity listed</span></div>
        <div class="ph-tip" hidden></div>
      </div><div class="ph-facts itemcard-static"></div></div></div>`;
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
    return box;
  }

  async function open(opt) {
    const b = el();
    let range = "30"; try { range = localStorage.getItem(RANGE_KEY) || "30"; } catch { /* storage unavailable */ }
    state = { ...opt, range, days: null, error: null };
    b.querySelector("#phTitle").textContent = opt.name;
    b.querySelector(".ph-ft").textContent = opt.ft;
    b.querySelector(".ph-icon").innerHTML = opt.iconHtml || "";
    b.querySelector(".ph-facts").innerHTML = opt.facts ? window.ItemCard.html(opt.facts) : "";
    b.querySelector(".ph-mkt").textContent = opt.market ? opt.market.name + " · price per day" : "";
    b.classList.add("on");
    draw();
    if (!opt.market) return;
    const mine = state;
    try {
      const r = await fetch(`/api/markets/${encodeURIComponent(opt.market.id)}/history?ft=${encodeURIComponent(opt.ft)}`, { credentials: "same-origin" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      if (state === mine) { state.days = j.days; draw(); }
    } catch (e) {
      if (state === mine) { state.error = "Couldn't load the price history. Try again."; draw(); }
    }
  }

  // Days with no listing are gaps; the range counts back from the last day seen (or today).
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
  function addDays(day, n) { const t = new Date(day + "T00:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); }

  function draw() {
    const b = el(), host = b.querySelector(".ph-chart");
    for (const x of b.querySelectorAll(".ph-ranges button")) x.classList.toggle("on", x.dataset.r === state.range);
    b.querySelector(".ph-ranges").hidden = b.querySelector(".ph-legend").hidden = !state.market;
    if (!state.market) { host.innerHTML = '<div class="ph-empty">Pick a marketplace under <b>Prices from</b> to see this item\'s prices over time.</div>'; return; }
    if (state.error) { host.innerHTML = `<div class="ph-empty">${esc(state.error)}</div>`; return; }
    if (!state.days) { host.innerHTML = '<div class="ph-empty">Loading…</div>'; return; }
    const pts = series();
    if (!pts.some(p => p[1] != null)) {
      host.innerHTML = `<div class="ph-empty">${state.days.length ? "Not listed in this period." : "Never listed on this marketplace."}</div>`;
      return;
    }
    const W = 640, H = 260, L = 56, R = 46, T = 12, B = 28, pw = W - L - R, ph = H - T - B;
    const vals = pts.flatMap(p => p[1] == null ? [] : [p[1], p[3]]);
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (hi === lo) { hi += Math.max(1, hi * 0.1); lo = Math.max(0, lo - Math.max(1, lo * 0.1)); }
    const pad = (hi - lo) * 0.08; lo = Math.max(0, lo - pad); hi += pad;
    const qmax = Math.max(1, ...pts.map(p => p[5] ?? p[4] ?? 0));
    const n = pts.length, step = pw / n;
    const x = i => L + step * (i + 0.5), y = v => T + ph - (v - lo) / (hi - lo) * ph, yq = v => T + ph - v / qmax * ph * 0.3;
    const path = k => { let d = "", pen = false; pts.forEach((p, i) => { if (p[k] == null) { pen = false; return; } d += (pen ? "L" : "M") + x(i).toFixed(1) + " " + y(p[k]).toFixed(1); pen = true; }); return d; };
    // Low–high band, drawn per run of listed days.
    let band = "", run = [];
    const flush = () => { if (run.length) band += "M" + run.map(i => x(i).toFixed(1) + " " + y(pts[i][3]).toFixed(1)).join("L") + "L" + run.slice().reverse().map(i => x(i).toFixed(1) + " " + y(pts[i][1]).toFixed(1)).join("L") + "Z"; run = []; };
    pts.forEach((p, i) => { if (p[1] == null) flush(); else run.push(i); }); flush();
    const ticks = niceTicks(lo, hi, 4);
    const labelEvery = Math.max(1, Math.ceil(n / 6));
    const fmtDay = d => new Date(d + "T00:00:00Z").toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
    const bw = Math.max(1, Math.min(14, step * 0.6));
    host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="ph-svg" role="img" aria-label="Price per day">
      ${ticks.map(t => `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/><text class="ax" x="${L - 6}" y="${(y(t) + 4).toFixed(1)}" text-anchor="end">${money(t)}</text>`).join("")}
      ${pts.map((p, i) => { const q = p[5] ?? (p[4] || 0); return q ? `<rect class="qty" x="${(x(i) - bw / 2).toFixed(1)}" y="${yq(q).toFixed(1)}" width="${bw.toFixed(1)}" height="${(T + ph - yq(q)).toFixed(1)}"/>` : ""; }).join("")}
      <text class="ax" x="${W - R + 6}" y="${(T + ph * 0.7 + 4).toFixed(1)}">${qmax.toLocaleString()}</text>
      <path class="band" d="${band}"/><path class="avg" d="${path(2)}"/><path class="low" d="${path(1)}"/>
      ${pts.map((p, i) => p[1] != null && (i === 0 || pts[i - 1][1] == null) && (i === n - 1 || pts[i + 1][1] == null) ? `<circle class="lowdot" cx="${x(i).toFixed(1)}" cy="${y(p[1]).toFixed(1)}" r="2.5"/>` : "").join("")}
      ${pts.map((p, i) => i % labelEvery === 0 ? `<text class="ax" x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle">${fmtDay(p[0])}</text>` : "").join("")}
      <line class="cursor" y1="${T}" y2="${T + ph}" x1="-10" x2="-10"/>
      <rect class="hit" x="${L}" y="${T}" width="${pw}" height="${ph}"/></svg>`;
    const svg = host.querySelector("svg"), tip = b.querySelector(".ph-tip"), cur = svg.querySelector(".cursor");
    svg.querySelector(".hit").addEventListener("mousemove", e => {
      const r = svg.getBoundingClientRect(), sx = (e.clientX - r.left) / r.width * W;
      const i = Math.max(0, Math.min(n - 1, Math.floor((sx - L) / step))), p = pts[i];
      cur.setAttribute("x1", x(i)); cur.setAttribute("x2", x(i));
      tip.innerHTML = `<b>${esc(fmtDay(p[0]))}</b>` + (p[1] == null ? "<div>Not listed</div>"
        : `<div>Low <b>${money(p[1])}</b></div><div>Average ${money(p[2])}</div><div>High ${money(p[3])}</div>` +
          `<div class="muted">${p[4]} listing${p[4] === 1 ? "" : "s"}${p[5] != null ? ` · ${p[5].toLocaleString()} listed` : ""}</div>`);
      tip.hidden = false;
      const wrap = b.querySelector(".ph-chartwrap").getBoundingClientRect();
      const left = e.clientX - wrap.left + 14, w = tip.offsetWidth;
      tip.style.left = (left + w > wrap.width ? left - w - 28 : left) + "px";
      tip.style.top = (e.clientY - wrap.top - 10) + "px";
    });
    svg.querySelector(".hit").addEventListener("mouseleave", () => { tip.hidden = true; cur.setAttribute("x1", -10); cur.setAttribute("x2", -10); });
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
