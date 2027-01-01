import "./env";
import fs from "node:fs";
import path from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { apiApp } from "./app";

const distDir = path.resolve(process.cwd(), "dist");
const indexHtml = fs.existsSync(path.join(distDir, "index.html"))
  ? fs.readFileSync(path.join(distDir, "index.html"), "utf8")
  : "";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

const prodApp = new Hono();

// Mount all API + /identities/lookup routes first.
prodApp.route("/", apiApp);

// Serve static assets from dist/, falling back to dist/index.html for SPA routes.
prodApp.get("*", (c) => {
  const reqPath = new URL(c.req.url).pathname;
  const normalized = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(distDir, normalized === "/" ? "index.html" : normalized);

  if (filePath.startsWith(distDir) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath).toLowerCase();
    const isImmutable = normalized.startsWith("/assets/");
    const headers: Record<string, string> = {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Cache-Control": isImmutable ? "public, max-age=31536000, immutable" : "no-cache",
    };
    if (normalized === "/sw.js") headers["Service-Worker-Allowed"] = "/";
    return new Response(fs.readFileSync(filePath), { status: 200, headers });
  }

  return new Response(indexHtml, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" },
  });
});

const port = Number(process.env.PORT || 3000);
serve({ fetch: prodApp.fetch, hostname: "127.0.0.1", port }, () => {
  console.log(`[alpaca.blue] production server ready at http://127.0.0.1:${port}`);
});
