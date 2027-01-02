// Authorization: every route here runs inside withUser(), so Postgres row-level security limits
// all reads and writes to the signed-in user's rows. The user id comes from the session only.
//
//   GET    /api/sets          list my setups
//   POST   /api/sets          create one       { name, overrides, definitions, blacklist, mods, serverId?, playerName? }
//   GET    /api/sets/:id      read one
//   PUT    /api/sets/:id      replace contents { name?, overrides, definitions, blacklist, mods?, serverId?, playerName?, version }
//   PATCH  /api/sets/:id/settings   the profile's settings, any of { name, serverId, playerName, marketplaceId,
//                             sellerNames, economy }; doesn't touch the contents or their version
//
// A setup is a profile: one PZ account (playerName) on a game server (serverId, see servers.js), or on none.
// Creating one on a server without a mod list copies the server's mods; after that the list is the profile's own.
//
// mods: catalog mod ids in load order (the base game is always included and isn't listed).
//   DELETE /api/sets/:id      delete one
//
// PUT uses optimistic concurrency: the client sends the version it loaded, and gets 409 if another
// tab or device saved in between, instead of silently overwriting it.
import express from "express";
import { withUser } from "./db.js";
import { serverMods } from "./servers.js";
import { cleanEconomySettings, cleanNames } from "./market.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIMITS = { overrides: 60_000, definitions: 5_000, key: 200, name: 80, blacklist: 500, mods: 500 };
// Nothing that would break an .ini line or section header.
const SAFE = /^[^\r\n\0[\]=]+$/;
const SAFE_VALUE = /^[^\r\n\0]+$/;

export class BadRequest extends Error {}

function cleanMap(obj, label, max, valueRe) {
  if (obj === undefined) return [];
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new BadRequest(`${label} must be an object`);
  const entries = Object.entries(obj);
  if (entries.length > max) throw new BadRequest(`${label} has more than ${max} entries`);
  for (const [k, v] of entries) {
    if (typeof v !== "string" || !k || k.length > LIMITS.key || v.length < 1 || v.length > LIMITS.key ||
        !SAFE.test(k.trim()) || k !== k.trim() || !valueRe.test(v)) {
      throw new BadRequest(`${label} has an invalid entry: ${JSON.stringify(k).slice(0, 80)}`);
    }
  }
  return entries;
}

function cleanBody(body, { partial }) {
  if (!body || typeof body !== "object") throw new BadRequest("Expected a JSON body");
  const out = {};
  if (body.name !== undefined || !partial) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > LIMITS.name) {
      throw new BadRequest(`name must be 1-${LIMITS.name} characters`);
    }
    out.name = body.name.trim();
  }
  if (body.blacklist !== undefined) {
    if (typeof body.blacklist !== "string" || body.blacklist.length > LIMITS.blacklist || /[\r\n\0]/.test(body.blacklist)) {
      throw new BadRequest("blacklist must be a short comma-separated string");
    }
    out.blacklist = body.blacklist;
  }
  if (body.mods !== undefined) {
    if (!Array.isArray(body.mods) || body.mods.length > LIMITS.mods || !body.mods.every(m => typeof m === "string" && UUID.test(m)) ||
        new Set(body.mods).size !== body.mods.length) {
      throw new BadRequest(`mods must be a list of up to ${LIMITS.mods} different mod ids`);
    }
    out.mods = body.mods;
  }
  if (body.serverId !== undefined) {
    if (body.serverId !== null && (typeof body.serverId !== "string" || !UUID.test(body.serverId))) {
      throw new BadRequest("serverId must be a server id or null");
    }
    out.serverId = body.serverId;
  }
  if (body.playerName !== undefined) {
    if (body.playerName !== null && (typeof body.playerName !== "string" || body.playerName.trim().length > 60 || /[\r\n\0]/.test(body.playerName))) {
      throw new BadRequest("playerName must be up to 60 characters");
    }
    out.playerName = body.playerName === null || !body.playerName.trim() ? null : body.playerName.trim();
  }
  out.overrides = cleanMap(body.overrides, "overrides", LIMITS.overrides, SAFE);
  out.definitions = cleanMap(body.definitions, "definitions", LIMITS.definitions, SAFE_VALUE);
  return out;
}

