// Stockroom teams (migration 021): a user makes a team from one of their profiles and owns it; others join with an
// invite link, each with one of their own profiles. The team tracks safehouses: whenever a member imports a save on
// their team profile (PUT /api/stockroom, which calls shareHouses), each safehouse in it updates the team's copy,
// matched by the mod's key for it, unless the team already has a newer scan. So members who share a base all keep
// it current, and it's counted once. Members' own characters stay private.
// User data: every query goes through withUser() and row-level security decides what each user sees.
//
//   GET    /api/stockroom/teams                  your teams: [{ id, name, role, owner, server, setId, members, createdAt }]
//   POST   /api/stockroom/teams                  { set, name? } makes a team from one of your profiles; you own it
//   GET    /api/stockroom/teams/:id              { team, members: [{ id, name, role, joinedAt, you, houses }],
//                                                  houses: [{ id, title, owner, containers, items, scannedAt, updatedAt,
//                                                             updatedBy, mine }] }
//   PATCH  /api/stockroom/teams/:id              { name } (owner)
//   DELETE /api/stockroom/teams/:id              ends the team (owner); everyone keeps their own characters
//   GET    /api/stockroom/teams/:id/invites      the invite links still open (owner): [{ id, createdAt, expiresAt, joined }]
//   POST   /api/stockroom/teams/:id/invites      { days? } a new link (owner): { invite, link }. Only its hash is kept,
//                                                 so the link is shown this once.
//   DELETE /api/stockroom/teams/:id/invites/:inv  turns a link off (owner)
//   DELETE /api/stockroom/teams/:id/members/:m   the owner removes a member, or a member leaves (the safehouses stay)
//   DELETE /api/stockroom/teams/:id/houses/:h    forgets a safehouse (the owner, or whoever imported its scan); a
//                                                 later import that has it adds it back
//   POST   /api/stockroom/teams/invite           { token } what the link is for: { team, expiresAt, member }
//   POST   /api/stockroom/teams/join             { token, set } joins with one of your profiles
// Tokens travel in the body and in the link's #fragment, so they stay out of URLs the server or a proxy logs.
import { createHash, randomBytes } from "node:crypto";
import express from "express";
import { withUser } from "./db.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^[A-Za-z0-9_-]{32}$/;
export const TEAM_LIMITS = { members: 25, owned: 5, joined: 10, invites: 10, inviteDays: 7, maxInviteDays: 30, houses: 200 };

class Invalid extends Error {
  constructor(message, status = 400, error = "invalid") { super(message); this.status = status; this.error = error; }
}
const notFound = what => new Invalid(`No such ${what}`, 404, "not_found");
const hashToken = t => createHash("sha256").update(t).digest("hex");
const cleanName = v => {
  if (typeof v !== "string" || !v.trim() || v.trim().length > 80) throw new Invalid("name must be text of up to 80 characters");
  return v.trim();
};

// One of this user's profiles that isn't in a team yet, with its server: { id, name, serverId, services }.
async function freeProfile(db, id) {
  if (typeof id !== "string" || !UUID.test(id)) throw new Invalid("set must be one of your profiles");
  const { rows: [s] } = await db.query(
    `SELECT s.id, s.name, s.server_id, sv.services FROM category_sets s LEFT JOIN servers sv ON sv.id = s.server_id
      WHERE s.id = $1 AND s.user_id = app_user_id()`, [id]);
  if (!s) throw new Invalid("set must be one of your profiles");
  if (s.server_id && !(s.services || []).includes("stockroom")) throw new Invalid("That profile's server doesn't offer Stockroom");
  const inTeam = await db.query("SELECT 1 FROM stockroom_team_access WHERE set_id = $1", [id]);
  if (inTeam.rowCount) throw new Invalid("That profile is already in a team. Leave it first, or pick another profile.", 409, "conflict");
  return { id: s.id, name: s.name, serverId: s.server_id };
}

async function joinedCount(db) {
  return (await db.query("SELECT count(*)::int AS n FROM stockroom_team_access WHERE user_id = app_user_id()")).rows[0].n;
}

