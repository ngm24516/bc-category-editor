// Admins upload the game's shop export; it merges with the API's listings shop by shop ("the newest look wins").
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { parseShopExport, shopKey } from "../server/market-upload.js";
import { startHarness } from "./helpers.js";

let h, pool, api, login;
before(async () => { h = await startHarness(); ({ pool, api, login } = h); });
after(() => h.stop());

const SNAP = "2026-12-08T20:00:00Z", CRAWL = "2026-12-08T20:05:00.123456Z";
const ts = iso => Date.parse(iso) / 1000;
const shop = (name, owner, listings) => ({
  name, owner, ownerDisplayName: owner, ownerKey: "steam:7.65e16", x: 1, y: 2, balance: 5,
  ...(listings ? { listingSource: "detail", listingCount: listings.length, listings } : { listingCount: 0 }),
});
const item = (id, fullType, price, amount = 1) => ({ id, fullType, price, amount, displayName: "x", manager: "m", condition: 10 });
const exportFile = (when, shops, server = "198.27.75.78:16261") => ({ count: shops.length, server, ts: ts(when), datetimeUTC: when, shops });

describe("parseShopExport", () => {
  test("keeps only shops with their listings, and only what's needed from them", () => {
    const f = parseShopExport(exportFile("2026-12-08T21:00:00Z", [
      shop("Departed Discounts", "Reginherus"),
      shop("- nolan1's shop -", "nolan1", [item("l1", "Base.Axe", 100, 3), item("l1", "Base.Axe", 100), item("bad", "not a type", 5), item("l2", "Base.Hammer", -1)]),
    ]), Date.parse("2026-12-09T00:00:00Z"));
    assert.equal(f.shops, 2);
    assert.equal(f.server, "198.27.75.78:16261");
    assert.equal(f.observedAt.toISOString(), "2026-12-08T21:00:00.000Z");
    assert.deepEqual(f.detailed, [{ key: "nolan1|- nolan1's shop -", name: "- nolan1's shop -", owner: "nolan1", closed: false,
      listings: [{ id: "l1", fullType: "Base.Axe", price: 100, quantity: 3 }] }]);
    assert.equal(f.skipped, 2);
    assert.ok(!JSON.stringify(f).includes("steam"), "no Steam ids kept");
    const closed = parseShopExport(exportFile("2026-12-08T21:00:00Z", [{ ...shop("Bards", "Lake", [item("b1", "Base.Book", 500)]), isOpen: false }]),
      Date.parse("2026-12-09T00:00:00Z"));
    assert.deepEqual(closed.detailed.map(s => [s.name, s.listings.length]), [["Bards", 0]], "a closed shop has nothing for sale");
  });
  test("rejects what isn't an export, and files from the future", () => {
    assert.throws(() => parseShopExport({ listings: [] }), /no "shops" list/);
    assert.throws(() => parseShopExport({ shops: [] }), /when it was written/);
    assert.throws(() => parseShopExport(exportFile("2030-01-01T00:00:00Z", []), Date.parse("2026-12-09T00:00:00Z")), /future/);
  });
  test("shop keys match the SQL and the importer's", () => assert.equal(shopKey("NoLan1", "Shop A"), "nolan1|shop a"));
});

