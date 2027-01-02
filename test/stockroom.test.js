// Stockroom inventories: signed-in only, each user sees and changes only their own characters (RLS).
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { startHarness } from "./helpers.js";

let h, pool, api, login;
before(async () => { h = await startHarness(); ({ pool, api, login } = h); });
after(() => h.stop());

const character = (over = {}) => ({
  identity: "onelifepz.com:16261|world1|Nate", label: "Nate on onelifepz.com", sequence: 42,
  houses: [{ name: "Riverside", containers: 12 }], items: { "Base.Axe": 2, "Base.Nails": 150 }, ...over,
});

describe("stockroom", () => {
  let alice, bob;
  beforeEach(async () => { await h.resetDb(); alice = await login("code-alice"); bob = await login("code-bob"); });

  test("signed out can't read or write", async () => {
    assert.equal((await api(null, "GET", "/api/stockroom")).status, 401);
    assert.equal((await api(null, "PUT", "/api/stockroom", { characters: [character()] })).status, 401);
  });

  test("starts empty; an import is kept; importing the same character again replaces it", async () => {
    assert.deepEqual(await (await api(alice, "GET", "/api/stockroom")).json(), { characters: [] });
    const r = await api(alice, "PUT", "/api/stockroom", { characters: [character()] });
    assert.equal(r.status, 200);
    await api(alice, "PUT", "/api/stockroom", { characters: [character({ sequence: 43, items: { "Base.Axe": 3 } })] });
    const { characters } = await (await api(alice, "GET", "/api/stockroom")).json();
    assert.equal(characters.length, 1);
    assert.deepEqual([characters[0].sequence, characters[0].items, characters[0].houses], [43, { "Base.Axe": 3 }, [{ name: "Riverside", containers: 12 }]]);
  });

  test("another user can't see, replace or delete it", async () => {
    const { characters: [mine] } = await (await api(alice, "PUT", "/api/stockroom", { characters: [character()] })).json();
    assert.deepEqual((await (await api(bob, "GET", "/api/stockroom")).json()).characters, []);
    assert.equal((await api(bob, "DELETE", `/api/stockroom/${mine.id}`)).status, 404);
    // Bob importing the same identity makes his own copy; Alice's is untouched.
    await api(bob, "PUT", "/api/stockroom", { characters: [character({ items: { "Base.Plank": 1 } })] });
    assert.deepEqual((await (await api(alice, "GET", "/api/stockroom")).json()).characters[0].items, { "Base.Axe": 2, "Base.Nails": 150 });
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM stockroom_characters");
    assert.equal(rows[0].n, 0, "without app.user_id set, row-level security shows nothing");
    assert.equal((await api(alice, "DELETE", `/api/stockroom/${mine.id}`)).status, 204);
    assert.deepEqual((await (await api(alice, "GET", "/api/stockroom")).json()).characters, []);
  });

  test("bad input is refused with a message", async () => {
    for (const bad of [
      { characters: [] }, { characters: "x" },
      { characters: [character({ identity: "" })] },
      { characters: [character({ items: { "not an item": 1 } })] },
      { characters: [character({ items: { "Base.Axe": 0 } })] },
      { characters: [character({ items: { "Base.Axe": 1.5 } })] },
      { characters: [character({ items: [] })] },
      { characters: [character({ houses: [{ key: "not a plot", items: {} }] })] },
      { characters: [character({ houses: [{ key: "plot:a:1:2:3:4", items: { "Base.Axe": -1 } }] })] },
      { characters: [character({ houses: "x" })] },
    ]) {
      const r = await api(alice, "PUT", "/api/stockroom", bad);
      assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 80));
      assert.ok((await r.json()).message);
    }
    assert.equal((await api(alice, "DELETE", "/api/stockroom/nope")).status, 404);
  });

  test("the /stockroom page is served", async () => {
    const r = await api(null, "GET", "/stockroom");
    assert.equal(r.status, 200);
    assert.match(await r.text(), /<h1>Stockroom<\/h1>/);
  });

  test("at most 20 characters per user", async () => {
    const many = Array.from({ length: 21 }, (_, i) => character({ identity: `s|w|c${i}`, label: `c${i}` }));
    assert.equal((await api(alice, "PUT", "/api/stockroom", { characters: many })).status, 400);
    assert.equal((await api(alice, "PUT", "/api/stockroom", { characters: many.slice(0, 20) })).status, 200);
    assert.equal((await api(alice, "PUT", "/api/stockroom", { characters: [character({ identity: "s|w|new" })] })).status, 400);
  });

  const EMPTY = { overrides: {}, definitions: {} };
  const profile = async (who, name) => (await (await api(who, "POST", "/api/sets", { name, ...EMPTY })).json()).id;

  test("an import is tied to a profile; each profile sees its own characters", async () => {
    const p1 = await profile(alice, "Nate on OneLife"), p2 = await profile(alice, "Alt");
    await api(alice, "PUT", "/api/stockroom", { set: p1, characters: [character()] });
    await api(alice, "PUT", "/api/stockroom", { set: p2, characters: [character({ identity: "x|y|Alt", label: "Alt" })] });
    const one = await (await api(alice, "GET", `/api/stockroom?set=${p1}`)).json();
    assert.deepEqual(one.characters.map(c => [c.label, c.setId]), [["Nate on onelifepz.com", p1]]);
    assert.equal((await (await api(alice, "GET", "/api/stockroom")).json()).characters.length, 2, "all without ?set");
    // Bob can't import into or read Alice's profile.
    const bobProfile = await profile(bob, "Bob");
    assert.equal((await api(bob, "PUT", "/api/stockroom", { set: p1, characters: [character()] })).status, 400);
    assert.equal((await api(bob, "GET", `/api/stockroom?set=${p1}`)).status, 400);
    assert.deepEqual((await (await api(bob, "GET", `/api/stockroom?set=${bobProfile}`)).json()).characters, []);
  });

  test("each import that changed the inventory is kept, and the history says what changed", async () => {
    const p = await profile(alice, "Nate");
    const put = items => api(alice, "PUT", "/api/stockroom", { set: p, characters: [character({ items })] });
    const [c] = (await (await put({ "Base.Axe": 2, "Base.Nails": 150 })).json()).characters;
    assert.equal(c.imports, 1);
    await put({ "Base.Axe": 2, "Base.Nails": 150 });                    // unchanged: no new snapshot
    const second = (await (await put({ "Base.Axe": 3, "Base.Saw": 1 })).json()).characters[0];
    assert.equal(second.imports, 2);
    const h1 = await (await api(alice, "GET", `/api/stockroom/${c.id}/history`)).json();
    assert.deepEqual(h1.snapshots.map(s => [s.kinds, s.total]), [[2, 4], [2, 152]], "newest first");
    assert.deepEqual(h1.changes.items, [["Base.Nails", 150, 0], ["Base.Axe", 2, 3], ["Base.Saw", 0, 1]], "biggest changes first");
    await put({ "Base.Axe": 5 });
    const [newest, mid, oldest] = (await (await api(alice, "GET", `/api/stockroom/${c.id}/history`)).json()).snapshots;
    const h2 = await (await api(alice, "GET", `/api/stockroom/${c.id}/history?from=${oldest.id}&to=${newest.id}`)).json();
    assert.deepEqual(h2.changes.items, [["Base.Nails", 150, 0], ["Base.Axe", 2, 5]]);
    assert.ok(mid);
    assert.equal((await api(alice, "GET", `/api/stockroom/${c.id}/history?from=abc`)).status, 400);
    assert.equal((await api(bob, "GET", `/api/stockroom/${c.id}/history`)).status, 404, "another user can't see it");
    // Forgetting the character forgets its snapshots.
    await api(alice, "DELETE", `/api/stockroom/${c.id}`);
    assert.equal((await api(alice, "GET", `/api/stockroom/${c.id}/history`)).status, 404, "gone with its snapshots (cascade)");
  });

  test("targets: per item, per category and value goals, per profile, private", async () => {
    const p = await profile(alice, "Nate");
    const targets = [{ kind: "item", key: "Base.Axe", target: 10 }, { kind: "category", key: "Ammo", target: 1000 },
      { kind: "value", key: null, target: 500000 }, { kind: "value", key: "Ammo", target: 50000 }];
    const r = await (await api(alice, "PUT", "/api/stockroom/targets", { set: p, targets })).json();
    assert.deepEqual(r.targets.map(t => [t.kind, t.key, t.target]).sort(), targets.map(t => [t.kind, t.key, t.target]).sort());
    const again = await (await api(alice, "GET", `/api/stockroom/targets?set=${p}`)).json();
    assert.equal(again.targets.length, 4);
    for (const bad of [[{ kind: "item", key: "axe", target: 1 }], [{ kind: "mood", key: "x", target: 1 }], [{ kind: "item", key: "Base.Axe", target: 0 }],
      [{ kind: "category", target: 5 }], [{ kind: "item", key: "Base.Axe", target: 1 }, { kind: "item", key: "Base.Axe", target: 2 }]]) {
      assert.equal((await api(alice, "PUT", "/api/stockroom/targets", { set: p, targets: bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await api(bob, "GET", `/api/stockroom/targets?set=${p}`)).status, 400, "Bob can't read them");
    assert.equal((await api(bob, "PUT", "/api/stockroom/targets", { set: p, targets: [] })).status, 400, "or replace them");
    assert.equal((await (await api(alice, "GET", `/api/stockroom/targets?set=${p}`)).json()).targets.length, 4, "still there");
    await api(alice, "PUT", "/api/stockroom/targets", { set: p, targets: [] });
    assert.deepEqual((await (await api(alice, "GET", `/api/stockroom/targets?set=${p}`)).json()).targets, []);
  });

  test("the same character stays one character when the server's display name changes between saves", async () => {
    const p = await profile(alice, "Nate");
    const a = await (await api(alice, "PUT", "/api/stockroom", { set: p, characters: [character({ identity: "1.2.3.4:16261:OneLife|w1|Nate", items: { "Base.Axe": 1 } })] })).json();
    const b = await (await api(alice, "PUT", "/api/stockroom", { set: p, characters: [character({ identity: "1.2.3.4:16261:One/Life|w1|Nate", items: { "Base.Axe": 4 } })] })).json();
    assert.equal(a.characters[0].id, b.characters[0].id);
    assert.equal(b.characters[0].imports, 2);
    const h = await (await api(alice, "GET", `/api/stockroom/${a.characters[0].id}/history`)).json();
    assert.deepEqual(h.changes.items, [["Base.Axe", 1, 4]]);
    assert.equal((await (await api(alice, "GET", `/api/stockroom?set=${p}`)).json()).characters.length, 1);
  });
});
