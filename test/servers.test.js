// Servers (admin presets) and profiles on them: a profile created on a server gets the server's mods once.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { startHarness } from "./helpers.js";

let h, pool, api, login;
before(async () => { h = await startHarness(); ({ pool, api, login } = h); });
after(() => h.stop());

async function addMod(workshopId, name) {
  const { rows } = await pool.query("INSERT INTO mods (kind, workshop_id, name) VALUES ('workshop', $1, $2) RETURNING id", [workshopId, name]);
  return rows[0].id;
}
const EMPTY = { overrides: {}, definitions: {} };

describe("servers and profiles", () => {
  let admin, alice, bob, m1, m2, market;
  beforeEach(async () => {
    await h.resetDb();
    admin = await login("code-admin"); alice = await login("code-alice"); bob = await login("code-bob");
    m1 = await addMod("111", "Mod One"); m2 = await addMod("222", "Mod Two");
    market = (await pool.query("INSERT INTO marketplaces (name, api_url) VALUES ('OneLife', 'https://example.com/m') RETURNING id")).rows[0].id;
  });

  const addServer = async (body = {}) => {
    const r = await api(admin, "POST", "/api/admin/servers", { name: "OneLife", mods: [m2, m1], marketplaceId: market, services: ["stockroom"], ...body });
    return { status: r.status, body: await r.json() };
  };

  test("only admins can add, change or remove servers", async () => {
    assert.equal((await api(null, "POST", "/api/admin/servers", { name: "x" })).status, 401);
    assert.equal((await api(alice, "POST", "/api/admin/servers", { name: "x" })).status, 403);
    assert.equal((await api(alice, "GET", "/api/admin/servers")).status, 403);
    const { body: s } = await addServer();
    assert.equal((await api(alice, "PATCH", `/api/admin/servers/${s.id}`, { name: "Mine" })).status, 403);
    assert.equal((await api(alice, "DELETE", `/api/admin/servers/${s.id}`)).status, 403);
    assert.equal((await pool.query("SELECT name FROM servers")).rows[0].name, "OneLife");
  });

  test("an admin sets up a server; everyone sees it with its marketplace, services and mods", async () => {
    const { status, body } = await addServer({ description: "Hardcore RP" });
    assert.equal(status, 201);
    assert.deepEqual([body.name, body.services, body.marketplace, body.mods], ["OneLife", ["stockroom"], { id: market, name: "OneLife" }, [m2, m1]]);
    const list = await (await api(null, "GET", "/api/servers")).json();
    assert.deepEqual(list.servers.map(s => [s.name, s.modCount, s.description]), [["OneLife", 2, "Hardcore RP"]]);
    const one = await (await api(null, "GET", `/api/servers/${body.id}`)).json();
    assert.deepEqual(one.mods, [m2, m1], "load order kept");

    for (const bad of [{ name: "" }, { services: ["casino"] }, { mods: ["nope"] }, { marketplaceId: "x" }, { enabled: "yes" }]) {
      assert.equal((await api(admin, "PATCH", `/api/admin/servers/${body.id}`, bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await api(admin, "PATCH", `/api/admin/servers/${body.id}`, { mods: ["00000000-0000-0000-0000-000000000000"] })).status, 400);
    assert.equal((await addServer()).status, 409, "names are unique");

    const svc = await (await api(admin, "PATCH", `/api/admin/servers/${body.id}`, { services: ["marketplace", "stockroom", "marketplace"] })).json();
    assert.deepEqual(svc.services, ["marketplace", "stockroom"], "Marketplace is a service too; duplicates dropped");
    assert.equal((await api(alice, "PATCH", `/api/admin/servers/${body.id}`, { services: [] })).status, 403, "admins only");
    const upd = await (await api(admin, "PATCH", `/api/admin/servers/${body.id}`, { mods: [m1], marketplaceId: null, enabled: false })).json();
    assert.deepEqual([upd.mods, upd.marketplace, upd.enabled], [[m1], null, false]);
    assert.deepEqual((await (await api(null, "GET", "/api/servers")).json()).servers, [], "disabled servers aren't offered");
    assert.equal((await api(null, "GET", `/api/servers/${body.id}`)).status, 404);
    assert.equal((await api(admin, "GET", `/api/servers/${body.id}`)).status, 200, "admins still see it");
  });

  test("a profile on a server gets its mods once, then the list is the profile's own", async () => {
    const { body: s } = await addServer();
    const r = await api(alice, "POST", "/api/sets", { name: "Nate @ OneLife", serverId: s.id, playerName: " Nate ", ...EMPTY });
    assert.equal(r.status, 201);
    const p = await r.json();
    assert.deepEqual([p.mods, p.playerName, p.server.name, p.server.services, p.server.marketplace.id], [[m2, m1], "Nate", "OneLife", ["stockroom"], market]);

    await api(admin, "PATCH", `/api/admin/servers/${s.id}`, { mods: [m1] });
    assert.deepEqual((await (await api(alice, "GET", `/api/sets/${p.id}`)).json()).mods, [m2, m1], "the server changing later doesn't touch it");
    const own = await (await api(alice, "PUT", `/api/sets/${p.id}`, { version: p.version, mods: [m1], ...EMPTY })).json();
    assert.deepEqual(own.mods, [m1]);

    const list = await (await api(alice, "GET", "/api/sets")).json();
    assert.deepEqual([list[0].playerName, list[0].server], ["Nate", { id: s.id, name: "OneLife" }]);

    // Changing the player name or leaving the server.
    const moved = await (await api(alice, "PUT", `/api/sets/${p.id}`, { version: own.version, playerName: "Nate2", serverId: null, ...EMPTY })).json();
    assert.deepEqual([moved.playerName, moved.server, moved.mods], ["Nate2", null, [m1]]);
    const back = await api(alice, "PUT", `/api/sets/${p.id}`, { version: moved.version, serverId: s.id, ...EMPTY });
    assert.equal((await back.json()).server.id, s.id);

    // A profile with its own list, and one with no server, work as before.
    const explicit = await (await api(alice, "POST", "/api/sets", { name: "Own list", serverId: s.id, mods: [m2], ...EMPTY })).json();
    assert.deepEqual(explicit.mods, [m2]);
    const none = await (await api(alice, "POST", "/api/sets", { name: "Plain", ...EMPTY })).json();
    assert.deepEqual([none.server, none.playerName, none.mods], [null, null, []]);
  });

  test("profiles can't use a disabled or unknown server, and bad player names are refused", async () => {
    const { body: s } = await addServer();
    await api(admin, "PATCH", `/api/admin/servers/${s.id}`, { enabled: false });
    assert.equal((await api(alice, "POST", "/api/sets", { name: "x", serverId: s.id, ...EMPTY })).status, 400);
    assert.equal((await api(alice, "POST", "/api/sets", { name: "x", serverId: "00000000-0000-0000-0000-000000000000", ...EMPTY })).status, 400);
    assert.equal((await api(alice, "POST", "/api/sets", { name: "x", playerName: "a".repeat(61), ...EMPTY })).status, 400);
    assert.equal((await api(alice, "POST", "/api/sets", { name: "x", playerName: "a\nb", ...EMPTY })).status, 400);
  });

  test("authorization: Bob can't read or change Alice's profile, even knowing the server", async () => {
    const { body: s } = await addServer();
    const p = await (await api(alice, "POST", "/api/sets", { name: "Nate", serverId: s.id, playerName: "Nate", ...EMPTY })).json();
    assert.equal((await api(bob, "GET", `/api/sets/${p.id}`)).status, 404);
    assert.equal((await api(bob, "PUT", `/api/sets/${p.id}`, { version: p.version, playerName: "Bob", ...EMPTY })).status, 404);
    assert.deepEqual(await (await api(bob, "GET", "/api/sets")).json(), []);
  });

  test("removing a server leaves its profiles working without one", async () => {
    const { body: s } = await addServer();
    const p = await (await api(alice, "POST", "/api/sets", { name: "Nate", serverId: s.id, ...EMPTY })).json();
    assert.equal((await api(admin, "DELETE", `/api/admin/servers/${s.id}`)).status, 204);
    const read = await (await api(alice, "GET", `/api/sets/${p.id}`)).json();
    assert.deepEqual([read.server, read.mods], [null, [m2, m1]]);
  });

  test("profile settings: marketplace, seller names and own economy settings, private to the profile's owner", async () => {
    const { body: s } = await addServer();
    const p = await (await api(alice, "POST", "/api/sets", { name: "Nate", serverId: s.id, playerName: "Nate", ...EMPTY })).json();
    assert.deepEqual([p.marketplaceId, p.sellerNames, p.economy], [null, [], null], "the server's marketplace until one is chosen");
    const r = await api(alice, "PATCH", `/api/sets/${p.id}/settings`, { marketplaceId: market, sellerNames: ["Nate", " Shop ", "nate"], economy: { SellValuePercent: 200 } });
    assert.equal(r.status, 200);
    const got = await r.json();
    assert.deepEqual([got.marketplaceId, got.sellerNames, got.economy], [market, ["Nate", "Shop"], { SellValuePercent: 200 }]);
    assert.equal(got.version, p.version, "settings don't bump the contents' version");
    const again = await (await api(alice, "PATCH", `/api/sets/${p.id}/settings`, { marketplaceId: null, economy: null, name: "Nate on OneLife" })).json();
    assert.deepEqual([again.marketplaceId, again.economy, again.name, again.sellerNames], [null, null, "Nate on OneLife", ["Nate", "Shop"]]);
    for (const bad of [{}, { marketplaceId: "x" }, { marketplaceId: "00000000-0000-0000-0000-000000000000" }, { sellerNames: "Nate" },
      { economy: { HubX: 1 } }, { name: "" }, { serverId: "00000000-0000-0000-0000-000000000000" }]) {
      assert.equal((await api(alice, "PATCH", `/api/sets/${p.id}/settings`, bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await api(bob, "PATCH", `/api/sets/${p.id}/settings`, { sellerNames: ["Bob"] })).status, 404, "Bob can't change Alice's profile");
    assert.equal((await api(null, "PATCH", `/api/sets/${p.id}/settings`, { sellerNames: ["X"] })).status, 401);
    assert.deepEqual((await (await api(alice, "GET", `/api/sets/${p.id}`)).json()).sellerNames, ["Nate", "Shop"]);
  });
});
