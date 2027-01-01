// Stockroom teams: the owner invites with a link, members join with their own profile, each member's characters
// stay theirs and separate, and teammates (only teammates) can read them. Row-level security does the deciding.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { startHarness } from "./helpers.js";

let h, pool, api, login;
before(async () => { h = await startHarness(); ({ pool, api, login } = h); });
after(() => h.stop());

const EMPTY = { overrides: {}, definitions: {} };
const character = (name, items) => ({
  identity: `onelifepz.com:16261|world1|${name}`, label: `${name} on onelifepz.com`, sequence: 1,
  houses: [{ name: `${name}'s place`, containers: 3 }], items,
});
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

  test("the owner makes a team, invites; a member joins with their own profile; totals are each member's own", async () => {
    await importFor(alice, aliceSet, character("Alice", { "Base.Axe": 2, "Base.Nails": 100 }), character("Alt", { "Base.Nails": 5 }));
    await importFor(bob, bobSet, character("Bob", { "Base.Nails": 50, "Base.Plank": 10 }));
    const team = await makeTeam();
    assert.deepEqual([team.name, team.role, team.members, team.setId, team.owner.name], ["Vault Boys", "owner", 1, aliceSet, "Alice"]);

    const link = await inviteLink(team);
    assert.match(link, /\/stockroom#join=[A-Za-z0-9_-]{32}$/);
    const preview = await json(await api(bob, "POST", "/api/stockroom/teams/invite", { token: tokenOf(link) }));
    assert.equal(preview.status, 200);
    assert.deepEqual([preview.body.team.name, preview.body.team.members, preview.body.member], ["Vault Boys", 1, false]);

    const joined = await json(await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(link), set: bobSet }));
    assert.equal(joined.status, 201);
    assert.deepEqual([joined.body.team.role, joined.body.team.members], ["member", 2]);
    assert.equal((await json(await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(link), set: bobSet }))).status, 409);

    for (const who of [alice, bob]) {
      const { body } = await json(await api(who, "GET", `/api/stockroom/teams/${team.id}`));
      assert.deepEqual(body.members.map(m => [m.name, m.role]), [["Alice", "owner"], ["bob", "member"]]);
      assert.equal(body.characters.length, 3, "every character separately");
      const byMember = Object.fromEntries(body.members.map(m => [m.id, m.name]));
      assert.deepEqual(body.characters.map(c => `${byMember[c.memberId]}:${c.label}`).sort(),
        ["Alice:Alice on onelifepz.com", "Alice:Alt on onelifepz.com", "bob:Bob on onelifepz.com"]);
    }
    // A member's own Stockroom is still only theirs; an import updates only their character.
    assert.equal((await json(await api(bob, "GET", "/api/stockroom"))).body.characters.length, 1);
    await importFor(bob, bobSet, character("Bob", { "Base.Nails": 60 }));
    const after = (await json(await api(alice, "GET", `/api/stockroom/teams/${team.id}`))).body.characters;
    assert.deepEqual(after.find(c => c.label.startsWith("Bob")).items, { "Base.Nails": 60 });
    assert.deepEqual(after.find(c => c.label.startsWith("Alice")).items, { "Base.Axe": 2, "Base.Nails": 100 });

    // The owner sees which link they joined with.
    const inv = (await json(await api(alice, "GET", `/api/stockroom/teams/${team.id}/invites`))).body.invites;
    assert.deepEqual(inv.map(i => i.joined), [1]);
  });

  test("someone outside the team can't see it, its characters or its invites, or change anything", async () => {
    await importFor(alice, aliceSet, character("Alice", { "Base.Axe": 2 }));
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
    // Teammates can read but not change or delete each other's characters, or their history.
    const aliceChar = (await json(await api(alice, "GET", "/api/stockroom"))).body.characters[0];
    assert.equal((await api(bob, "DELETE", `/api/stockroom/${aliceChar.id}`)).status, 404);
    assert.equal((await api(bob, "GET", `/api/stockroom/${aliceChar.id}/history`)).status, 404);
    assert.deepEqual((await json(await api(bob, "GET", "/api/stockroom"))).body.characters, []);
    // Members can't manage the team.
    assert.equal((await api(bob, "PATCH", `/api/stockroom/teams/${team.id}`, { name: "Bob's" })).status, 403);
    assert.equal((await api(bob, "POST", `/api/stockroom/teams/${team.id}/invites`, {})).status, 403);
    assert.equal((await api(bob, "DELETE", `/api/stockroom/teams/${team.id}`)).status, 403);
    // Without app.user_id set, row-level security shows nothing.
    for (const t of ["stockroom_teams", "stockroom_team_members", "stockroom_team_access", "stockroom_team_invites"]) {
      assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n, 0, t);
    }
  });

  test("leaving, being removed and ending the team stop the sharing; everyone keeps their own characters", async () => {
    await importFor(bob, bobSet, character("Bob", { "Base.Plank": 10 }));
    await importFor(carol, carolSet, character("Carol", { "Base.Saw": 1 }));
    const team = await makeTeam();
    const link = await inviteLink(team);
    await api(bob, "POST", "/api/stockroom/teams/join", { token: tokenOf(link), set: bobSet });
    await api(carol, "POST", "/api/stockroom/teams/join", { token: tokenOf(link), set: carolSet });
    const members = async () => (await json(await api(alice, "GET", `/api/stockroom/teams/${team.id}`))).body;
    let b = await members();
    assert.equal(b.characters.length, 2);
    const id = name => b.members.find(m => m.name === name).id;

    // Bob can't remove Carol; Bob leaves; the owner can't leave.
    assert.equal((await api(bob, "DELETE", `/api/stockroom/teams/${team.id}/members/${id("Nate")}`)).status, 403);
    assert.equal((await api(bob, "DELETE", `/api/stockroom/teams/${team.id}/members/${id("bob")}`)).status, 204);
    assert.equal((await api(alice, "DELETE", `/api/stockroom/teams/${team.id}/members/${id("Alice")}`)).status, 400);
    b = await members();
    assert.deepEqual(b.characters.map(c => c.label), ["Carol on onelifepz.com"]);
    assert.equal((await api(bob, "GET", `/api/stockroom/teams/${team.id}`)).status, 404);
    // The owner removes Carol.
    assert.equal((await api(alice, "DELETE", `/api/stockroom/teams/${team.id}/members/${id("Nate")}`)).status, 204);
    b = await members();
    assert.deepEqual([b.members.length, b.characters.length], [1, 0]);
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