async function writeMods(db, setId, userId, mods) {
  await db.query("DELETE FROM set_mods WHERE set_id = $1 AND user_id = app_user_id()", [setId]);
  if (!mods.length) return;
  const known = await db.query("SELECT id FROM mods WHERE id = ANY($1::uuid[]) AND kind = 'workshop'", [mods]);
  if (known.rowCount !== mods.length) throw new BadRequest("mods contains an id that isn't in the catalog");
  await db.query(
    `INSERT INTO set_mods (set_id, user_id, mod_id, position)
     SELECT $1, $2, m, p::int FROM unnest($3::uuid[]) WITH ORDINALITY AS t(m, p)`, [setId, userId, mods]);
}

async function writeContents(db, setId, userId, overrides, definitions) {
  await db.query("DELETE FROM overrides WHERE set_id = $1 AND user_id = app_user_id()", [setId]);
  await db.query("DELETE FROM custom_categories WHERE set_id = $1 AND user_id = app_user_id()", [setId]);
  if (overrides.length) {
    await db.query(
      `INSERT INTO overrides (set_id, user_id, item, category)
       SELECT $1, $2, i, c FROM unnest($3::text[], $4::text[]) AS t(i, c)`,
      [setId, userId, overrides.map(e => e[0]), overrides.map(e => e[1])]);
  }
  if (definitions.length) {
    await db.query(
      `INSERT INTO custom_categories (set_id, user_id, category_id, display_name)
       SELECT $1, $2, i, n FROM unnest($3::text[], $4::text[]) AS t(i, n)`,
      [setId, userId, definitions.map(e => e[0]), definitions.map(e => e[1])]);
  }
}

// The server a profile is on, as the editor needs it (null when none, or it was removed).
async function serverOf(db, serverId) {
  if (!serverId) return null;
  const { rows } = await db.query(
    `SELECT s.id, s.name, s.services, s.enabled, s.marketplace_id, m.name AS marketplace_name
       FROM servers s LEFT JOIN marketplaces m ON m.id = s.marketplace_id WHERE s.id = $1`, [serverId]);
  const s = rows[0];
  return s ? { id: s.id, name: s.name, services: s.services, enabled: s.enabled,
    marketplace: s.marketplace_id ? { id: s.marketplace_id, name: s.marketplace_name } : null } : null;
}

async function checkServer(db, serverId) {
  if (!serverId) return;
  const ok = await db.query("SELECT 1 FROM servers WHERE id = $1 AND enabled", [serverId]);
  if (!ok.rowCount) throw new BadRequest("No such server");
}

async function readSet(db, id) {
  const { rows } = await db.query(
    `SELECT id, name, blacklist, version, created_at, updated_at, server_id, player_name, marketplace_id, seller_names, economy
       FROM category_sets WHERE id = $1 AND user_id = app_user_id()`, [id]);
  if (!rows[0]) return null;
  const o = await db.query("SELECT item, category FROM overrides WHERE set_id = $1 AND user_id = app_user_id()", [id]);
  const d = await db.query("SELECT category_id, display_name FROM custom_categories WHERE set_id = $1 AND user_id = app_user_id()", [id]);
  const m = await db.query("SELECT mod_id FROM set_mods WHERE set_id = $1 AND user_id = app_user_id() ORDER BY position", [id]);
  const s = rows[0];
  return {
    id: s.id, name: s.name, blacklist: s.blacklist, version: s.version,
    createdAt: s.created_at, updatedAt: s.updated_at,
    overrides: Object.fromEntries(o.rows.map(r => [r.item, r.category])),
    definitions: Object.fromEntries(d.rows.map(r => [r.category_id, r.display_name])),
    mods: m.rows.map(r => r.mod_id),
    playerName: s.player_name, server: await serverOf(db, s.server_id),
    // Profile settings: the marketplace chosen (null = the server's), other seller names, own economy settings.
    marketplaceId: s.marketplace_id, sellerNames: s.seller_names, economy: s.economy,
  };
}

