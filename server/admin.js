// Admin dashboard API. Admins only (role set from ADMIN_DISCORD_IDS at sign-in); everyone else gets 403.
//
//   GET  /api/admin/overview          counts, the queue, schedule, recent imports, importer runs
//                                     (?summary=1: counts, schedule and the last 14 days only, no lists)
//   GET  /api/admin/jobs              imports, a page at a time: ?view=queue|failed|history, status, q, page, limit
//   GET  /api/admin/runs              importer runs, a page at a time: ?kind, page, limit
//   GET  /api/admin/users             accounts, a page at a time: ?q, role, page, limit (no profile data: that's RLS)
//   POST /api/admin/users/:id/profiles { set, name? } gives that user a copy of one of the admin's own profiles
//   GET  /api/admin/jobs/:id/log      the worker's log for one import
//   POST /api/admin/jobs/:id/retry    put a failed import back in the queue
//   POST /api/admin/jobs/retry-failed put every mod whose latest import failed back in the queue
//
// Shared tables only (jobs, runs, catalog): no per-user data, so no withUser() here. The one exception is giving a
// user a profile: copyProfile (server/sets.js) reads the admin's own profile as the admin and writes the copy as the
// user, through withUser() both times. Admins still never read another user's profiles.
import express from "express";
import { avatarUrl } from "./auth.js";
import { BadRequest, copyProfile } from "./sets.js";

const ID = /^\d{1,18}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The next time the hourly update check runs: minute `minute` of the hour, UTC (matches infra/main.bicep).
export function nextHourlyRun(now, minute) {
  const t = new Date(now);
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(minute);
  if (t <= now) t.setUTCHours(t.getUTCHours() + 1);
  return t;
}

const jobJson = r => ({
  id: Number(r.id), workshopId: r.workshop_id, title: r.title, reason: r.reason, status: r.status,
  error: r.error, attempts: r.attempts, createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at,
  seconds: r.started_at && r.finished_at ? Math.round((r.finished_at - r.started_at) / 1000) : null,
  modName: r.mod_name || null, hasLog: !!r.has_log,
  requestedBy: r.username ? (r.display_name || r.username) : null,
});

const runJson = r => ({
  id: Number(r.id), kind: r.kind, status: r.status, startedAt: r.started_at, finishedAt: r.finished_at,
  seconds: r.finished_at ? Math.round((r.finished_at - r.started_at) / 1000) : null,
  processed: r.processed, succeeded: r.succeeded, failed: r.failed, error: r.error,
});

// Ids of failed jobs that are still the latest job for their Workshop item (nothing newer queued, running or done).
const LATEST_FAILED_SQL = `
  SELECT id FROM (SELECT DISTINCT ON (workshop_id) id, status FROM import_jobs ORDER BY workshop_id, created_at DESC, id DESC) l
   WHERE l.status = 'failed'`;

const JOB_COLUMNS = `j.id, j.workshop_id, j.title, j.reason, j.status, j.error, j.attempts, j.created_at, j.started_at,
  j.finished_at, j.log IS NOT NULL AS has_log, u.username, u.display_name, m.name AS mod_name
  FROM import_jobs j LEFT JOIN users u ON u.id = j.requested_by LEFT JOIN mods m ON m.id = j.mod_id`;

// ?page=&limit= → { page, limit, offset }: pages from 1, 10 to 100 rows (25 by default).
export function paging(q) {
  const limit = Math.min(100, Math.max(10, Number.parseInt(q.limit, 10) || 25));
  const page = Math.min(100_000, Math.max(1, Number.parseInt(q.page, 10) || 1));
  return { page, limit, offset: (page - 1) * limit };
}
const pageJson = (items, total, p) => ({ items, total, page: p.page, limit: p.limit, pages: Math.max(1, Math.ceil(total / p.limit)) });
// A search string for ILIKE, with its wildcards taken literally.
const like = v => "%" + String(v ?? "").trim().slice(0, 100).replace(/[\\%_]/g, c => "\\" + c) + "%";

const userJson = r => ({
  id: r.id, discordId: r.discord_id, username: r.username, displayName: r.display_name || r.username, role: r.role,
  avatarUrl: avatarUrl(r), createdAt: r.created_at, lastLoginAt: r.last_login_at, sessions: r.sessions, imports: r.imports,
});

