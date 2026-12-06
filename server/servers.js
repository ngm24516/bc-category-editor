// Game servers: presets an admin sets up (mods, marketplace, services) that a profile is created on.
// Shared and read-only for users, like the catalog; no user data here.
//
//   GET    /api/servers                 enabled servers (everyone)
//   GET    /api/servers/:id             one, with its mods in load order (everyone)
//   GET    /api/admin/servers           every server (admins)
//   POST   /api/admin/servers           { name, description?, marketplaceId?, services?, mods?, enabled? } (admins)
//   PATCH  /api/admin/servers/:id       any of those (admins)
//   DELETE /api/admin/servers/:id       profiles on it keep working without a server (admins)
import express from "express";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SERVICES = ["stockroom", "marketplace"];
const MAX_MODS = 500;

const SERVERS_SQL = `
  SELECT s.id, s.name, s.description, s.services, s.enabled, s.updated_at, s.marketplace_id, m.name AS marketplace_name,
         (SELECT count(*) FROM server_mods sm WHERE sm.server_id = s.id)::int AS mod_count
    FROM servers s LEFT JOIN marketplaces m ON m.id = s.marketplace_id`;

const serverJson = r => ({
  id: r.id, name: r.name, description: r.description, services: r.services, enabled: r.enabled,
  marketplace: r.marketplace_id ? { id: r.marketplace_id, name: r.marketplace_name } : null,
  modCount: r.mod_count, updatedAt: r.updated_at,
});

class BadRequest extends Error {}

function clean(body, { partial }) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new BadRequest("Expected a JSON body");
  const out = {};
  if (body.name !== undefined || !partial) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 80) throw new BadRequest("name must be 1-80 characters");
    out.name = body.name.trim();
  }
  if (body.description !== undefined) {
    if (typeof body.description !== "string" || body.description.length > 500) throw new BadRequest("description must be up to 500 characters");
    out.description = body.description.trim();
  }
  if (body.marketplaceId !== undefined) {
    if (body.marketplaceId !== null && (typeof body.marketplaceId !== "string" || !UUID.test(body.marketplaceId))) {
      throw new BadRequest("marketplaceId must be a marketplace id or null");
    }
    out.marketplaceId = body.marketplaceId;
  }
  if (body.services !== undefined) {
    if (!Array.isArray(body.services) || !body.services.every(s => SERVICES.includes(s))) {
      throw new BadRequest(`services must be a list of: ${SERVICES.join(", ")}`);
    }
    out.services = [...new Set(body.services)];
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") throw new BadRequest("enabled must be true or false");
    out.enabled = body.enabled;
  }
  if (body.mods !== undefined) {
    if (!Array.isArray(body.mods) || body.mods.length > MAX_MODS || !body.mods.every(m => typeof m === "string" && UUID.test(m)) ||
        new Set(body.mods).size !== body.mods.length) {
      throw new BadRequest(`mods must be a list of up to ${MAX_MODS} different mod ids`);
    }
    out.mods = body.mods;
  }
  return out;
}

async function writeMods(db, serverId, mods) {
  if (mods.length) {
    const known = await db.query("SELECT id FROM mods WHERE id = ANY($1::uuid[]) AND kind = 'workshop'", [mods]);
    if (known.rowCount !== mods.length) throw new BadRequest("mods contains an id that isn't in the catalog");
  }
  await db.query("DELETE FROM server_mods WHERE server_id = $1", [serverId]);
  if (mods.length) {
    await db.query(`INSERT INTO server_mods (server_id, mod_id, position)
                    SELECT $1, m, p::int FROM unnest($2::uuid[]) WITH ORDINALITY AS t(m, p)`, [serverId, mods]);
  }
}

export async function serverMods(db, serverId) {
  return (await db.query("SELECT mod_id FROM server_mods WHERE server_id = $1 ORDER BY position", [serverId])).rows.map(r => r.mod_id);
}