// Copies one of fromUser's profiles into toUser's account (admins: POST /api/admin/users/:id/profiles). It reads as
// the one user and writes as the other, so row-level security holds on both sides. The categories, custom
// categories, mods, blacklist, server, marketplace and economy settings are copied; the player name and other
// seller names are the giver's own and are not. Returns the new profile, or null when the source isn't fromUser's.
// Throws BadRequest, or a 23505 error when toUser already has a profile with that name.
export async function copyProfile(pool, fromUser, setId, toUser, name) {
  const src = await withUser(pool, fromUser, db => readSet(db, setId));
  if (!src) return null;
  return withUser(pool, toUser, async db => {
    const serverId = src.server && src.server.enabled ? src.server.id : null;
    const { rows: [row] } = await db.query(
      `INSERT INTO category_sets (user_id, name, blacklist, server_id, marketplace_id, economy)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [toUser, name || src.name, src.blacklist, serverId, src.marketplaceId, src.economy == null ? null : JSON.stringify(src.economy)]);
    await writeContents(db, row.id, toUser, Object.entries(src.overrides), Object.entries(src.definitions));
    await writeMods(db, row.id, toUser, src.mods);
    return readSet(db, row.id);
  });
}

export function createSetsRouter({ pool, requireUser }) {
  const router = express.Router();
  router.use(requireUser);

  const run = handler => async (req, res, next) => {
    try { await handler(req, res); } catch (err) {
      if (err instanceof BadRequest) return res.status(400).json({ error: "invalid", message: err.message });
      if (err.code === "23505") return res.status(409).json({ error: "name_taken", message: "You already have a profile with that name" });
      next(err);
    }
  };
  const idParam = (req, res) => {
    if (!UUID.test(req.params.id)) { res.status(404).json({ error: "not_found" }); return null; }
    return req.params.id;
  };

  router.get("/", run(async (req, res) => {
    const sets = await withUser(pool, req.user.id, db => db.query(
      `SELECT s.id, s.name, s.version, s.updated_at, s.player_name, s.server_id, sv.name AS server_name,
              (SELECT count(*) FROM overrides o WHERE o.set_id = s.id)::int AS override_count,
              (SELECT count(*) FROM custom_categories c WHERE c.set_id = s.id)::int AS definition_count,
              (SELECT count(*) FROM set_mods sm WHERE sm.set_id = s.id)::int AS mod_count
         FROM category_sets s LEFT JOIN servers sv ON sv.id = s.server_id WHERE s.user_id = app_user_id() ORDER BY s.updated_at DESC`));
    res.json(sets.rows.map(r => ({ id: r.id, name: r.name, version: r.version, updatedAt: r.updated_at,
      playerName: r.player_name, server: r.server_id ? { id: r.server_id, name: r.server_name } : null,
      overrideCount: r.override_count, definitionCount: r.definition_count, modCount: r.mod_count })));
  }));

  router.post("/", run(async (req, res) => {
    const b = cleanBody(req.body, { partial: false });
    const set = await withUser(pool, req.user.id, async db => {
      await checkServer(db, b.serverId);
      const { rows } = await db.query(
        "INSERT INTO category_sets (user_id, name, blacklist, server_id, player_name) VALUES ($1, $2, COALESCE($3, 'Lore'), $4, $5) RETURNING id",
        [req.user.id, b.name, b.blacklist ?? null, b.serverId ?? null, b.playerName ?? null]);
      await writeContents(db, rows[0].id, req.user.id, b.overrides, b.definitions);
      // On a server and no list given: the server's mods, copied once.
      await writeMods(db, rows[0].id, req.user.id, b.mods ?? (b.serverId ? await serverMods(db, b.serverId) : []));
      return readSet(db, rows[0].id);
    });
    res.status(201).json(set);
  }));

  router.get("/:id", run(async (req, res) => {
    const id = idParam(req, res); if (!id) return;
    const set = await withUser(pool, req.user.id, db => readSet(db, id));
    if (!set) return res.status(404).json({ error: "not_found" });
    res.json(set);
  }));

  router.put("/:id", run(async (req, res) => {
    const id = idParam(req, res); if (!id) return;
    if (!Number.isInteger(req.body?.version)) return res.status(400).json({ error: "invalid", message: "version is required" });
    // PUT replaces the whole setup, so a missing list must not be read as "delete everything".
    if (req.body.overrides === undefined || req.body.definitions === undefined) {
      return res.status(400).json({ error: "invalid", message: "overrides and definitions are required" });
    }
    const b = cleanBody(req.body, { partial: true });
    const result = await withUser(pool, req.user.id, async db => {
      if (b.serverId) await checkServer(db, b.serverId);
      const upd = await db.query(
        `UPDATE category_sets
            SET name = COALESCE($3, name), blacklist = COALESCE($4, blacklist),
                server_id = CASE WHEN $5 THEN $6::uuid ELSE server_id END,
                player_name = CASE WHEN $7 THEN $8 ELSE player_name END,
                version = version + 1, updated_at = now()
          WHERE id = $1 AND version = $2 AND user_id = app_user_id()
          RETURNING id`, [id, req.body.version, b.name ?? null, b.blacklist ?? null,
        "serverId" in b, b.serverId ?? null, "playerName" in b, b.playerName ?? null]);
      if (!upd.rowCount) {
        const exists = await db.query("SELECT version FROM category_sets WHERE id = $1 AND user_id = app_user_id()", [id]);
        return exists.rowCount ? { conflict: exists.rows[0].version } : null;
      }
      await writeContents(db, id, req.user.id, b.overrides, b.definitions);
      if (b.mods) await writeMods(db, id, req.user.id, b.mods);
      return readSet(db, id);
    });
    if (!result) return res.status(404).json({ error: "not_found" });
    if (result.conflict !== undefined) {
      return res.status(409).json({ error: "version_conflict", message: "This setup was saved somewhere else since you loaded it", currentVersion: result.conflict });
    }
    res.json(result);
  }));

  // The profile's settings, without the category contents (so no version check: they can't clash with edits).
  router.patch("/:id/settings", run(async (req, res) => {
    const id = idParam(req, res); if (!id) return;
    const b = req.body;
    if (!b || typeof b !== "object" || Array.isArray(b)) throw new BadRequest("Expected a JSON body");
    const set = [], vals = [id];
    const add = (sql, v) => { vals.push(v); set.push(`${sql} = $${vals.length}`); };
    if (b.name !== undefined) {
      if (typeof b.name !== "string" || !b.name.trim() || b.name.trim().length > 80) throw new BadRequest("name must be 1-80 characters");
      add("name", b.name.trim());
    }
    if (b.serverId !== undefined) {
      if (b.serverId !== null && (typeof b.serverId !== "string" || !UUID.test(b.serverId))) throw new BadRequest("serverId must be a server id or null");
      add("server_id", b.serverId);
    }
    if (b.playerName !== undefined) {
      if (b.playerName !== null && (typeof b.playerName !== "string" || b.playerName.trim().length > 60 || /[\r\n\0]/.test(b.playerName))) {
        throw new BadRequest("playerName must be up to 60 characters");
      }
      add("player_name", b.playerName === null || !b.playerName.trim() ? null : b.playerName.trim());
    }
    if (b.marketplaceId !== undefined) {
      if (b.marketplaceId !== null && (typeof b.marketplaceId !== "string" || !UUID.test(b.marketplaceId))) {
        throw new BadRequest("marketplaceId must be a marketplace id or null");
      }
      add("marketplace_id", b.marketplaceId);
    }
    if (b.sellerNames !== undefined) {
      const names = cleanNames(b.sellerNames);
      if (!names) throw new BadRequest("sellerNames must be a list of up to 10 names (each up to 60 characters)");
      add("seller_names", names);
    }
    if (b.economy !== undefined) {
      const e = cleanEconomySettings(b.economy);
      if (e === undefined) throw new BadRequest("economy must be { SettingName: number, ... } with Server Economy setting names, or null");
      add("economy", e === null ? null : JSON.stringify(e));
    }
    if (!set.length) throw new BadRequest("Send any of name, serverId, playerName, marketplaceId, sellerNames, economy");
    const result = await withUser(pool, req.user.id, async db => {
      if (b.serverId) await checkServer(db, b.serverId);
      if (b.marketplaceId) {
        const ok = await db.query("SELECT 1 FROM marketplaces WHERE id = $1 AND enabled", [b.marketplaceId]);
        if (!ok.rowCount) throw new BadRequest("No such marketplace");
      }
      const upd = await db.query(`UPDATE category_sets SET ${set.join(", ")} WHERE id = $1 AND user_id = app_user_id()`, vals);
      return upd.rowCount ? readSet(db, id) : null;
    });
    if (!result) return res.status(404).json({ error: "not_found" });
    res.json(result);
  }));

  router.delete("/:id", run(async (req, res) => {
    const id = idParam(req, res); if (!id) return;
    const del = await withUser(pool, req.user.id, db => db.query("DELETE FROM category_sets WHERE id = $1 AND user_id = app_user_id() RETURNING name", [id]));
    if (!del.rowCount) return res.status(404).json({ error: "not_found" });
    // A trail in the app's logs: which account deleted which profile (ids only, plus the profile's name).
    console.info(JSON.stringify({ event: "profile_deleted", userId: req.user.id, discordId: req.user.discord_id, setId: id, name: del.rows[0].name }));
    res.status(204).end();
  }));

  return router;
}
