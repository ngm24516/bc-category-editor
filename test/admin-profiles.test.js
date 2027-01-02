// Admins giving a user a copy of one of their own profiles: POST /api/admin/users/:id/profiles.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { startHarness } from "./helpers.js";

let h, pool, api, login;
before(async () => { h = await startHarness(); ({ pool, api, login } = h); });
after(() => h.stop());

const json = async r => ({ status: r.status, body: await r.json() });

describe("admin: give a user a profile", () => {
  let admin, alice, bob, aliceId, bobId, starter;
  beforeEach(async () => {
    await h.resetDb();
    admin = await login("code-admin"); alice = await login("code-alice"); bob = await login("code-bob");
    ({ rows: [{ id: aliceId }] } = await pool.query("SELECT id FROM users WHERE username = 'alice'"));
    ({ rows: [{ id: bobId }] } = await pool.query("SELECT id FROM users WHERE username = 'bob'"));
    starter = (await json(await api(admin, "POST", "/api/sets", {
      name: "VZ_Starter", blacklist: "Lore,Junk", playerName: "Reginherus",
      overrides: { "Base.Axe": "BC_Custom_VZ_Starter", "Base.Saw": "BC_Custom_VZ_Starter" },
      definitions: { BC_Custom_VZ_Starter: "VZ Starter" },
    }))).body;
    await api(admin, "PATCH", `/api/sets/${starter.id}/settings`, { sellerNames: ["NateAlt"], economy: { SellValuePercent: 200 } });
    assert.deepEqual((await json(await api(admin, "GET", `/api/sets/${starter.id}`))).body.economy, { SellValuePercent: 200 });
  });

  test("the user gets a copy; the admin's personal settings stay behind; editing one doesn't change the other", async () => {
    const r = await json(await api(admin, "POST", `/api/admin/users/${aliceId}/profiles`, { set: starter.id }));
    assert.equal(r.status, 201);
    assert.deepEqual([r.body.profile.name, r.body.user.displayName], ["VZ_Starter", "Alice"]);
    const mine = (await json(await api(alice, "GET", "/api/sets"))).body;
    assert.deepEqual(mine.map(s => s.name), ["VZ_Starter"]);
    const copy = (await json(await api(alice, "GET", `/api/sets/${mine[0].id}`))).body;
    assert.deepEqual(copy.overrides, { "Base.Axe": "BC_Custom_VZ_Starter", "Base.Saw": "BC_Custom_VZ_Starter" });
    assert.deepEqual(copy.definitions, { BC_Custom_VZ_Starter: "VZ Starter" });
    assert.equal(copy.blacklist, "Lore,Junk");
    assert.deepEqual(copy.economy, { SellValuePercent: 200 });
    assert.equal(copy.playerName, null, "the player name is the admin's own");
    assert.deepEqual(copy.sellerNames ?? [], [], "so are their other seller names");
    assert.notEqual(copy.id, starter.id);
    // Another name; and the same name twice is refused with a message.
    assert.equal((await api(admin, "POST", `/api/admin/users/${aliceId}/profiles`, { set: starter.id, name: "Starter 2" })).status, 201);
    const again = await json(await api(admin, "POST", `/api/admin/users/${aliceId}/profiles`, { set: starter.id }));
    assert.equal(again.status, 409);
    assert.match(again.body.message, /already has a profile with that name/);
    // The copy is Alice's: she can change it, and the admin's stays as it was.
    await api(alice, "PUT", `/api/sets/${copy.id}`, { name: "Mine now", overrides: {}, definitions: {}, version: copy.version });
    assert.equal(Object.keys((await json(await api(admin, "GET", `/api/sets/${starter.id}`))).body.overrides).length, 2);
  });

  test("only admins; only from their own profiles; to a real user; bad input refused", async () => {
    assert.equal((await api(null, "POST", `/api/admin/users/${aliceId}/profiles`, { set: starter.id })).status, 401);
    assert.equal((await api(alice, "POST", `/api/admin/users/${bobId}/profiles`, { set: starter.id })).status, 403);
    // An admin can't copy someone else's profile: they can't read it.
    const bobs = (await json(await api(bob, "POST", "/api/sets", { name: "Bob private", overrides: { "Base.Axe": "X" }, definitions: {} }))).body;
    const r = await json(await api(admin, "POST", `/api/admin/users/${aliceId}/profiles`, { set: bobs.id }));
    assert.equal(r.status, 400);
    assert.deepEqual((await json(await api(alice, "GET", "/api/sets"))).body, []);
    for (const [path, body, status] of [
      [`/api/admin/users/${aliceId}/profiles`, { set: "nope" }, 400],
      [`/api/admin/users/${aliceId}/profiles`, {}, 400],
      [`/api/admin/users/${aliceId}/profiles`, { set: starter.id, name: "" }, 400],
      [`/api/admin/users/${aliceId}/profiles`, { set: starter.id, name: "x".repeat(81) }, 400],
      ["/api/admin/users/00000000-0000-0000-0000-000000000000/profiles", { set: starter.id }, 404],
      ["/api/admin/users/nope/profiles", { set: starter.id }, 404],
    ]) assert.equal((await api(admin, "POST", path, body)).status, status, JSON.stringify(body));
  });
});
