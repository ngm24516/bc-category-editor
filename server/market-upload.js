// Uploading the game's shop export to a marketplace (admins), merged with what the market job reads from its API.
//
//   POST /api/admin/markets/:id/upload           the export (JSON); ?dryRun=1 says what it would change, changes nothing
//   GET  /api/admin/markets/:id/uploads          the last 20 uploads
//
// The export (shop_<server>_latest.json, written in game) lists every shop on the server; it has the listings of the
// shops the player has looked into ("listingSource": "detail"). Only those shops change: "the newest look at a shop
// wins". A shop is applied when the file saw it after both the API's data for that shop last changed
// (market_shop_api.since: the market job keeps a checksum per shop, since the API can serve the same stale data under
// a new snapshot time) and the last upload of that shop (market_shop_seen). Its listings become exactly the file's,
// so ones missing from the file are no longer current (sold or taken down). Every other shop keeps its current
// listings; because "current" means last_seen = last_crawl_at, those are confirmed again at the same moment.
// importer/market.py does the other half: it leaves shops alone whose upload is newer than their API data.
//
// Only listing ids, items, prices, amounts and shop and owner names are kept: no Steam ids, places or balances.
import express from "express";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FULL_TYPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+$/;
const MAX_SHOPS = 5000, MAX_LISTINGS = 100_000;

export class ExportError extends Error {}

// The owner and name of a shop as one key, the same way importer/market.py and the SQL below make it.
export const shopKey = (owner, shop) => `${(owner || "").toLowerCase()}|${(shop || "").toLowerCase()}`;
const SQL_KEY = "lower(coalesce(owner_name, '')) || '|' || lower(coalesce(shop_name, ''))";

const str = (v, max) => (typeof v === "string" && v.length ? v.slice(0, max) : null);

// The export → { server, observedAt, shops, detailed: [{ key, name, owner, listings: [...] }], skipped }.
// Throws ExportError with a message an admin can act on.
export function parseShopExport(body, now = Date.now()) {
  if (!body || typeof body !== "object" || !Array.isArray(body.shops)) {
    throw new ExportError("That isn't a shop export: it has no \"shops\" list. Upload the shop_<server>_latest.json file the game writes.");
  }
  if (body.shops.length > MAX_SHOPS) throw new ExportError(`The file lists ${body.shops.length} shops; the most is ${MAX_SHOPS}.`);
  let t = typeof body.ts === "number" && Number.isFinite(body.ts) ? body.ts * 1000 : NaN;
  if (Number.isNaN(t) && typeof body.datetimeUTC === "string") t = Date.parse(body.datetimeUTC.replace(" ", "T"));
  if (Number.isNaN(t) || t < Date.UTC(2020, 0, 1)) throw new ExportError("The file doesn't say when it was written (\"ts\" or \"datetimeUTC\").");
  if (t > now + 10 * 60_000) throw new ExportError("The file says it was written in the future. Check the computer's clock and export again.");

  const groups = new Map();
  let total = 0, skipped = 0;
  for (const s of body.shops) {
    if (!s || typeof s !== "object") continue;
    // Only shops with their listings in the file count; "listingCount": 0 without them means "not looked at".
    if (s.listingSource !== "detail" || !Array.isArray(s.listings)) continue;
    const name = str(s.name, 120), owner = str(s.ownerDisplayName, 120) || str(s.owner, 120);
    if (!name || !owner) continue;
    const key = shopKey(owner, name);
    const g = groups.get(key) || { key, name, owner, closed: false, listings: [], seen: new Set() };
    groups.set(key, g);
    // A closed shop's listings can't be bought: it counts as seen, with nothing for sale.
    if (s.isOpen === false) { g.closed = true; continue; }
    for (const x of s.listings) {
      const id = x && str(x.id, 200), ft = x && str(x.fullType, 200), price = x && x.price;
      if (!id || !ft || !FULL_TYPE.test(ft) || typeof price !== "number" || !Number.isFinite(price) || price < 0 || price >= 1e12) {
        skipped++; continue;
      }
      const p = Math.round(price * 100) / 100, dup = id + "\u0000" + p;
      if (g.seen.has(dup)) continue;
      g.seen.add(dup);
      const qty = Number.isInteger(x.amount) && x.amount >= 0 && x.amount < 2 ** 31 ? x.amount : null;
      g.listings.push({ id, fullType: ft, price: p, quantity: qty });
      if (++total > MAX_LISTINGS) throw new ExportError(`The file has more than ${MAX_LISTINGS} listings.`);
    }
  }
  const detailed = [...groups.values()].map(g => ({ key: g.key, name: g.name, owner: g.owner, closed: g.closed, listings: g.listings }));
  return { server: str(body.server, 100), observedAt: new Date(t), shops: body.shops.length, detailed, skipped };
}

