// The Project Zomboid Lua folder (%USERPROFILE%\Zomboid\Lua) on this computer, connected once so file windows
// open right in it and the editor can read and write its files (File System Access API: Chrome and Edge).
// A browser can't open a folder by path, so the user picks the Lua folder once; the browser remembers it (kept in
// IndexedDB, asked again for permission after a restart).
//
//   ZFolder.supported                     this browser can do it
//   ZFolder.connect()                     asks for the Lua folder; true when connected
//   ZFolder.status()                      "none" | "ask" (connected, permission needed) | "ok"
//   ZFolder.pick(sub, { accept, multiple, description })   File[] from a window opened in Lua\<sub>
//   ZFolder.files(sub, test)              { name, file }[] read straight from Lua\<sub> (asks permission)
//   ZFolder.write(sub, name, text)        writes Lua\<sub>\<name>
//   ZFolder.renderBox(el)                 the "Zomboid folder" box with its Connect button
(function () {
  const supported = typeof window.showDirectoryPicker === "function" && typeof window.showOpenFilePicker === "function";
  const DB = "bcedit-folders", STORE = "handles", KEY = "lua";
  let lua = null, loaded = false;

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
    if (loaded || !supported) return lua;
    loaded = true;
    try { lua = (await idb("readonly", s => s.get(KEY))) || null; } catch { lua = null; }
    return lua;
  }
  async function permission(ask) {
    if (!(await load())) return false;
    const opts = { mode: "readwrite" };
    if ((await lua.queryPermission(opts)) === "granted") return true;
    return ask ? (await lua.requestPermission(opts)) === "granted" : false;
  }
  async function status() {
    if (!supported || !(await load())) return "none";
    return (await permission(false)) ? "ok" : "ask";
  }

  // The user picks %USERPROFILE%\Zomboid\Lua (or the Zomboid folder, or one of Lua's subfolders: we find Lua).
  async function connect() {
    if (!supported) return false;
    let dir;
    try { dir = await window.showDirectoryPicker({ id: "zomboid-lua", mode: "readwrite", startIn: "documents" }); } catch { return false; }
    if (dir.name.toLowerCase() === "zomboid") { try { dir = await dir.getDirectoryHandle("Lua"); } catch { /* not there */ } }
    else if (["bettercontainers", "stockroom"].includes(dir.name.toLowerCase())) {
      alert("Pick the Lua folder itself (the one that holds " + dir.name + "), so both Better Containers and Stockroom files can be reached.");
      return false;
    }
    if (dir.name.toLowerCase() !== "lua" && !confirm(`"${dir.name}" isn't called Lua. Use it anyway? The usual folder is %USERPROFILE%\\Zomboid\\Lua.`)) return false;
    lua = dir; loaded = true;
    try { await idb("readwrite", s => s.put(dir, KEY)); } catch { /* kept for this visit only */ }
    return true;
  }
  async function forget() { lua = null; try { await idb("readwrite", s => s.delete(KEY)); } catch { /* nothing kept */ } }

  async function sub(name, create = false) {
    if (!(await permission(true))) return null;
    try { return await lua.getDirectoryHandle(name, { create }); } catch { return null; }
  }

  // A file window that opens in Lua\<sub> (or where the user last was for this kind of file, without a connection).
  async function pick(name, { accept = [".txt"], multiple = true, description = "Files" } = {}) {
    if (!supported) return null;
    const start = (await status()) === "ok" ? await sub(name) : null;
    try {
      const handles = await window.showOpenFilePicker({
        id: "zomboid-" + name.toLowerCase(), multiple, ...(start ? { startIn: start } : {}),
        types: [{ description, accept: { "text/plain": accept } }], excludeAcceptAllOption: false });
      return Promise.all(handles.map(h => h.getFile()));
    } catch (e) { return e && e.name === "AbortError" ? [] : null; }
  }
  async function files(name, test) {
    const dir = await sub(name);
    if (!dir) return null;
    const out = [];
    for await (const [n, h] of dir.entries()) if (h.kind === "file" && (!test || test(n))) out.push({ name: n, file: await h.getFile() });
    return out;
  }
  async function write(name, fileName, text) {
    const dir = await sub(name, true);
    if (!dir) throw new Error("No permission to write in the Zomboid folder");
    const f = await dir.getFileHandle(fileName, { create: true }), w = await f.createWritable();
    await w.write(text); await w.close();
  }

  async function renderBox(el) {
    if (!el) return;
    if (!supported) {
      el.innerHTML = '<b>Zomboid folder</b><p class="help">This browser can\'t open folders directly. Use Chrome or Edge to load and save straight from <span class="mono">%USERPROFILE%\\Zomboid\\Lua</span>; here, file windows open where you last were.</p>';
      return;
    }
    const st = await status();
    el.innerHTML = '<b>Zomboid folder</b>' + (st === "none"
      ? '<p class="help">Connect your <span class="mono">%USERPROFILE%\\Zomboid\\Lua</span> folder once. Then file windows open right there, <b>Load from game</b> reads your .ini files in one click, and <b>Save to game</b> writes them back. Browsers can\'t jump to a folder by its path, so pick it yourself the first time: in the window, paste <span class="mono">%USERPROFILE%\\Zomboid\\Lua</span> into the address bar.</p><div class="acts"><button data-zf="connect" class="primary">Connect Zomboid folder…</button></div>'
      : `<p class="help">Connected: <span class="mono">${esc(lua.name)}</span>${st === "ask" ? ". The browser will ask to let the editor use it again." : "."}</p><div class="acts"><button data-zf="connect">Change…</button><button data-zf="forget">Disconnect</button></div>`);
    el.onclick = async e => {
      const b = e.target.closest("[data-zf]"); if (!b) return;
      if (b.dataset.zf === "connect" && await connect()) document.dispatchEvent(new CustomEvent("zfolder"));
      if (b.dataset.zf === "forget") { await forget(); document.dispatchEvent(new CustomEvent("zfolder")); }
      renderBox(el);
    };
  }
  const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  window.ZFolder = { supported, connect, forget, status, pick, files, write, renderBox };
})();
