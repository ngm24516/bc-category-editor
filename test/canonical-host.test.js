// Old Container Apps addresses redirect to the custom domain in PUBLIC_URL.
import assert from "node:assert/strict";
import { test } from "node:test";
import http from "node:http";
import express from "express";
import { canonicalHost } from "../server/app.js";

async function serve(publicUrl) {
  const app = express();
  app.use(canonicalHost(publicUrl));
  app.use((_req, res) => res.send("here"));
  const server = await new Promise(r => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const port = server.address().port;
  // http.request, not fetch: fetch won't send a Host header of our choosing
  const get = (path, host, method = "GET") => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: { host } }, res => {
      res.resume(); res.on("end", () => resolve({ status: res.statusCode, headers: { get: k => res.headers[k] } }));
    });
    req.on("error", reject); req.end();
  });
  return { get, close: () => server.close() };
}

test("the Container Apps address redirects to the custom domain, path and query kept", async () => {
  const s = await serve("https://bettercontainers.app");
  try {
    const old = "bceditor-prod.ambitiousmushroom-558549f9.centralus.azurecontainerapps.io";
    let r = await s.get("/stockroom?x=1", old);
    assert.equal(r.status, 301);
    assert.equal(r.headers.get("location"), "https://bettercontainers.app/stockroom?x=1");
    r = await s.get("/api/sets", old, "POST");
    assert.equal(r.status, 308, "keeps the method");
    for (const p of ["/healthz", "/readyz"]) assert.equal((await s.get(p, old)).status, 200, p);
    assert.equal((await s.get("/", "bettercontainers.app")).status, 200);
    assert.equal((await s.get("/", "10.0.0.5:3000")).status, 200, "probes and other hosts are left alone");
  } finally { s.close(); }
});

test("no redirect while PUBLIC_URL is itself a Container Apps address (staging)", async () => {
  const s = await serve("https://bceditor-staging.x.centralus.azurecontainerapps.io");
  try {
    assert.equal((await s.get("/", "bceditor-staging.x.centralus.azurecontainerapps.io")).status, 200);
    assert.equal((await s.get("/", "other.x.centralus.azurecontainerapps.io")).status, 200);
  } finally { s.close(); }
});