export function createMarketUploadRouter({ pool, requireUser }) {
  const router = express.Router();
  const admin = (req, res, next) => (req.user?.role === "admin" ? next() : res.status(403).json({ error: "forbidden", message: "Admins only" }));
  const bad = (res, status, error, message) => res.status(status).json({ error, message });
  // An export can be a few megabytes: a larger limit for this route only (the API's default is 5mb).
  const bigJson = express.json({ limit: "25mb" });

  router.post("/admin/markets/:id/upload", requireUser, admin, bigJson, async (req, res) => {
    if (!UUID.test(req.params.id)) return bad(res, 404, "not_found", "No such marketplace");
    let file;
    try { file = parseShopExport(req.body); } catch (err) {
      if (err instanceof ExportError) return bad(res, 400, "invalid", err.message);
      throw err;
    }
    const dryRun = req.query.dryRun === "1";
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      // Locked, so an upload and the market job's save never interleave.
      const m = (await db.query("SELECT * FROM marketplaces WHERE id = $1 FOR UPDATE", [req.params.id])).rows[0];
      if (!m) { await db.query("ROLLBACK"); return bad(res, 404, "not_found", "No such marketplace"); }
      if (m.game_server && file.server && m.game_server !== file.server) {
        await db.query("ROLLBACK");
        return bad(res, 409, "other_server", `This file is from ${file.server}, but ${m.name}'s uploads come from ${m.game_server}.`);
      }

      // Which shops are newer than what we have: when the API's data for the shop last changed, and its last upload.
      const times = async sql => new Map((await db.query(sql, [m.id])).rows.map(r => [r.shop_key, +r.t]));
      const seen = await times("SELECT shop_key, observed_at AS t FROM market_shop_seen WHERE marketplace_id = $1");
      const apiSince = await times("SELECT shop_key, since AS t FROM market_shop_api WHERE marketplace_id = $1");
      const newer = s => +file.observedAt > Math.max(apiSince.get(s.key) ?? 0, seen.get(s.key) ?? 0);
      const applied = file.detailed.filter(newer), stale = file.detailed.filter(s => !newer(s));
      const keys = applied.map(s => s.key);
      const rows = applied.flatMap(s => s.listings.map(l => ({ ...l, shop: s.name, owner: s.owner })));
      // "Current" is compared in SQL (PREV): last_crawl_at has microseconds, which a JavaScript Date would lose.
      const PREV = "(SELECT last_crawl_at FROM marketplaces WHERE id = $1)";

      // What changes: listings new to "current", ones that go, and how many ids the API already knew (a check that
      // the file's listing ids are the API's).
      await db.query(`CREATE TEMP TABLE up ON COMMIT DROP AS
                        SELECT * FROM json_to_recordset($1::json) AS x(id text, "fullType" text, price numeric, quantity int, shop text, owner text)`,
      [JSON.stringify(rows)]);
      const counts = (await db.query(`SELECT
          (SELECT count(*) FROM up WHERE NOT EXISTS (SELECT 1 FROM market_listings l WHERE l.marketplace_id = $1
              AND l.listing_id = up.id AND l.price = up.price AND l.last_seen = ${PREV}))::int AS added,
          (SELECT count(*) FROM market_listings l WHERE l.marketplace_id = $1 AND l.last_seen = ${PREV} AND ${SQL_KEY} = ANY($2)
              AND NOT EXISTS (SELECT 1 FROM up WHERE up.id = l.listing_id AND up.price = l.price))::int AS removed,
          (SELECT count(DISTINCT up.id) FROM up WHERE EXISTS (SELECT 1 FROM market_listings l WHERE l.marketplace_id = $1
              AND l.listing_id = up.id AND l.source = 'api'))::int AS known_ids`, [m.id, keys])).rows[0];

      if (applied.length) {
        // Every other shop's current listings stay current; the applied shops get exactly the file's.
        await db.query(`UPDATE market_listings SET last_seen = now()
                         WHERE marketplace_id = $1 AND last_seen = ${PREV} AND NOT (${SQL_KEY} = ANY($2))`, [m.id, keys]);
        await db.query(`INSERT INTO market_listings (marketplace_id, listing_id, price, full_type, quantity, shop_name, owner_name, source)
                        SELECT $1, id, price, "fullType", quantity, shop, owner, 'upload' FROM up
                        ON CONFLICT (marketplace_id, listing_id, price) DO UPDATE
                           SET last_seen = now(), quantity = EXCLUDED.quantity, shop_name = EXCLUDED.shop_name,
                               owner_name = EXCLUDED.owner_name, full_type = EXCLUDED.full_type, source = 'upload'`, [m.id]);
        await db.query(`UPDATE marketplaces SET last_crawl_at = now(), game_server = coalesce(game_server, $2),
                               last_listings = (SELECT count(*) FROM market_listings WHERE marketplace_id = $1 AND last_seen = now())
                         WHERE id = $1`, [m.id, file.server]);
        await db.query(`INSERT INTO market_shop_seen (marketplace_id, shop_key, observed_at) SELECT $1, unnest($2::text[]), $3
                        ON CONFLICT (marketplace_id, shop_key) DO UPDATE SET observed_at = EXCLUDED.observed_at`,
        [m.id, keys, file.observedAt]);
      }
      const summary = {
        marketplace: { id: m.id, name: m.name }, server: file.server, observedAt: file.observedAt.toISOString(),
        shops: file.shops, detailedShops: file.detailed.length, appliedShops: applied.length, listings: rows.length,
        added: counts.added, removed: counts.removed, knownIds: counts.known_ids, skipped: file.skipped,
        staleShops: stale.map(s => s.name), apiSnapshotAt: m.last_snapshot_at, dryRun,
        // How old the API's data really is for the applied shops (unchanged since), for the preview.
        apiDataSince: applied.map(s => ({ name: s.name, since: apiSince.has(s.key) ? new Date(apiSince.get(s.key)).toISOString() : null })),
        shopsApplied: applied.map(s => ({ name: s.name, owner: s.owner, listings: s.listings.length, closed: s.closed })),
      };
      if (dryRun) { await db.query("ROLLBACK"); return res.json(summary); }
      const up = await db.query(`INSERT INTO market_uploads (marketplace_id, uploaded_by, observed_at, game_server, shops, detailed_shops,
                                   applied_shops, listings, added, removed) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [m.id, req.user.id, file.observedAt, file.server, file.shops, file.detailed.length, applied.length, rows.length,
        counts.added, counts.removed]);
      await db.query("COMMIT");
      console.info(JSON.stringify({ event: "market_upload", userId: req.user.id, marketplaceId: m.id, uploadId: up.rows[0].id,
        appliedShops: applied.length, listings: rows.length }));
      res.status(201).json({ ...summary, uploadId: Number(up.rows[0].id) });
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      db.release();
    }
  });

  router.get("/admin/markets/:id/uploads", requireUser, admin, async (req, res) => {
    if (!UUID.test(req.params.id)) return bad(res, 404, "not_found", "No such marketplace");
    const { rows } = await pool.query(`SELECT u.*, coalesce(us.display_name, us.username) AS who FROM market_uploads u
                                         LEFT JOIN users us ON us.id = u.uploaded_by
                                        WHERE u.marketplace_id = $1 ORDER BY u.uploaded_at DESC LIMIT 20`, [req.params.id]);
    res.json({ uploads: rows.map(r => ({ id: Number(r.id), uploadedAt: r.uploaded_at, uploadedBy: r.who, observedAt: r.observed_at,
      server: r.game_server, shops: r.shops, detailedShops: r.detailed_shops, appliedShops: r.applied_shops,
      listings: r.listings, added: r.added, removed: r.removed })) });
  });

  return router;
}
