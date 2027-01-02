// Stockroom inventories: each signed-in user's characters and what they have in their safehouse, imported
// from the Stockroom mod's save files (decoded in the browser; only item totals are sent). User data: every
// query goes through withUser() and the table has row-level security. Teammates can read each other's characters
// (migration 021, server/teams.js), so the queries here also say user_id = app_user_id(): this is your own.
//
//   GET    /api/stockroom?set=   { characters: [{ id, label, sequence, houses, items, importedAt, setId, imports }] }
//                                 a profile's characters (and any not tied to a profile yet); all without ?set
//   PUT    /api/stockroom        { set?, characters: [{ identity, label, sequence, houses, items }] } adds or replaces,
//                                 ties them to the profile, and keeps a snapshot when the inventory changed. houses:
//                                 [{ key, name, containers, time, items }] (key "plot:...", time the scan's in-game
//                                 hours). On a team profile it also updates the team's safehouses: { characters,
//                                 team: { id, name, updated, older, full } }
//   DELETE /api/stockroom/:id    forgets one character (and its snapshots)
//   GET    /api/stockroom/:id/history?from=&to=   the imports kept, and what changed between two of them
//                                 (the last two by default): { snapshots, changes: { from, to, items: [[ft, before, after]] } }
//   GET    /api/stockroom/targets?set=            a profile's targets: [{ id, kind, key, target }]
//   PUT    /api/stockroom/targets { set, targets } replaces them (kind item | category | value, see migration 016)
import express from "express";
import { withUser } from "./db.js";
import { shareHouses, teamOfSet } from "./teams.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FULL_TYPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+$/;
export const STOCKROOM_LIMITS = { characters: 20, items: 20000, houses: 50, houseItems: 40000, snapshots: 100, targets: 500 };

class Invalid extends Error {}
const text = (v, max, what) => {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new Invalid(`${what} must be text of up to ${max} characters`);
  return v.trim();
};

// { "Base.Axe": 3, ... } from the request, cleaned.
function cleanItems(v, where) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Invalid("items must be an object of item counts");
  const entries = Object.entries(v);
  if (entries.length > STOCKROOM_LIMITS.items) throw new Invalid(`At most ${STOCKROOM_LIMITS.items} different items ${where}`);
  const items = {};
  for (const [ft, n] of entries) {
    if (ft.length > 200 || !FULL_TYPE.test(ft)) throw new Invalid(`"${ft.slice(0, 60)}" isn't an item type like Base.Axe`);
    if (!Number.isSafeInteger(n) || n < 1 || n > 1e9) throw new Invalid(`The count for ${ft} must be a whole number from 1`);
    items[ft] = n;
  }
  return items;
}

// One character from the request, cleaned; throws Invalid with a message for the user.
export function cleanCharacter(c) {
  if (!c || typeof c !== "object") throw new Invalid("Each character must be an object");
  // "host:port:server name|world|character": the server's display name can change between saves ("OneLife",
  // "One/Life"), so only host:port is kept, and the same character stays one character (migration 017).
  const identity = text(c.identity, 300, "identity").replace(/^([^:|]+:[0-9]+):[^|]*/, "$1");
  const label = text(c.label, 200, "label");
  const sequence = Number.isSafeInteger(c.sequence) && c.sequence >= 0 ? c.sequence : 0;
  const items = cleanItems(c.items, "per character");
  // Each safehouse: the mod's key for it ("plot:<owner>:<x>:<y>:<w>:<h>"), its title, the scan's in-game time and
  // its own item counts. Saves imported before teams have only { name, containers }.
  if (c.houses !== undefined && !Array.isArray(c.houses)) throw new Invalid("houses must be a list");
  let kinds = 0;
  const houses = (c.houses || []).slice(0, STOCKROOM_LIMITS.houses).map(h => {
    const out = {
      name: typeof h?.name === "string" && h.name.trim() ? h.name.trim().slice(0, 120) : "Safehouse",
      containers: Number.isSafeInteger(h?.containers) && h.containers >= 0 ? h.containers : 0,
    };
    if (h?.key !== undefined) {
      if (typeof h.key !== "string" || !/^plot:[^|]{1,200}$/.test(h.key)) throw new Invalid("A safehouse's key must look like plot:owner:x:y:w:h");
      out.key = h.key;
      out.time = typeof h.time === "number" && Number.isFinite(h.time) && h.time >= 0 ? h.time : 0;
      out.items = cleanItems(h.items ?? {}, "per safehouse");
      kinds += Object.keys(out.items).length;
    }
    return out;
  });
  if (kinds > STOCKROOM_LIMITS.houseItems) throw new Invalid(`At most ${STOCKROOM_LIMITS.houseItems} item counts over all safehouses`);
  return { identity, label, sequence, items, houses };
}

const characterJson = r => ({
  id: r.id, label: r.label, sequence: Number(r.sequence), houses: r.houses, items: r.items, importedAt: r.imported_at,
  setId: r.set_id ?? null, imports: r.imports == null ? undefined : Number(r.imports),
});