export function createServersRouter({ pool, requireUser }) {
  const router = express.Router();
  const admin = (req, res, next) => (req.user?.role === "admin" ? next() : res.status(403).json({ error: "forbidden", message: "Admins only" }));
  const run = handler => async (req, res, next) => {
    try { await handler(req, res); } catch (err) {
      if (err instanceof BadRequest) return res.status(400).json({ error: "invalid", message: err.message });
      if (err.code === "23505") return res.status(409).json({ error: "name_taken", message: "There's already a server with that name" });
      if (err.code === "23503") return res.status(400).json({ error: "invalid", message: "No such marketplace" });
      next(err);
    }
  };
  const notFound = res => res.status(404).json({ error: "not_found", message: "No such server" });

  router.get("/servers", run(async (_req, res) => {
    const { rows } = await pool.query(`${SERVERS_SQL} WHERE s.enabled ORDER BY s.name`);
    res.json({ servers: rows.map(serverJson) });
  }));

  router.get("/servers/:id", run(async (req, res) => {
    if (!UUID.test(req.params.id)) return notFound(res);
    const { rows } = await pool.query(`${SERVERS_SQL} WHERE s.id = $1 AND (s.enabled OR $2)`, [req.params.id, req.user?.role === "admin"]);
    if (!rows[0]) return notFound(res);
    res.json({ ...serverJson(rows[0]), mods: await serverMods(pool, req.params.id) });
  }));

  router.get("/admin/servers", requireUser, admin, run(async (_req, res) => {
    const { rows } = await pool.query(`${SERVERS_SQL} ORDER BY s.name`);
    res.json({ servers: rows.map(serverJson) });
  }));

  router.post("/admin/servers", requireUser, admin, run(async (req, res) => {
    const b = clean(req.body, { partial: false });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO servers (name, description, marketplace_id, services, enabled, created_by)
         VALUES ($1, COALESCE($2, ''), $3, COALESCE($4::text[], '{}'), COALESCE($5, true), $6) RETURNING id`,
        [b.name, b.description ?? null, b.marketplaceId ?? null, b.services ?? null, b.enabled ?? null, req.user.id]);
      await writeMods(client, rows[0].id, b.mods || []);
      await client.query("COMMIT");
      const s = (await pool.query(`${SERVERS_SQL} WHERE s.id = $1`, [rows[0].id])).rows[0];
      res.status(201).json({ ...serverJson(s), mods: await serverMods(pool, s.id) });
    } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
  }));

  router.patch("/admin/servers/:id", requireUser, admin, run(async (req, res) => {
    if (!UUID.test(req.params.id)) return notFound(res);
    const b = clean(req.body, { partial: true });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const upd = await client.query(
        `UPDATE servers SET name = COALESCE($2, name), description = COALESCE($3, description),
                marketplace_id = CASE WHEN $4 THEN $5::uuid ELSE marketplace_id END,
                services = COALESCE($6::text[], services), enabled = COALESCE($7, enabled), updated_at = now()
          WHERE id = $1`,
        [req.params.id, b.name ?? null, b.description ?? null, "marketplaceId" in b, b.marketplaceId ?? null, b.services ?? null, b.enabled ?? null]);
      if (!upd.rowCount) { await client.query("ROLLBACK"); return notFound(res); }
      if (b.mods) await writeMods(client, req.params.id, b.mods);
      await client.query("COMMIT");
    } catch (err) { await client.query("ROLLBACK"); throw err; } finally { client.release(); }
    const s = (await pool.query(`${SERVERS_SQL} WHERE s.id = $1`, [req.params.id])).rows[0];
    res.json({ ...serverJson(s), mods: await serverMods(pool, s.id) });
  }));

  router.delete("/admin/servers/:id", requireUser, admin, run(async (req, res) => {
    if (!UUID.test(req.params.id)) return notFound(res);
    const del = await pool.query("DELETE FROM servers WHERE id = $1", [req.params.id]);
    if (!del.rowCount) return notFound(res);
    res.status(204).end();
  }));

  return router;
}
