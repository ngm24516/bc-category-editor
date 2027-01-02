// The whole site from one origin: the editor page (web/), Discord sign-in (/auth), and the API (/api).
// One origin means the session cookie is first-party, so no CORS and no third-party-cookie problems.
import path from "node:path";
import { fileURLToPath } from "node:url";
import compression from "compression";
import express from "express";
import { avatarUrl, createAuth } from "./auth.js";
import { createAdminRouter } from "./admin.js";
import { createCatalogRouter } from "./catalog.js";
import { createImportsRouter } from "./imports.js";
import { createMarketRouter } from "./market.js";
import { createMarketUploadRouter } from "./market-upload.js";
import { createStockroomRouter } from "./stockroom.js";
import { createTeamsRouter } from "./teams.js";
import { createServersRouter } from "./servers.js";
import { createSteam } from "./steam.js";
import { createSetsRouter } from "./sets.js";

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "web");

// Requests to the Container Apps address (<app>.<env>.azurecontainerapps.io) when PUBLIC_URL is a custom domain go to
// the same path on the custom domain, so old links and bookmarks keep working. Sign-in and the origin check below
// only work on PUBLIC_URL's host, so nothing is served from the old one. Health probes are never redirected.
export function canonicalHost(publicUrl) {
  const target = new URL(publicUrl);
  return (req, res, next) => {
    const host = String(req.headers.host || "").toLowerCase().replace(/:\d+$/, "");
    if (!host.endsWith(".azurecontainerapps.io") || host === target.hostname || target.hostname.endsWith(".azurecontainerapps.io")) return next();
    if (req.path === "/healthz" || req.path === "/readyz") return next();
    res.redirect(["GET", "HEAD"].includes(req.method) ? 301 : 308, target.origin + req.originalUrl);
  };
}

export function createApp({ pool, config, fetchImpl }) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // Container Apps terminates TLS in front of us.

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'");
    if (config.secure) res.setHeader("Strict-Transport-Security", "max-age=31536000");
    next();
  });
  app.use(compression());
  app.use(canonicalHost(config.publicUrl));

  // Health probes for Container Apps. /readyz also proves the database is reachable.
  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.get("/readyz", async (_req, res) => {
    try { await pool.query("SELECT 1"); res.json({ ok: true }); } catch { res.status(503).json({ ok: false }); }
  });

  // CSRF defence for state-changing requests: SameSite=Lax cookies already stop most cross-site posts,
  // and we also require the request to come from our own origin.
  app.use((req, res, next) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const origin = req.headers.origin;
    if (origin !== config.publicUrl) return res.status(403).json({ error: "bad_origin" });
    next();
  });

  // Signed-in responses (who you are, your profiles, your Stockroom) must never be kept by a shared cache such as a
  // CDN in front of the site, or one user's data would be served to the next. Everything under /api and /auth is
  // private and not stored unless a route says otherwise: shared catalog and price data set their own public
  // Cache-Control after this.
  app.use(["/api", "/auth"], (_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.vary("Cookie");
    next();
  });

  const auth = createAuth({ pool, config, fetchImpl });
  app.use(auth.loadUser);
  app.use("/auth", auth.router);

  // Before the API's own body limit: admins' shop exports can be larger (the route checks the admin first).
  app.use("/api", createMarketUploadRouter({ pool, requireUser: auth.requireUser }));
  app.use("/api", express.json({ limit: "5mb" }));
  app.get("/api/me", (req, res) => {
    if (!req.user) return res.status(401).json({ error: "not_signed_in" });
    const u = req.user;
    res.json({ id: u.id, discordId: u.discord_id, username: u.username, displayName: u.display_name || u.username,
      avatarUrl: avatarUrl(u), role: u.role });
  });
  app.use("/api/catalog", createCatalogRouter({ pool }));
  app.use("/api/sets", createSetsRouter({ pool, requireUser: auth.requireUser }));
  app.use("/api/stockroom/teams", createTeamsRouter({ pool, requireUser: auth.requireUser, config }));
  app.use("/api/stockroom", createStockroomRouter({ pool, requireUser: auth.requireUser }));
  app.use("/api", createMarketRouter({ pool, requireUser: auth.requireUser, config }));
  app.use("/api", createServersRouter({ pool, requireUser: auth.requireUser }));
  app.use("/api/admin", createAdminRouter({ pool, requireUser: auth.requireUser, config }));
  const steam = createSteam({ apiBase: config.steamApiBase, communityBase: config.steamCommunityBase, ...(fetchImpl ? { fetchImpl } : {}) });
  app.use("/api", createImportsRouter({ pool, requireUser: auth.requireUser, steam }));
  app.use("/api", (_req, res) => res.status(404).json({ error: "not_found" }));

  app.get("/admin", (_req, res) => { res.setHeader("Cache-Control", "no-cache"); res.sendFile(path.join(WEB_DIR, "admin.html")); });
  app.get("/stockroom", (_req, res) => { res.setHeader("Cache-Control", "no-cache"); res.sendFile(path.join(WEB_DIR, "stockroom.html")); });
  app.use(express.static(WEB_DIR, {
    index: "index.html",
    setHeaders(res, file) {
      // The pages, their scripts and the stylesheet are checked on every load (a quick 304 when unchanged), so a
      // deploy never mixes a new page with an old stylesheet; the big data and icon files can be cached briefly.
      res.setHeader("Cache-Control", /\.(html|js|css)$/.test(file) ? "no-cache" : "public, max-age=3600");
    },
  }));

  // Never leak internals (stack traces, SQL) to the browser.
  app.use((err, req, res, _next) => {
    if (err.type === "entity.too.large") return res.status(413).json({ error: "too_large" });
    if (err.type === "entity.parse.failed") return res.status(400).json({ error: "invalid_json" });
    console.error(`${req.method} ${req.path} failed:`, err);
    res.status(500).json({ error: "server_error" });
  });

  return app;
}
