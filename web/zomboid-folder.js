// The Project Zomboid folder (%USERPROFILE%\Zomboid) on this computer, connected once so file windows open right in
// it and the editor can read and write its files (File System Access API: Chrome and Edge). A browser can't open a
// folder by path, so the user picks it once; the browser remembers it (kept in IndexedDB, asked again for permission
// after a restart).
//
// Paths are relative to the Zomboid folder:
//   ZFolder.BC       mod_storage/eury_containers   Better Containers' files (since the mod_storage update)
//   ZFolder.BC_OLD   Lua/BetterContainers          where Better Containers kept them before
//   ZFolder.STOCK    Lua/Stockroom                 Stockroom saves
// Before the mod_storage update the Lua folder itself was connected. Such a connection still reaches Lua/...,
// but not mod_storage: status() says "lua" and the user is asked to connect the Zomboid folder instead.
//
//   ZFolder.supported                     this browser can do it
//   ZFolder.connect()                     asks for the Zomboid folder; true when connected
//   ZFolder.status()                      "none" | "ask" (connected, permission needed) | "ok" | "lua" (the old Lua connection)
//   ZFolder.reaches(path)                 the connection can reach that path (mod_storage needs the Zomboid folder)
//   ZFolder.pick(path, { accept, multiple, description })   File[] from a window opened in <path>
//   ZFolder.files(path, test)             { name, file }[] read straight from <path> (asks permission); null if unreachable
//   ZFolder.write(path, name, text)       writes <path>\<name>
//   ZFolder.renderBox(el)                 the "Zomboid folder" box with its Connect button
(function () {
  const supported = typeof window.showDirectoryPicker === "function" && typeof window.showOpenFilePicker === "function";
  const DB = "bcedit-folders", STORE = "handles", KEY = "zomboid", OLD_KEY = "lua";
  const BC = "mod_storage/eury_containers", BC_OLD = "Lua/BetterContainers", STOCK = "Lua/Stockroom";
  let root = null, loaded = false;

  function idb(mode, fn) {
    return new Promise((resolve, reject) => {
      const open = indexedDB.open(DB, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(STORE);
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction(STORE, mode), req = fn(tx.objectStore(STORE));
        tx.oncomplete = () => { open.result.close(); resolve(req && req.result); };
        tx.onerror = () => { open.result.close(); reject(tx.error); };
      };
    });
  }
  async function load() {
    if (loaded || !supported) return root;
    loaded = true;
    try { root = (await idb("readonly", s => s.get(KEY))) || (await idb("readonly", s => s.get(OLD_KEY))) || null; } catch { root = null; }
    return root;
  }
  const isLua = () => !!root && root.name.toLowerCase() === "lua";
  async function permission(ask) {
    if (!(await load())) return false;
    const opts = { mode: "readwrite" };
    if ((await root.queryPermission(opts)) === "granted") return true;
    return ask ? (await root.requestPermission(opts)) === "granted" : false;
  }
  async function status() {
    if (!supported || !(await load())) return "none";
    if (!(await permission(false))) return "ask";
    return isLua() ? "lua" : "ok";
  }
  // The path's parts below the connected folder, or null when it can't be reached from there.
  function parts(path) {
    const p = path.split("/").filter(Boolean);
    if (!isLua()) return p;
    return p[0] && p[0].toLowerCase() === "lua" ? p.slice(1) : null;
  }
  const reaches = path => !!root && parts(path) !== null;

  // The user picks %USERPROFILE%\Zomboid (the folder that holds Lua and mod_storage).
  async function connect() {
    if (!supported) return false;
    let dir;
    try { dir = await window.showDirectoryPicker({ id: "zomboid", mode: "readwrite", startIn: "documents" }); } catch { return false; }
    const n = dir.name.toLowerCase();
    if (["lua", "mod_storage", "eury_containers", "bettercontainers", "stockroom"].includes(n)) {
      alert(`Pick the Zomboid folder itself (the one that holds Lua and mod_storage), not "${dir.name}", so both Better Containers and Stockroom files can be reached.`);
      return false;
    }
    if (n !== "zomboid" && !confirm(`"${dir.name}" isn't called Zomboid. Use it anyway? The usual folder is %USERPROFILE%\\Zomboid.`)) return false;
    root = dir; loaded = true;
    try { await idb("readwrite", s => { s.delete(OLD_KEY); return s.put(dir, KEY); }); } catch { /* kept for this visit only */ }
    return true;
  }
  async function forget() {
    root = null;
    try { await idb("readwrite", s => { s.delete(OLD_KEY); return s.delete(KEY); }); } catch { /* nothing kept */ }
  }

  async function sub(path, create = false) {
    const p = parts(path);
    if (p === null || !(await permission(true))) return null;
    let dir = root;
    try { for (const name of p) dir = await dir.getDirectoryHandle(name, { create }); } catch { return null; }
    return dir;
  }

  // A file window that opens in <path> (or where the user last was for this kind of file, without a connection).
  async function pick(path, { accept = [".txt"], multiple = true, description = "Files" } = {}) {
    if (!supported) return null;
    const st = await status();
    const start = (st === "ok" || st === "lua") && reaches(path) ? await sub(path) : null;
    try {
      const handles = await window.showOpenFilePicker({
        id: "zomboid-" + path.toLowerCase().replace(/[^a-z0-9]+/g, "-"), multiple, ...(start ? { startIn: start } : {}),
        types: [{ description, accept: { "text/plain": accept } }], excludeAcceptAllOption: false });
      return Promise.all(handles.map(h => h.getFile()));
    } catch (e) { return e && e.name === "AbortError" ? [] : null; }
  }
  async function files(path, test) {
    const dir = await sub(path);
    if (!dir) return null;
    const out = [];
    for await (const [n, h] of dir.entries()) if (h.kind === "file" && (!test || test(n))) out.push({ name: n, file: await h.getFile() });
    return out;
  }
  async function write(path, fileName, text) {
    if (!reaches(path)) throw new Error("Connect the Zomboid folder first (Settings → Zomboid folder)");
    const dir = await sub(path, true);
    if (!dir) throw new Error("No permission to write in the Zomboid folder");
    const f = await dir.getFileHandle(fileName, { create: true }), w = await f.createWritable();
    await w.write(text); await w.close();
  }

  async function renderBox(el) {
    if (!el) return;
    if (!supported) {
      el.innerHTML = '<b>Zomboid folder</b><p class="help">This browser can\'t open folders directly. Use Chrome or Edge to load and save straight from <span class="mono">%USERPROFILE%\\Zomboid</span>; here, file windows open where you last were.</p>';
      return;
    }
    const st = await status();
    el.innerHTML = '<b>Zomboid folder</b>' + (st === "none"
      ? '<p class="help">Connect your <span class="mono">%USERPROFILE%\\Zomboid</span> folder once. Then file windows open right there, <b>Load from game</b> reads your .ini files in one click, and <b>Save to game</b> writes them back. Browsers can\'t jump to a folder by its path, so pick it yourself the first time: in the window, paste <span class="mono">%USERPROFILE%\\Zomboid</span> into the address bar.</p><div class="acts"><button data-zf="connect" class="primary">Connect Zomboid folder…</button></div>'
      : st === "lua"
        ? '<p class="help">Connected: <span class="mono">Lua</span>. Better Containers now keeps its files in <span class="mono">Zomboid\\mod_storage\\eury_containers</span>, which this connection can\'t reach. Connect the <span class="mono">%USERPROFILE%\\Zomboid</span> folder instead (Stockroom keeps working either way).</p><div class="acts"><button data-zf="connect" class="primary">Connect Zomboid folder…</button><button data-zf="forget">Disconnect</button></div>'
        : `<p class="help">Connected: <span class="mono">${esc(root.name)}</span>${st === "ask" ? ". The browser will ask to let the editor use it again." : "."}</p><div class="acts"><button data-zf="connect">Change…</button><button data-zf="forget">Disconnect</button></div>`);
    el.onclick = async e => {
      const b = e.target.closest("[data-zf]"); if (!b) return;
      if (b.dataset.zf === "connect" && await connect()) document.dispatchEvent(new CustomEvent("zfolder"));
      if (b.dataset.zf === "forget") { await forget(); document.dispatchEvent(new CustomEvent("zfolder")); }
      renderBox(el);
    };
  }
  const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  window.ZFolder = { supported, connect, forget, status, reaches, pick, files, write, renderBox, BC, BC_OLD, STOCK };
})();
