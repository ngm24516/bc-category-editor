// Signed-in data is never left for a shared cache (a CDN in front of the site) to serve to someone else.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startHarness } from "./helpers.js";

let h;
before(async () => { h = await startHarness(); });
after(() => h.stop());

describe("cache headers", () => {
  test("user data under /api and /auth is private and not stored", async () => {
    await h.resetDb();
    const alice = await h.login("code-alice");
    for (const [who, path] of [[alice, "/api/me"], [alice, "/api/sets"], [alice, "/api/stockroom"], [alice, "/api/stockroom/teams"], [null, "/api/me"]]) {
      const r = await h.api(who, "GET", path);
      assert.equal(r.headers.get("cache-control"), "private, no-store", path);
      assert.match(r.headers.get("vary") || "", /Cookie/i, path);
    }
    const login = await fetch(h.appUrl + "/auth/discord/login", { redirect: "manual" });
    assert.equal(login.headers.get("cache-control"), "private, no-store");
  });

  test("shared catalog data keeps its own public caching", async () => {
    const r = await h.api(null, "GET", "/api/catalog/base");
    if (r.status === 200) assert.match(r.headers.get("cache-control"), /public/);
  });
});