describe("uploading shop data", () => {
  let admin, alice, m;
  const current = async () => (await pool.query(`SELECT listing_id, price::float, shop_name, source FROM market_listings l
      JOIN marketplaces mk ON mk.id = l.marketplace_id WHERE l.last_seen = mk.last_crawl_at ORDER BY listing_id, price`)).rows
    .map(r => [r.listing_id, r.price, r.shop_name, r.source]);
  const upload = (body, q = "") => api(admin, "POST", `/api/admin/markets/${m.id}/upload${q}`, body);

  beforeEach(async () => {
    await h.resetDb();
    admin = await login("code-admin"); alice = await login("code-alice");
    m = (await pool.query(`INSERT INTO marketplaces (name, api_url, last_snapshot_at, last_crawl_at)
                           VALUES ('OneLife', 'https://example.org/m', $1, $2) RETURNING *`, [SNAP, CRAWL])).rows[0];
    // The API's last read: nolan1 has an axe and a hammer, Wizurd a saw.
    await pool.query(`INSERT INTO market_listings (marketplace_id, listing_id, price, full_type, quantity, shop_name, owner_name, first_seen, last_seen) VALUES
        ($1, 'l1', 100, 'Base.Axe', 1, 'Nolan Shop', 'nolan1', $2, $2),
        ($1, 'l2', 15, 'Base.Hammer', 2, 'Nolan Shop', 'nolan1', $2, $2),
        ($1, 'w1', 40, 'Base.Saw', 1, 'Wizurd Tower', 'Wizurd', $2, $2)`, [m.id, CRAWL]);
    // The job's checksums: both shops' API data unchanged since the snapshot.
    await pool.query(`INSERT INTO market_shop_api VALUES ($1, 'nolan1|nolan shop', 'c1', $2), ($1, 'wizurd|wizurd tower', 'c2', $2)`, [m.id, SNAP]);
  });

  test("a dry run says what would change and changes nothing", async () => {
    const before = await current();
    const r = await upload(exportFile("2026-12-08T21:00:00Z", [shop("Nolan Shop", "nolan1", [item("l1", "Base.Axe", 90), item("l3", "Base.Nails", 5)]), shop("Wizurd Tower", "Wizurd")]), "?dryRun=1");
    assert.equal(r.status, 200);
    const s = await r.json();
    assert.deepEqual([s.shops, s.detailedShops, s.appliedShops, s.listings, s.added, s.removed, s.knownIds, s.dryRun],
      [2, 1, 1, 2, 2, 2, 1, true]);
    assert.deepEqual(await current(), before);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM market_uploads")).rows[0].n, 0);
  });

  test("the shops it saw in full get exactly its listings; every other shop keeps the API's", async () => {
    const r = await upload(exportFile("2026-12-08T21:00:00Z", [
      shop("Nolan Shop", "nolan1", [item("l1", "Base.Axe", 90), item("l3", "Base.Nails", 5, 4)]),
      shop("Wizurd Tower", "Wizurd"),   // no details: unknown, so it stays as it was
    ]));
    assert.equal(r.status, 201);
    const s = await r.json();
    assert.deepEqual([s.appliedShops, s.added, s.removed], [1, 2, 2]);
    assert.deepEqual(await current(), [
      ["l1", 90, "Nolan Shop", "upload"], ["l3", 5, "Nolan Shop", "upload"], ["w1", 40, "Wizurd Tower", "api"]]);
    const mk = (await pool.query("SELECT game_server, last_listings FROM marketplaces")).rows[0];
    assert.deepEqual([mk.game_server, mk.last_listings], ["198.27.75.78:16261", 3]);
    // Prices see it: the axe's current low is the upload's, the hammer is gone from what's for sale now.
    const { rows: [mod] } = await pool.query("INSERT INTO mods (kind, name) VALUES ('base', 'Project Zomboid') RETURNING id");
    const { rows: [v] } = await pool.query(
      `INSERT INTO mod_versions (mod_id, label, game_version, icons) VALUES ($1, 'b', '42', '{}') RETURNING id`, [mod.id]);
    await pool.query("INSERT INTO catalog_items (version_id, full_type, name) VALUES ($1, 'Base.Axe', 'Axe'), ($1, 'Base.Hammer', 'Hammer')", [v.id]);
    const p = (await (await api(null, "GET", `/api/markets/${m.id}/prices`)).json()).items;
    assert.equal(p["Base.Axe"][4], 90);
    assert.equal((p["Base.Hammer"] || [])[4] ?? null, null);
    const list = (await (await api(admin, "GET", `/api/admin/markets/${m.id}/uploads`)).json()).uploads;
    assert.deepEqual([list.length, list[0].appliedShops, list[0].uploadedBy !== null], [1, 1, true]);
  });

  test("the API's snapshot time doesn't matter, only when its data for the shop last changed", async () => {
    // The API says it's fresh (a snapshot after the file), but nolan1's data hasn't changed since 20:00.
    await pool.query("UPDATE marketplaces SET last_snapshot_at = '2026-12-08T23:00:00Z'");
    const s = await (await upload(exportFile("2026-12-08T21:00:00Z", [shop("Nolan Shop", "nolan1", [item("l1", "Base.Axe", 90)])]))).json();
    assert.equal(s.appliedShops, 1);
    assert.deepEqual(s.apiDataSince, [{ name: "Nolan Shop", since: "2026-12-08T20:00:00.000Z" }]);
    // nolan1's data changed at 22:00 by the API's account: a file from 21:30 is older.
    await pool.query("UPDATE market_shop_api SET since = '2026-12-08T22:00:00Z' WHERE shop_key = 'nolan1|nolan shop'");
    const old = await (await upload(exportFile("2026-12-08T21:30:00Z", [shop("Nolan Shop", "nolan1", [])]))).json();
    assert.equal(old.appliedShops, 0);
  });

  test("a file older than the shop's API data, or than the shop's last upload, changes nothing", async () => {
    const old = await (await upload(exportFile("2026-12-08T19:00:00Z", [shop("Nolan Shop", "nolan1", [])]))).json();
    assert.deepEqual([old.appliedShops, old.staleShops], [0, ["Nolan Shop"]]);
    await upload(exportFile("2026-12-08T22:00:00Z", [shop("Nolan Shop", "nolan1", [item("l9", "Base.Axe", 80)])]));
    const older = await (await upload(exportFile("2026-12-08T21:30:00Z", [shop("Nolan Shop", "nolan1", [])]))).json();
    assert.equal(older.appliedShops, 0);
    assert.deepEqual(await current(), [["l9", 80, "Nolan Shop", "upload"], ["w1", 40, "Wizurd Tower", "api"]]);
  });

  test("files from another game server are refused once the marketplace has one", async () => {
    await upload(exportFile("2026-12-08T21:00:00Z", [shop("Nolan Shop", "nolan1", [])]));
    const r = await upload(exportFile("2026-12-08T22:00:00Z", [shop("Nolan Shop", "nolan1", [])], "1.2.3.4:16261"));
    assert.equal(r.status, 409);
    assert.match((await r.json()).message, /from 1\.2\.3\.4:16261/);
    assert.equal((await api(admin, "PATCH", `/api/admin/markets/${m.id}`, { gameServer: null })).status, 200);
    assert.equal((await upload(exportFile("2026-12-08T22:00:00Z", [shop("Nolan Shop", "nolan1", [])], "1.2.3.4:16261"))).status, 201);
  });

  test("bad files get a message; only admins can upload or see uploads", async () => {
    const r = await upload({ hello: 1 });
    assert.equal(r.status, 400);
    assert.match((await r.json()).message, /isn't a shop export/);
    const file = exportFile("2026-12-08T21:00:00Z", [shop("Nolan Shop", "nolan1", [])]);
    assert.equal((await api(alice, "POST", `/api/admin/markets/${m.id}/upload`, file)).status, 403);
    assert.equal((await api(null, "POST", `/api/admin/markets/${m.id}/upload`, file)).status, 401);
    assert.equal((await api(alice, "GET", `/api/admin/markets/${m.id}/uploads`)).status, 403);
    assert.equal((await api(admin, "POST", "/api/admin/markets/00000000-0000-0000-0000-000000000000/upload", file)).status, 404);
    assert.deepEqual((await current()).length, 3, "nothing changed");
  });
});