// A profile id from the request that this user can see (row-level security), or null; throws Invalid if not.
async function ownSet(db, id) {
  if (id === undefined || id === null || id === "") return null;
  if (typeof id !== "string" || !UUID.test(id)) throw new Invalid("set must be one of your profiles");
  const ok = await db.query("SELECT 1 FROM category_sets WHERE id = $1 AND user_id = app_user_id()", [id]);
  if (!ok.rowCount) throw new Invalid("set must be one of your profiles");
  return id;
}

// Targets from the request, cleaned.
function cleanTargets(list) {
  if (!Array.isArray(list) || list.length > STOCKROOM_LIMITS.targets) throw new Invalid(`targets must be a list of up to ${STOCKROOM_LIMITS.targets}`);
  const seen = new Set();
  return list.map(t => {
    if (!t || typeof t !== "object" || !["item", "category", "value"].includes(t.kind)) throw new Invalid("Each target needs a kind: item, category or value");
    let key = t.key ?? null;
    if (key !== null) key = text(key, 200, "A target's key");
    if (t.kind === "item" && !FULL_TYPE.test(key || "")) throw new Invalid("An item target needs the item's type, like Base.Axe");
    if (t.kind === "category" && !key) throw new Invalid("A category target needs the category");
    if (typeof t.target !== "number" || !Number.isFinite(t.target) || t.target <= 0 || t.target > 1e12) throw new Invalid("A target must be a number above 0");
    const id = `${t.kind}|${key ?? ""}`;
    if (seen.has(id)) throw new Invalid("Each item, category or value goal can have one target");
    seen.add(id);
    return { kind: t.kind, key, target: t.target };
  });
}

const sameItems = (a, b) => {
  const ka = Object.keys(a), kb = Object.keys(b || {});
  return ka.length === kb.length && ka.every(k => a[k] === b[k]);
};