// The team's safehouses from a member's characters (as cleaned by cleanCharacter, or as stored): each updates the
// team's copy unless the team has a newer scan. Safehouses from saves imported before teams have no item counts of
// their own; a character with just one can still be used (its totals are that safehouse's), with an unknown time.
// Returns { updated, older, full }.
export async function shareHouses(db, userId, teamId, characters) {
  const out = { updated: 0, older: 0, full: 0 };
  let count = (await db.query("SELECT count(*)::int AS n FROM stockroom_team_houses WHERE team_id = $1", [teamId])).rows[0].n;
  for (const c of characters) {
    const [server, world] = String(c.identity).split("|");
    const houses = (c.houses || []).map(h => (h.key ? h
      : (c.houses.length === 1 && /^plot:[^|]{1,200}$/.test(h.name || "")) ? { key: h.name, name: "Safehouse", containers: h.containers, time: 0, items: c.items } : null))
      .filter(Boolean);
    for (const h of houses) {
      const key = `${server}|${world}|${h.key}`;
      const exists = (await db.query("SELECT 1 FROM stockroom_team_houses WHERE team_id = $1 AND house_key = $2", [teamId, key])).rowCount;
      if (!exists && count >= TEAM_LIMITS.houses) { out.full++; continue; }
      const { rowCount } = await db.query(
        `INSERT INTO stockroom_team_houses (team_id, house_key, title, containers, items, scanned_at, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (team_id, house_key) DO UPDATE SET title = EXCLUDED.title, containers = EXCLUDED.containers,
           items = EXCLUDED.items, scanned_at = EXCLUDED.scanned_at, updated_by = EXCLUDED.updated_by, updated_at = now()
         WHERE EXCLUDED.scanned_at >= stockroom_team_houses.scanned_at`,
        [teamId, key, (h.name || "Safehouse").slice(0, 120), h.containers || 0, JSON.stringify(h.items || {}), h.time || 0, userId]);
      if (rowCount) { out.updated++; if (!exists) count++; } else out.older++;
    }
  }
  return out;
}
// The team a profile of this user is in, or null.
export async function teamOfSet(db, setId) {
  if (!setId) return null;
  const { rows: [r] } = await db.query(
    `SELECT a.team_id, t.name FROM stockroom_team_access a JOIN stockroom_teams t ON t.id = a.team_id
      WHERE a.set_id = $1 AND a.user_id = app_user_id()`, [setId]);
  return r ? { id: r.team_id, name: r.name } : null;
}
// Adds the safehouses of this user's characters on a profile (when they make or join a team).
async function shareProfile(db, userId, teamId, setId) {
  const { rows } = await db.query("SELECT identity, houses, items FROM stockroom_characters WHERE set_id = $1 AND user_id = app_user_id()", [setId]);
  return shareHouses(db, userId, teamId, rows);
}

const userName = "COALESCE(NULLIF(u.display_name, ''), u.username)";
const teamJson = r => ({
  id: r.id, name: r.name, role: r.role ?? null, owner: { name: r.owner_name }, createdAt: r.created_at,
  server: r.server_id ? { id: r.server_id, name: r.server_name } : null, setId: r.set_id ?? null, members: Number(r.members),
});
// Teams as this user sees them (row-level security): one, or all of theirs.
const TEAM_SELECT = `
  SELECT t.id, t.name, t.server_id, t.created_at, sv.name AS server_name, ${userName} AS owner_name, m.role, m.set_id,
         (SELECT count(*) FROM stockroom_team_members x WHERE x.team_id = t.id) AS members
    FROM stockroom_teams t JOIN users u ON u.id = t.owner_id LEFT JOIN servers sv ON sv.id = t.server_id
    LEFT JOIN stockroom_team_members m ON m.team_id = t.id AND m.user_id = app_user_id()`;

