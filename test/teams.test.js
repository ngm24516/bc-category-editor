// Stockroom teams: the owner invites with a link, members join with their own profile, and the team tracks
// safehouses: any member's import updates a safehouse unless the team has a newer scan, and a base shared by two
// members is counted once. Members' own characters stay private. Row-level security does the deciding.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { startHarness } from "./helpers.js";

let h, pool, api, login;
before(async () => { h = await startHarness(); ({ pool, api, login } = h); });
after(() => h.stop());

const EMPTY = { overrides: {}, definitions: {} };
// A save with its safehouses: [plotKey, title, time, items].
const character = (name, ...houses) => {
  const items = {};
  for (const [, , , it] of houses) for (const [ft, n] of Object.entries(it)) items[ft] = (items[ft] || 0) + n;
  return { identity: `198.27.75.78:16261:OneLife|Muldraugh|${name}`, label: `${name} on OneLife`, sequence: 1, items,
    houses: houses.map(([key, title, time, it]) => ({ key, name: title, containers: 3, time, items: it })) };
};
const BASE = "plot:alice:10500:9400:30:20", FARM = "plot:bob:11000:9000:40:40", SHACK = "plot:carol:9000:9000:10:10";
const json = async r => { const body = r.status === 204 ? null : await r.json(); return { status: r.status, body }; };
const tokenOf = link => new URL(link).hash.replace("#join=", "");