export function createStockroomRouter({ pool, requireUser }) {
  const router = express.Router();
  router.use(requireUser);
  const bad = (res, message) => res.status(400).json({ error: "invalid", message });

  const run = handler => async (req, res, next) => {
    try { await handler(req, res); } catch (err) {
      if (err instanceof Invalid) return bad(res, err.message);
      next(err);
    }
  };

  router.get("/", run(async (req, res) => {
    const rows = await withUser(pool, req.user.id, async db => {
      const set = await ownSet(db, req.query.set);
      return (await db.query(
        `SELECT c.*, (SELECT count(*) FROM stockroom_snapshots s WHERE s.character_id = c.id AND s.user_id = c.user_id) AS imports
           FROM stockroom_characters c WHERE c.user_id = app_user_id() AND ($1::uuid IS NULL OR c.set_id = $1 OR c.set_id IS NULL)
          ORDER BY c.imported_at DESC`, [set])).rows;
    });
    res.json({ characters: rows.map(characterJson) });
  }));

  router.get("/targets", run(async (req, res) => {
    const rows = await withUser(pool, req.user.id, async db => {
      const set = await ownSet(db, req.query.set);
      if (!set) throw new Invalid("Give the profile: ?set=");
      return (await db.query("SELECT id, kind, key, target FROM stockroom_targets WHERE set_id = $1 AND user_id = app_user_id() ORDER BY kind, key", [set])).rows;
    });
    res.json({ targets: rows.map(r => ({ id: r.id, kind: r.kind, key: r.key, target: Number(r.target) })) });
  }));

  router.put("/targets", run(async (req, res) => {
    const targets = cleanTargets(req.body?.targets);
    const rows = await withUser(pool, req.user.id, async db => {
      const set = await ownSet(db, req.body?.set);
      if (!set) throw new Invalid("Send { set, targets }");
      await db.query("DELETE FROM stockroom_targets WHERE set_id = $1 AND user_id = app_user_id()", [set]);
      if (targets.length) {
        await db.query(
          `INSERT INTO stockroom_targets (user_id, set_id, kind, key, target)
           SELECT $1, $2, k, NULLIF(ky, ''), t FROM unnest($3::text[], $4::text[], $5::numeric[]) AS x(k, ky, t)`,
          [req.user.id, set, targets.map(t => t.kind), targets.map(t => t.key ?? ""), targets.map(t => t.target)]);
      }
      return (await db.query("SELECT id, kind, key, target FROM stockroom_targets WHERE set_id = $1 AND user_id = app_user_id() ORDER BY kind, key", [set])).rows;
    });
    res.json({ targets: rows.map(r => ({ id: r.id, kind: r.kind, key: r.key, target: Number(r.target) })) });
  }));

  router.get("/:id/history", run(async (req, res) => {
    if (!UUID.test(req.params.id)) return res.status(404).json({ error: "not_found", message: "No such character" });
    const pick = v => (v === undefined ? null : /^\d{1,18}$/.test(String(v)) ? String(v) : (() => { throw new Invalid("from and to are snapshot ids"); })());
    const from = pick(req.query.from), to = pick(req.query.to);
    const out = await withUser(pool, req.user.id, async db => {
      const ch = await db.query("SELECT id FROM stockroom_characters WHERE id = $1 AND user_id = app_user_id()", [req.params.id]);
      if (!ch.rowCount) return null;
      const snaps = (await db.query(
        `SELECT id, sequence, imported_at, items FROM stockroom_snapshots WHERE character_id = $1 AND user_id = app_user_id() ORDER BY imported_at DESC, id DESC`,
        [req.params.id])).rows;
      return snaps;
    });
    if (!out) return res.status(404).json({ error: "not_found", message: "No such character" });
    const byId = new Map(out.map(s => [String(s.id), s]));
    const b = to ? byId.get(to) : out[0], a = from ? byId.get(from) : out[out.indexOf(b) + 1];
    if ((to && !b) || (from && !a)) throw new Invalid("No such snapshot for this character");
    let changes = null;
    if (a && b) {
      const items = [];
      for (const ft of new Set([...Object.keys(a.items), ...Object.keys(b.items)])) {
        const x = a.items[ft] || 0, y = b.items[ft] || 0;
        if (x !== y) items.push([ft, x, y]);
      }
      items.sort((p, q) => Math.abs(q[2] - q[1]) - Math.abs(p[2] - p[1]) || p[0].localeCompare(q[0]));
      changes = { from: String(a.id), to: String(b.id), fromAt: a.imported_at, toAt: b.imported_at, items };
    }
    const total = items => Object.values(items).reduce((s, n) => s + n, 0);
    res.json({
      snapshots: out.map(s => ({ id: String(s.id), importedAt: s.imported_at, sequence: Number(s.sequence),
        kinds: Object.keys(s.items).length, total: total(s.items) })),
      changes,
    });
  }));

  router.put("/", run(async (req, res) => {
    const list = req.body?.characters;
    if (!Array.isArray(list) || !list.length) return bad(res, "Send { characters: [...] } with at least one character");
    const clean = list.map(cleanCharacter);
    const rows = await withUser(pool, req.user.id, async db => {
      const set = await ownSet(db, req.body?.set);
      const { rows: [{ n }] } = await db.query(
        "SELECT count(*)::int AS n FROM stockroom_characters WHERE user_id = app_user_id() AND NOT (identity = ANY($1))", [clean.map(c => c.identity)]);
      if (n + clean.length > STOCKROOM_LIMITS.characters) return null;
      const out = [];
      for (const c of clean) {
        const row = (await db.query(
          `INSERT INTO stockroom_characters (user_id, identity, label, sequence, houses, items, set_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (user_id, identity) DO UPDATE SET label = EXCLUDED.label, sequence = EXCLUDED.sequence,
             houses = EXCLUDED.houses, items = EXCLUDED.items, imported_at = now(),
             set_id = COALESCE(EXCLUDED.set_id, stockroom_characters.set_id)
           RETURNING *`,
          [req.user.id, c.identity, c.label, c.sequence, JSON.stringify(c.houses), JSON.stringify(c.items), set])).rows[0];
        // A snapshot when the inventory changed since the last one; the oldest go past the limit.
        const last = (await db.query(
          "SELECT items FROM stockroom_snapshots WHERE character_id = $1 AND user_id = app_user_id() ORDER BY imported_at DESC, id DESC LIMIT 1", [row.id])).rows[0];
        if (!last || !sameItems(c.items, last.items)) {
          await db.query("INSERT INTO stockroom_snapshots (user_id, character_id, sequence, items) VALUES ($1, $2, $3, $4)",
            [req.user.id, row.id, c.sequence, JSON.stringify(c.items)]);
          await db.query(
            `DELETE FROM stockroom_snapshots WHERE character_id = $1 AND user_id = app_user_id() AND id NOT IN (
               SELECT id FROM stockroom_snapshots WHERE character_id = $1 ORDER BY imported_at DESC, id DESC LIMIT $2)`,
            [row.id, STOCKROOM_LIMITS.snapshots]);
        }
        row.imports = (await db.query("SELECT count(*) FROM stockroom_snapshots WHERE character_id = $1 AND user_id = app_user_id()", [row.id])).rows[0].count;
        out.push(row);
      }
      // A profile in a team: its safehouses update the team's (server/teams.js).
      let team = null;
      for (const [i, row] of out.entries()) {
        const t = await teamOfSet(db, row.set_id);
        if (!t) continue;
        const r = await shareHouses(db, req.user.id, t.id, [clean[i]]);
        team = team ? { ...team, updated: team.updated + r.updated, older: team.older + r.older, full: team.full + r.full } : { ...t, ...r };
      }
      return { out, team };
    });
    if (!rows) return bad(res, `You can keep up to ${STOCKROOM_LIMITS.characters} characters. Remove one first.`);
    res.json({ characters: rows.out.map(characterJson), ...(rows.team ? { team: rows.team } : {}) });
  }));

  router.delete("/:id", async (req, res) => {
    if (!UUID.test(req.params.id)) return res.status(404).json({ error: "not_found", message: "No such character" });
    const n = await withUser(pool, req.user.id, async db =>
      (await db.query("DELETE FROM stockroom_characters WHERE id = $1 AND user_id = app_user_id()", [req.params.id])).rowCount);
    if (!n) return res.status(404).json({ error: "not_found", message: "No such character" });
    res.status(204).end();
  });

  return router;
}