export function createTeamsRouter({ pool, requireUser, config }) {
  const router = express.Router();
  router.use(requireUser);

  const run = handler => async (req, res, next) => {
    try { await handler(req, res); } catch (err) {
      if (err instanceof Invalid) return res.status(err.status).json({ error: err.error, message: err.message });
      next(err);
    }
  };
  const teamId = req => { if (!UUID.test(req.params.id)) throw notFound("team"); return req.params.id; };
  // The team, if this user is in it: { id, owner, role }; 404 otherwise (the same for "exists but not yours").
  async function myTeam(db, id, { owner = false } = {}) {
    const { rows: [t] } = await db.query(
      `SELECT t.id, t.owner_id = app_user_id() AS owner, m.role FROM stockroom_teams t
         JOIN stockroom_team_members m ON m.team_id = t.id AND m.user_id = app_user_id() WHERE t.id = $1`, [id]);
    if (!t) throw notFound("team");
    if (owner && !t.owner) throw new Invalid("Only the team's owner can do that", 403, "forbidden");
    return t;
  }
  // An invite by its token, for this transaction only: { invite_id, team_id, owner_id, server_id, expires_at }.
  async function invite(db, token) {
    if (typeof token !== "string" || !TOKEN.test(token)) throw new Invalid("That isn't an invite link", 404, "not_found");
    await db.query("SELECT set_config('app.invite_hash', $1, true)", [hashToken(token)]);
    const { rows: [i] } = await db.query(
      `SELECT i.id AS invite_id, i.team_id, i.owner_id, i.expires_at, t.server_id FROM stockroom_team_invites i
         JOIN stockroom_teams t ON t.id = i.team_id WHERE i.token_hash = $1 AND i.expires_at > now()`, [hashToken(token)]);
    if (!i) throw new Invalid("This invite link has expired or was turned off. Ask the team's owner for a new one.", 404, "not_found");
    return i;
  }
  // Adds this user to the team with the profile (access first: the roster row refers to it).
  async function addMember(db, userId, t, set, role, inviteId = null) {
    await db.query("INSERT INTO stockroom_team_access (team_id, user_id, owner_id, set_id) VALUES ($1, $2, $3, $4)",
      [t.team_id, userId, t.owner_id, set]);
    await db.query(
      "INSERT INTO stockroom_team_members (team_id, user_id, owner_id, set_id, role, invite_id) VALUES ($1, $2, $3, $4, $5, $6)",
      [t.team_id, userId, t.owner_id, set, role, inviteId]);
  }
  const readTeam = async (db, id) => (await db.query(`${TEAM_SELECT} WHERE t.id = $1`, [id])).rows[0];

  router.get("/", run(async (req, res) => {
    const rows = await withUser(pool, req.user.id, db => db.query(`${TEAM_SELECT} WHERE m.id IS NOT NULL ORDER BY t.created_at`));
    res.json({ teams: rows.rows.map(teamJson) });
  }));

  router.post("/", run(async (req, res) => {
    const name = req.body?.name === undefined || req.body?.name === "" ? null : cleanName(req.body.name);
    const team = await withUser(pool, req.user.id, async db => {
      const p = await freeProfile(db, req.body?.set);
      const owned = (await db.query("SELECT count(*)::int AS n FROM stockroom_teams WHERE owner_id = app_user_id()")).rows[0].n;
      if (owned >= TEAM_LIMITS.owned) throw new Invalid(`You can own up to ${TEAM_LIMITS.owned} teams`);
      if (await joinedCount(db) >= TEAM_LIMITS.joined) throw new Invalid(`You can be in up to ${TEAM_LIMITS.joined} teams`);
      const { rows: [t] } = await db.query(
        "INSERT INTO stockroom_teams (owner_id, name, server_id) VALUES ($1, $2, $3) RETURNING id",
        [req.user.id, name ?? p.name.slice(0, 80), p.serverId]);
      await addMember(db, req.user.id, { team_id: t.id, owner_id: req.user.id }, p.id, "owner");
      await shareProfile(db, req.user.id, t.id, p.id);
      return readTeam(db, t.id);
    });
    res.status(201).json({ team: teamJson(team) });
  }));

  router.post("/invite", run(async (req, res) => {
    const out = await withUser(pool, req.user.id, async db => {
      const i = await invite(db, req.body?.token);
      return { team: await readTeam(db, i.team_id), expiresAt: i.expires_at };
    });
    res.json({ team: { ...teamJson(out.team), role: undefined, setId: undefined }, expiresAt: out.expiresAt, member: !!out.team.role });
  }));

  router.post("/join", run(async (req, res) => {
    const team = await withUser(pool, req.user.id, async db => {
      const i = await invite(db, req.body?.token);
      const already = await db.query("SELECT 1 FROM stockroom_team_access WHERE team_id = $1 AND user_id = app_user_id()", [i.team_id]);
      if (already.rowCount) throw new Invalid("You're already in this team", 409, "conflict");
      const p = await freeProfile(db, req.body?.set);
      if (i.server_id && p.serverId !== i.server_id) throw new Invalid("Join with a profile on the team's server");
      if (await joinedCount(db) >= TEAM_LIMITS.joined) throw new Invalid(`You can be in up to ${TEAM_LIMITS.joined} teams`);
      // Someone holding the invite can see the roster (migration 021), so it can be counted here.
      const { rows: [{ n }] } = await db.query("SELECT count(*)::int AS n FROM stockroom_team_members WHERE team_id = $1", [i.team_id]);
      if (n >= TEAM_LIMITS.members) throw new Invalid(`A team can have up to ${TEAM_LIMITS.members} members`);
      await addMember(db, req.user.id, i, p.id, "member", i.invite_id);
      await shareProfile(db, req.user.id, i.team_id, p.id);
      return readTeam(db, i.team_id);
    });
    res.status(201).json({ team: teamJson(team) });
  }));

  router.get("/:id", run(async (req, res) => {
    const id = teamId(req);
    const out = await withUser(pool, req.user.id, async db => {
      await myTeam(db, id);
      const team = await readTeam(db, id);
      const members = (await db.query(
        `SELECT m.id, m.role, m.joined_at, m.user_id = app_user_id() AS you, ${userName} AS name,
                (SELECT count(*) FROM stockroom_team_houses h WHERE h.team_id = m.team_id AND h.updated_by = m.user_id)::int AS houses
           FROM stockroom_team_members m JOIN users u ON u.id = m.user_id
          WHERE m.team_id = $1 ORDER BY m.role = 'owner' DESC, m.joined_at`, [id])).rows;
      const houses = (await db.query(
        `SELECT h.id, h.house_key, h.title, h.containers, h.items, h.scanned_at, h.updated_at,
                h.updated_by = app_user_id() AS mine, ${userName} AS updated_by_name
           FROM stockroom_team_houses h LEFT JOIN users u ON u.id = h.updated_by
          WHERE h.team_id = $1 ORDER BY h.title, h.house_key`, [id])).rows;
      return { team, members, houses };
    });
    res.json({
      team: teamJson(out.team),
      members: out.members.map(m => ({ id: m.id, name: m.name, role: m.role, joinedAt: m.joined_at, you: m.you, houses: m.houses })),
      houses: out.houses.map(h => ({
        id: h.id, title: h.title, containers: h.containers, items: h.items, scannedAt: h.scanned_at || null,
        // "plot:<owner>:<x>:<y>:<w>:<h>": whose safehouse it is in the game, and where
        owner: (h.house_key.split("|")[2] || "").split(":")[1] || null,
        at: (h.house_key.split("|")[2] || "").split(":").slice(2, 4).join(", ") || null,
        updatedAt: h.updated_at, updatedBy: h.updated_by_name ?? null, mine: h.mine === true,
      })),
    });
  }));

  router.delete("/:id/houses/:h", run(async (req, res) => {
    const id = teamId(req);
    if (!UUID.test(req.params.h)) throw notFound("safehouse");
    await withUser(pool, req.user.id, async db => {
      const t = await myTeam(db, id);
      const { rows: [h] } = await db.query("SELECT updated_by = app_user_id() AS mine FROM stockroom_team_houses WHERE id = $1 AND team_id = $2", [req.params.h, id]);
      if (!h) throw notFound("safehouse");
      if (!h.mine && !t.owner) throw new Invalid("Only the team's owner, or whoever imported this scan, can remove it", 403, "forbidden");
      await db.query("DELETE FROM stockroom_team_houses WHERE id = $1", [req.params.h]);
    });
    res.status(204).end();
  }));

  router.patch("/:id", run(async (req, res) => {
    const id = teamId(req), name = cleanName(req.body?.name);
    const team = await withUser(pool, req.user.id, async db => {
      await myTeam(db, id, { owner: true });
      await db.query("UPDATE stockroom_teams SET name = $2 WHERE id = $1", [id, name]);
      return readTeam(db, id);
    });
    res.json({ team: teamJson(team) });
  }));

  router.delete("/:id", run(async (req, res) => {
    const id = teamId(req);
    await withUser(pool, req.user.id, async db => {
      await myTeam(db, id, { owner: true });
      await db.query("DELETE FROM stockroom_teams WHERE id = $1", [id]);
    });
    res.status(204).end();
  }));

  router.get("/:id/invites", run(async (req, res) => {
    const id = teamId(req);
    const rows = await withUser(pool, req.user.id, async db => {
      await myTeam(db, id, { owner: true });
      return (await db.query(
        `SELECT i.id, i.created_at, i.expires_at, (SELECT count(*) FROM stockroom_team_members m WHERE m.invite_id = i.id)::int AS joined
           FROM stockroom_team_invites i WHERE i.team_id = $1 AND i.expires_at > now() ORDER BY i.created_at DESC`, [id])).rows;
    });
    res.json({ invites: rows.map(r => ({ id: r.id, createdAt: r.created_at, expiresAt: r.expires_at, joined: r.joined })) });
  }));

  router.post("/:id/invites", run(async (req, res) => {
    const id = teamId(req), days = req.body?.days ?? TEAM_LIMITS.inviteDays;
    if (!Number.isInteger(days) || days < 1 || days > TEAM_LIMITS.maxInviteDays) throw new Invalid(`days must be a whole number from 1 to ${TEAM_LIMITS.maxInviteDays}`);
    const token = randomBytes(24).toString("base64url");
    const row = await withUser(pool, req.user.id, async db => {
      await myTeam(db, id, { owner: true });
      await db.query("DELETE FROM stockroom_team_invites WHERE team_id = $1 AND expires_at <= now()", [id]);
      const open = (await db.query("SELECT count(*)::int AS n FROM stockroom_team_invites WHERE team_id = $1", [id])).rows[0].n;
      if (open >= TEAM_LIMITS.invites) throw new Invalid(`A team can have up to ${TEAM_LIMITS.invites} open invite links. Turn one off first.`);
      return (await db.query(
        `INSERT INTO stockroom_team_invites (team_id, owner_id, token_hash, expires_at)
         VALUES ($1, $2, $3, now() + make_interval(days => $4)) RETURNING id, created_at, expires_at`,
        [id, req.user.id, hashToken(token), days])).rows[0];
    });
    res.status(201).json({ invite: { id: row.id, createdAt: row.created_at, expiresAt: row.expires_at, joined: 0 },
      link: `${config.publicUrl}/stockroom#join=${token}` });
  }));

  router.delete("/:id/invites/:inv", run(async (req, res) => {
    const id = teamId(req);
    if (!UUID.test(req.params.inv)) throw notFound("invite");
    const n = await withUser(pool, req.user.id, async db => {
      await myTeam(db, id, { owner: true });
      return (await db.query("DELETE FROM stockroom_team_invites WHERE id = $1 AND team_id = $2", [req.params.inv, id])).rowCount;
    });
    if (!n) throw notFound("invite");
    res.status(204).end();
  }));

  router.delete("/:id/members/:m", run(async (req, res) => {
    const id = teamId(req);
    if (!UUID.test(req.params.m)) throw notFound("member");
    await withUser(pool, req.user.id, async db => {
      const t = await myTeam(db, id);
      const { rows: [m] } = await db.query(
        "SELECT user_id, user_id = app_user_id() AS you, role FROM stockroom_team_members WHERE id = $1 AND team_id = $2", [req.params.m, id]);
      if (!m) throw notFound("member");
      if (m.role === "owner") throw new Invalid("The owner can't leave their team. End the team instead.");
      if (!m.you && !t.owner) throw new Invalid("Only the team's owner can remove members", 403, "forbidden");
      // The roster row goes with the access row (ON DELETE CASCADE).
      await db.query("DELETE FROM stockroom_team_access WHERE team_id = $1 AND user_id = $2", [id, m.user_id]);
    });
    res.status(204).end();
  }));

  return router;
}