export function createAdminRouter({ pool, requireUser, config }) {
  const router = express.Router();
  router.use(requireUser, (req, res, next) => {
    if (req.user.role !== "admin") return res.status(403).json({ error: "forbidden", message: "Admins only" });
    next();
  });
  const run = h => (req, res, next) => Promise.resolve(h(req, res)).catch(next);
  const requeue = async id => (await pool.query(
    `UPDATE import_jobs SET status = 'queued', error = NULL, attempts = 0, started_at = NULL, finished_at = NULL,
                            log = NULL, run_id = NULL, created_at = now()
      WHERE id = $1 AND status = 'failed'`, [id])).rowCount > 0;

  router.get("/overview", run(async (req, res) => {
    const summary = req.query.summary === "1", none = { rows: [] };
    const [counts, queue, recent, runs, lastRuns, failed, daily] = await Promise.all([
      pool.query(`SELECT
          (SELECT count(*) FROM import_jobs WHERE status = 'queued')::int AS queued,
          (SELECT count(*) FROM import_jobs WHERE status = 'running')::int AS running,
          (SELECT count(*) FROM import_jobs WHERE status = 'done' AND finished_at > now() - interval '24 hours')::int AS done24,
          (SELECT count(*) FROM import_jobs WHERE status = 'failed' AND finished_at > now() - interval '24 hours')::int AS failed24,
          (SELECT count(*) FROM mods WHERE kind = 'workshop')::int AS mods,
          (SELECT count(*) FROM mod_versions v JOIN mods m ON m.id = v.mod_id WHERE m.kind = 'workshop')::int AS versions,
          (SELECT count(*) FROM users)::int AS users,
          (SELECT count(*) FROM users WHERE created_at > now() - interval '7 days')::int AS new_users7,
          (SELECT count(*) FROM users WHERE last_login_at > now() - interval '7 days')::int AS active_users7,
          (SELECT count(*) FROM servers)::int AS servers,
          (SELECT count(*) FROM marketplaces)::int AS marketplaces,
          (SELECT count(*) FROM import_jobs WHERE id IN (${LATEST_FAILED_SQL}))::int AS failing,
          (SELECT min(created_at) FROM import_jobs WHERE status = 'queued') AS oldest_queued`),
      summary ? none : pool.query(`SELECT ${JOB_COLUMNS} WHERE j.status IN ('queued', 'running') ORDER BY j.created_at LIMIT 200`),
      summary ? none : pool.query(`SELECT ${JOB_COLUMNS} WHERE j.status IN ('done', 'failed') ORDER BY j.finished_at DESC LIMIT 100`),
      pool.query(`SELECT * FROM importer_runs ORDER BY started_at DESC LIMIT ${summary ? 5 : 30}`),
      pool.query(`SELECT DISTINCT ON (kind) kind, started_at, finished_at, status FROM importer_runs
                   ORDER BY kind, started_at DESC`),
      pool.query(`SELECT ${JOB_COLUMNS} WHERE j.id IN (${LATEST_FAILED_SQL}) ORDER BY j.finished_at DESC LIMIT ${summary ? 5 : 500}`),
      // Imports finished per day (UTC) over the last 14 days, for the chart.
      pool.query(`SELECT d::date AS day,
                         count(j.id) FILTER (WHERE j.status = 'done')::int AS done,
                         count(j.id) FILTER (WHERE j.status = 'failed')::int AS failed
                    FROM generate_series((now() AT TIME ZONE 'UTC')::date - 13, (now() AT TIME ZONE 'UTC')::date, interval '1 day') d
                    LEFT JOIN import_jobs j ON j.status IN ('done', 'failed') AND (j.finished_at AT TIME ZONE 'UTC')::date = d::date
                   GROUP BY d ORDER BY d`),
    ]);
    const c = counts.rows[0];
    const last = Object.fromEntries(lastRuns.rows.map(r => [r.kind, runJson(r)]));
    const now = new Date();
    // Queued work the importer hasn't picked up within a few polling intervals usually means the job can't start.
    const stalled = !!c.oldest_queued && !c.running && (now - c.oldest_queued) > config.importerPollSeconds * 4000;
    res.json({
      now,
      counts: { queued: c.queued, running: c.running, done24: c.done24, failed24: c.failed24, mods: c.mods, versions: c.versions, users: c.users,
        newUsers7d: c.new_users7, activeUsers7d: c.active_users7, servers: c.servers, marketplaces: c.marketplaces, failing: c.failing },
      daily: daily.rows.map(r => ({ day: r.day.toISOString().slice(0, 10), done: r.done, failed: r.failed })),
      schedule: {
        importer: { trigger: "queue", pollSeconds: config.importerPollSeconds, lastRun: last.import || null, stalled },
        updates: { cron: `${config.updateCheckMinute} * * * *`, nextRun: nextHourlyRun(now, config.updateCheckMinute), lastRun: last["check-updates"] || null },
      },
      queue: queue.rows.map(jobJson),
      recent: recent.rows.map(jobJson),
      runs: runs.rows.map(runJson),
      failed: failed.rows.map(jobJson),
    });
  }));

  router.get("/jobs", run(async (req, res) => {
    const p = paging(req.query), view = req.query.view || "history";
    const where = [], args = [];
    const arg = v => { args.push(v); return "$" + args.length; };
    if (view === "queue") where.push("j.status IN ('queued', 'running')");
    else if (view === "failed") where.push(`j.id IN (${LATEST_FAILED_SQL})`);
    else if (view === "history") where.push("j.status IN ('done', 'failed')");
    else return res.status(400).json({ error: "bad_request", message: "view must be queue, failed or history" });
    if (req.query.status) {
      if (!["queued", "running", "done", "failed"].includes(req.query.status)) return res.status(400).json({ error: "bad_request", message: "Unknown status" });
      where.push("j.status = " + arg(req.query.status));
    }
    if (req.query.reason) {
      if (!["request", "update"].includes(req.query.reason)) return res.status(400).json({ error: "bad_request", message: "Unknown reason" });
      where.push("j.reason = " + arg(req.query.reason));
    }
    if (String(req.query.q || "").trim()) {
      const q = arg(like(req.query.q));
      where.push(`(j.title ILIKE ${q} OR m.name ILIKE ${q} OR j.workshop_id ILIKE ${q} OR j.error ILIKE ${q} OR u.username ILIKE ${q} OR u.display_name ILIKE ${q})`);
    }
    const order = view === "queue" ? "j.created_at, j.id" : "j.finished_at DESC NULLS LAST, j.id DESC";
    const w = "WHERE " + where.join(" AND ");
    const [rows, total] = await Promise.all([
      pool.query(`SELECT ${JOB_COLUMNS} ${w} ORDER BY ${order} LIMIT ${p.limit} OFFSET ${p.offset}`, args),
      pool.query(`SELECT count(*)::int AS n FROM import_jobs j LEFT JOIN users u ON u.id = j.requested_by LEFT JOIN mods m ON m.id = j.mod_id ${w}`, args),
    ]);
    res.json(pageJson(rows.rows.map(jobJson), total.rows[0].n, p));
  }));

  router.get("/runs", run(async (req, res) => {
    const p = paging(req.query), args = [];
    let w = "";
    if (req.query.kind) {
      if (!["import", "check-updates", "market"].includes(req.query.kind)) return res.status(400).json({ error: "bad_request", message: "Unknown kind" });
      args.push(req.query.kind); w = "WHERE kind = $1";
    }
    const [rows, total] = await Promise.all([
      pool.query(`SELECT * FROM importer_runs ${w} ORDER BY started_at DESC, id DESC LIMIT ${p.limit} OFFSET ${p.offset}`, args),
      pool.query(`SELECT count(*)::int AS n FROM importer_runs ${w}`, args),
    ]);
    res.json(pageJson(rows.rows.map(runJson), total.rows[0].n, p));
  }));

  // Accounts only: who signed in and when. Their profiles and Stockroom are behind row-level security.
  router.get("/users", run(async (req, res) => {
    const p = paging(req.query), where = [], args = [];
    if (req.query.role) {
      if (!["user", "admin"].includes(req.query.role)) return res.status(400).json({ error: "bad_request", message: "Unknown role" });
      args.push(req.query.role); where.push("u.role = $" + args.length);
    }
    if (String(req.query.q || "").trim()) {
      args.push(like(req.query.q)); const q = "$" + args.length;
      where.push(`(u.username ILIKE ${q} OR u.display_name ILIKE ${q} OR u.discord_id ILIKE ${q})`);
    }
    const w = where.length ? "WHERE " + where.join(" AND ") : "";
    const [rows, total] = await Promise.all([
      pool.query(`SELECT u.*,
                         (SELECT count(*) FROM sessions s WHERE s.user_id = u.id AND s.expires_at > now())::int AS sessions,
                         (SELECT count(*) FROM import_jobs j WHERE j.requested_by = u.id)::int AS imports
                    FROM users u ${w} ORDER BY u.last_login_at DESC, u.id LIMIT ${p.limit} OFFSET ${p.offset}`, args),
      pool.query(`SELECT count(*)::int AS n FROM users u ${w}`, args),
    ]);
    res.json(pageJson(rows.rows.map(userJson), total.rows[0].n, p));
  }));

  // Gives a user a copy of one of the admin's own profiles. The user is the one in the URL: an admin choosing whom
  // to give it to. What's copied comes only from the admin's own profiles (copyProfile reads as the admin).
  router.post("/users/:id/profiles", run(async (req, res) => {
    const bad = (status, error, message) => res.status(status).json({ error, message });
    if (!UUID.test(req.params.id)) return bad(404, "not_found", "No such user");
    const { set, name } = req.body || {};
    if (typeof set !== "string" || !UUID.test(set)) return bad(400, "bad_request", "set must be one of your profiles");
    if (name !== undefined && (typeof name !== "string" || !name.trim() || name.trim().length > 80)) return bad(400, "bad_request", "name must be 1-80 characters");
    const { rows: [user] } = await pool.query("SELECT id, username, display_name FROM users WHERE id = $1", [req.params.id]);
    if (!user) return bad(404, "not_found", "No such user");
    let copy;
    try { copy = await copyProfile(pool, req.user.id, set, user.id, name === undefined ? undefined : name.trim()); } catch (err) {
      if (err instanceof BadRequest) return bad(400, "bad_request", err.message);
      if (err.code === "23505") return bad(409, "name_taken", `${user.display_name || user.username} already has a profile with that name. Pick another name.`);
      throw err;
    }
    if (!copy) return bad(400, "bad_request", "set must be one of your profiles");
    console.info(JSON.stringify({ event: "profile_given", adminId: req.user.id, fromSetId: set, toUserId: user.id, setId: copy.id, name: copy.name }));
    res.status(201).json({ profile: { id: copy.id, name: copy.name }, user: { id: user.id, displayName: user.display_name || user.username } });
  }));

  router.get("/jobs/:id/log", run(async (req, res) => {
    if (!ID.test(req.params.id)) return res.status(404).json({ error: "not_found" });
    const { rows: [j] } = await pool.query("SELECT log FROM import_jobs WHERE id = $1", [req.params.id]);
    if (!j) return res.status(404).json({ error: "not_found" });
    res.json({ log: j.log || "" });
  }));

  router.post("/jobs/retry-failed", run(async (_req, res) => {
    const { rows } = await pool.query(`SELECT id FROM import_jobs WHERE id IN (${LATEST_FAILED_SQL})`);
    let queued = 0;
    for (const { id } of rows) {
      try { queued += (await requeue(id)) ? 1 : 0; } catch (err) { if (err.code !== "23505") throw err; }
    }
    res.json({ queued });
  }));

  router.post("/jobs/:id/retry", run(async (req, res) => {
    if (!ID.test(req.params.id)) return res.status(404).json({ error: "not_found" });
    try {
      if (!(await requeue(req.params.id))) return res.status(409).json({ error: "not_failed", message: "Only failed imports can be retried" });
    } catch (err) {
      if (err.code === "23505") return res.status(409).json({ error: "already_queued", message: "That mod is already queued" });
      throw err;
    }
    res.status(204).end();
  }));

  return router;
}