describe("stockroom teams", () => {
  let alice, bob, carol, aliceSet, bobSet, carolSet;
  const profile = async (who, name, extra = {}) => (await (await api(who, "POST", "/api/sets", { name, ...EMPTY, ...extra })).json()).id;
  const importFor = (who, set, ...chars) => api(who, "PUT", "/api/stockroom", { set, characters: chars });
  const makeTeam = async (name = "Vault Boys") => (await json(await api(alice, "POST", "/api/stockroom/teams", { set: aliceSet, name }))).body.team;
  const inviteLink = async team => (await json(await api(alice, "POST", `/api/stockroom/teams/${team.id}/invites`, {}))).body.link;

  beforeEach(async () => {
    await h.resetDb();
    alice = await login("code-alice"); bob = await login("code-bob"); carol = await login("code-admin");
    aliceSet = await profile(alice, "Alice main"); bobSet = await profile(bob, "Bob main"); carolSet = await profile(carol, "Carol main");
  });

  test("signed out can't use teams", async () => {
    assert.equal((await api(null, "GET", "/api/stockroom/teams")).status, 401);
    assert.equal((await api(null, "POST", "/api/stockroom/teams/join", { token: "x".repeat(32), set: aliceSet })).status, 401);
  });

  test("the owner makes a team, invites; members share safehouses; the newest scan wins; each is counted once", async () => {
    await importFor(alice, aliceSet, character("Alice", [BASE, "Vault", 100, { "Base.Axe": 2, "Base.Nails": 100 }]));
    const team = await makeTeam();
    assert.deepEqual([team.name, team.role, team.members, team.setId, team.owner.name], ["Vault Boys", "owner", 1, aliceSet, "Alice"]);
    const houses = async (who = alice) => (await json(await api(who, "GET", `/api/stockroom/teams/${team.id}`))).body.houses;
    assert.deepEqual((await houses()).map(h => [h.title, h.owner, h.updatedBy, h.items]), [["Vault", "alice", "Alice", { "Base.Axe": 2, "Base.Nails": 100 }]],
      "making the team shares the owner's safehouses");

    const link = await inviteLink(team);
    assert.match(link, /\/stockroom#join=[A-Za-z0-9_-]{32}$/);
    const preview = await json(await api(bob, "POST", "/api/stockroom/teams/invite", { token: tokenOf(link) }));
    assert.equal(preview.status, 200);
    assert.deepEqual([preview.body.team.name, preview.body.team.members, preview.body.member], ["Vault Boys", 1, false]);
    const joined = await json(await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(link), set: bobSet }));
    assert.equal(joined.status, 201);
    assert.deepEqual([joined.body.team.role, joined.body.team.members], ["member", 2]);
    assert.equal((await json(await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(link), set: bobSet }))).status, 409);

    // Bob lives at the Vault too (same key: the safehouse's owner, not who scanned it) and has his own farm.
    const r = await json(await importFor(bob, bobSet, character("Bob", [BASE, "Vault", 150, { "Base.Axe": 1 }], [FARM, "Farm", 150, { "Base.Plank": 10 }])));
    assert.deepEqual([r.body.team.name, r.body.team.updated, r.body.team.older], ["Vault Boys", 2, 0]);
    let hs = await houses(bob);
    assert.deepEqual(hs.map(h => [h.title, h.updatedBy, h.items]).sort(),
      [["Farm", "bob", { "Base.Plank": 10 }], ["Vault", "bob", { "Base.Axe": 1 }]], "the Vault is one safehouse, now Bob's newer scan");
    // Alice imports her older save again: the team keeps Bob's newer scan of the Vault.
    const old = await json(await importFor(alice, aliceSet, character("Alice", [BASE, "Vault", 100, { "Base.Axe": 9 }])));
    assert.deepEqual([old.body.team.updated, old.body.team.older], [0, 1]);
    assert.deepEqual((await houses()).find(h => h.title === "Vault").items, { "Base.Axe": 1 });
    // A newer scan from her wins.
    await importFor(alice, aliceSet, character("Alice", [BASE, "Vault", 200, { "Base.Axe": 3 }]));
    hs = await houses();
    assert.deepEqual(hs.map(h => [h.title, h.updatedBy, h.mine]).sort(), [["Farm", "bob", false], ["Vault", "Alice", true]]);
    const { body } = await json(await api(alice, "GET", `/api/stockroom/teams/${team.id}`));
    assert.deepEqual(body.members.map(m => [m.name, m.role, m.houses]), [["Alice", "owner", 1], ["bob", "member", 1]]);

    // Their own Stockrooms are still only theirs, with each safehouse's counts kept.
    const bobs = (await json(await api(bob, "GET", "/api/stockroom"))).body.characters;
    assert.equal(bobs.length, 1);
    assert.deepEqual(bobs[0].houses.map(h => [h.key, h.name, h.time, h.items]),
      [[BASE, "Vault", 150, { "Base.Axe": 1 }], [FARM, "Farm", 150, { "Base.Plank": 10 }]]);
    // The owner sees which link they joined with.
    const inv = (await json(await api(alice, "GET", `/api/stockroom/teams/${team.id}/invites`))).body.invites;
    assert.deepEqual(inv.map(i => i.joined), [1]);
  });

  test("safehouses: removed by the owner or whoever imported the scan; an import outside the team changes nothing", async () => {
    const team = await makeTeam();
    await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(await inviteLink(team)), set: bobSet });
    await api(carol, "POST", "/api/stockroom/teams/join", { token: tokenOf(await inviteLink(team)), set: carolSet });
    await importFor(bob, bobSet, character("Bob", [FARM, "Farm", 5, { "Base.Plank": 1 }]));
    await importFor(carol, carolSet, character("Carol", [SHACK, "Shack", 5, { "Base.Saw": 1 }]));
    // On another profile (not in the team), Bob's import stays his own.
    const other = await profile(bob, "Bob alt");
    const r = await json(await importFor(bob, other, character("Bob2", [BASE, "Vault", 9, { "Base.Axe": 1 }])));
    assert.equal(r.body.team, undefined);
    const get = async () => (await json(await api(alice, "GET", `/api/stockroom/teams/${team.id}`))).body.houses;
    const id = async title => (await get()).find(h => h.title === title).id;
    assert.deepEqual((await get()).map(h => h.title), ["Farm", "Shack"]);
    assert.equal((await api(carol, "DELETE", `/api/stockroom/teams/${team.id}/houses/${await id("Farm")}`)).status, 403);
    assert.equal((await api(carol, "DELETE", `/api/stockroom/teams/${team.id}/houses/${await id("Shack")}`)).status, 204);
    assert.equal((await api(alice, "DELETE", `/api/stockroom/teams/${team.id}/houses/${await id("Farm")}`)).status, 204);
    assert.deepEqual(await get(), []);
    assert.equal((await api(alice, "DELETE", `/api/stockroom/teams/${team.id}/houses/nope`)).status, 404);
    // Saves imported before teams: a character with one safehouse still counts (its totals are that safehouse's).
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.user_id', (SELECT id::text FROM users WHERE username = 'bob'), true)");
      await c.query(`UPDATE stockroom_characters SET houses = '[{"name":"${FARM}","containers":4}]'::jsonb WHERE set_id = $1`, [bobSet]);
      await c.query("COMMIT");
    } finally { c.release(); }
    await api(bob, "DELETE", `/api/stockroom/teams/${team.id}/members/${(await json(await api(bob, "GET", `/api/stockroom/teams/${team.id}`))).body.members.find(m => m.you).id}`);
    await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(await inviteLink(team)), set: bobSet });
    assert.deepEqual((await get()).map(h => [h.title, h.owner, h.scannedAt, h.items]), [["Safehouse", "bob", null, { "Base.Plank": 1 }]]);
  });

  test("someone outside the team can't see it, its safehouses or its invites; teammates can't see each other's characters", async () => {
    await importFor(alice, aliceSet, character("Alice", [BASE, "Vault", 1, { "Base.Axe": 2 }]));
    const team = await makeTeam();
    const link = await inviteLink(team);
    await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(link), set: bobSet });
    const { body: { members } } = await json(await api(alice, "GET", `/api/stockroom/teams/${team.id}`));
    const bobMember = members.find(m => m.role === "member");

    assert.deepEqual((await json(await api(carol, "GET", "/api/stockroom/teams"))).body.teams, []);
    for (const [method, path, body] of [
      ["GET", `/api/stockroom/teams/${team.id}`], ["PATCH", `/api/stockroom/teams/${team.id}`, { name: "Mine" }],
      ["DELETE", `/api/stockroom/teams/${team.id}`], ["GET", `/api/stockroom/teams/${team.id}/invites`],
      ["POST", `/api/stockroom/teams/${team.id}/invites`, {}], ["DELETE", `/api/stockroom/teams/${team.id}/members/${bobMember.id}`],
    ]) assert.equal((await api(carol, method, path, body)).status, 404, `${method} ${path}`);
    // Her own Stockroom doesn't show Alice's characters either.
    assert.deepEqual((await json(await api(carol, "GET", "/api/stockroom"))).body.characters, []);
    // Teammates see the team's safehouses, not each other's characters or history.
    const aliceChar = (await json(await api(alice, "GET", "/api/stockroom"))).body.characters[0];
    assert.equal((await api(bob, "DELETE", `/api/stockroom/${aliceChar.id}`)).status, 404);
    assert.equal((await api(bob, "GET", `/api/stockroom/${aliceChar.id}/history`)).status, 404);
    assert.deepEqual((await json(await api(bob, "GET", "/api/stockroom"))).body.characters, []);
    if (h.rlsEnforced) {   // and not through row-level security either (migration 022 took that policy away)
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT set_config('app.user_id', (SELECT id::text FROM users WHERE username = 'bob'), true)");
        assert.equal((await c.query("SELECT count(*)::int AS n FROM stockroom_characters")).rows[0].n, 0);
        await c.query("ROLLBACK");
      } finally { c.release(); }
    }
    // Members can't manage the team.
    assert.equal((await api(bob, "PATCH", `/api/stockroom/teams/${team.id}`, { name: "Bob's" })).status, 403);
    assert.equal((await api(bob, "POST", `/api/stockroom/teams/${team.id}/invites`, {})).status, 403);
    assert.equal((await api(bob, "DELETE", `/api/stockroom/teams/${team.id}`)).status, 403);
    // Without app.user_id set, row-level security shows nothing.
    assert.equal((await api(carol, "DELETE", `/api/stockroom/teams/${team.id}/houses/${(await json(await api(alice, "GET", `/api/stockroom/teams/${team.id}`))).body.houses[0].id}`)).status, 404);
    if (h.rlsEnforced) for (const t of ["stockroom_teams", "stockroom_team_members", "stockroom_team_access", "stockroom_team_invites", "stockroom_team_houses"]) {
      assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n, 0, t);
    }
  });

  test("leaving and being removed stop a member's access (their safehouses stay the team's); ending the team", async () => {
    await importFor(bob, bobSet, character("Bob", [FARM, "Farm", 1, { "Base.Plank": 10 }]));
    await importFor(carol, carolSet, character("Carol", [SHACK, "Shack", 1, { "Base.Saw": 1 }]));
    const team = await makeTeam();
    const link = await inviteLink(team);
    await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(link), set: bobSet });
    await api(carol, "POST", "/api/stockroom/teams/join", { token: tokenOf(link), set: carolSet });
    const members = async () => (await json(await api(alice, "GET", `/api/stockroom/teams/${team.id}`))).body;
    let b = await members();
    assert.equal(b.houses.length, 2);
    const id = name => b.members.find(m => m.name === name).id;

    // Bob can't remove Carol; Bob leaves; the owner can't leave.
    assert.equal((await api(bob, "DELETE", `/api/stockroom/teams/${team.id}/members/${id("Nate")}`)).status, 403);
    assert.equal((await api(bob, "DELETE", `/api/stockroom/teams/${team.id}/members/${id("bob")}`)).status, 204);
    assert.equal((await api(alice, "DELETE", `/api/stockroom/teams/${team.id}/members/${id("Alice")}`)).status, 400);
    b = await members();
    assert.deepEqual([b.members.length, b.houses.length], [2, 2]);
    assert.equal((await api(bob, "GET", `/api/stockroom/teams/${team.id}`)).status, 404);
    // Bob's later imports don't reach the team any more.
    assert.equal((await json(await importFor(bob, bobSet, character("Bob", [FARM, "Farm", 9, { "Base.Plank": 99 }])))).body.team, undefined);
    assert.deepEqual((await members()).houses.find(h => h.title === "Farm").items, { "Base.Plank": 10 });
    // The owner removes Carol.
    assert.equal((await api(alice, "DELETE", `/api/stockroom/teams/${team.id}/members/${id("Nate")}`)).status, 204);
    b = await members();
    assert.equal(b.members.length, 1);
    assert.equal((await json(await api(carol, "GET", "/api/stockroom"))).body.characters.length, 1);

    // Deleting a member's profile takes them out too.
    const link2 = await inviteLink(team);
    await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(link2), set: bobSet });
    assert.equal((await members()).members.length, 2);
    assert.equal((await api(bob, "DELETE", `/api/sets/${bobSet}`)).status, 204);
    assert.equal((await members()).members.length, 1);

    assert.equal((await api(alice, "DELETE", `/api/stockroom/teams/${team.id}`)).status, 204);
    assert.deepEqual((await json(await api(alice, "GET", "/api/stockroom/teams"))).body.teams, []);
    assert.equal((await json(await api(carol, "GET", "/api/stockroom"))).body.characters.length, 1);
  });

  test("invite links: turned off or expired ones don't work; bad tokens are refused", async () => {
    const team = await makeTeam();
    const r = await json(await api(alice, "POST", `/api/stockroom/teams/${team.id}/invites`, { days: 1 }));
    assert.equal(r.status, 201);
    assert.equal((await api(alice, "DELETE", `/api/stockroom/teams/${team.id}/invites/${r.body.invite.id}`)).status, 204);
    assert.equal((await api(bob, "POST", "/api/stockroom/teams/invite", { token: tokenOf(r.body.link) })).status, 404);
    assert.equal((await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(r.body.link), set: bobSet })).status, 404);

    const link = await inviteLink(team);
    const c = await pool.connect();
    try {   // expire it (as Alice, through row-level security)
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.user_id', (SELECT id::text FROM users WHERE username = 'alice'), true)");
      await c.query("UPDATE stockroom_team_invites SET expires_at = now() - interval '1 minute', created_at = now() - interval '2 days'");
      await c.query("COMMIT");
    } finally { c.release(); }
    assert.equal((await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(link), set: bobSet })).status, 404);
    assert.deepEqual((await json(await api(alice, "GET", `/api/stockroom/teams/${team.id}/invites`))).body.invites, []);

    for (const token of [undefined, "", "short", "x".repeat(32), 5]) {
      const x = await api(bob, "POST", "/api/stockroom/teams/invite", { token });
      assert.equal(x.status, 404, String(token));
      assert.ok((await x.json()).message);
    }
    for (const days of [0, 31, 1.5, "7"]) {
      assert.equal((await api(alice, "POST", `/api/stockroom/teams/${team.id}/invites`, { days })).status, 400, String(days));
    }
  });

  test("joining needs your own free profile on the team's server", async () => {
    const team = await makeTeam();
    const link = await inviteLink(team);
    // Someone else's profile, nonsense, or a profile already in a team.
    for (const set of [aliceSet, "nope", undefined]) {
      assert.equal((await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(link), set })).status, 400, String(set));
    }
    assert.equal((await api(alice, "POST", "/api/stockroom/teams", { set: aliceSet })).status, 409, "a profile is in one team at most");
    assert.equal((await api(bob, "POST", "/api/stockroom/teams", { set: aliceSet })).status, 400);
    assert.equal((await api(alice, "POST", "/api/stockroom/teams", { set: aliceSet, name: "x".repeat(81) })).status, 400);

    // A team on a server takes only profiles on that server.
    const admin = carol;
    const server = (await json(await api(admin, "POST", "/api/admin/servers", { name: "OneLife", services: ["stockroom"], mods: [] }))).body;
    const aliceOL = await profile(alice, "Alice @ OneLife", { serverId: server.id });
    const olTeam = (await json(await api(alice, "POST", "/api/stockroom/teams", { set: aliceOL }))).body.team;
    assert.deepEqual([olTeam.name, olTeam.server.name], ["Alice @ OneLife", "OneLife"]);
    const olLink = await inviteLink(olTeam);
    assert.equal((await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(olLink), set: bobSet })).status, 400);
    const bobOL = await profile(bob, "Bob @ OneLife", { serverId: server.id });
    assert.equal((await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(olLink), set: bobOL })).status, 201);
    const mine = (await json(await api(bob, "GET", "/api/stockroom/teams"))).body.teams;
    assert.deepEqual(mine.map(t => [t.name, t.role, t.setId]), [["Alice @ OneLife", "member", bobOL]]);
  });
});
