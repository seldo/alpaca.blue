import "./env";
import { serve } from "@hono/node-server";
import { apiApp } from "./app";

const port = Number(process.env.API_PORT || 3001);
serve({ fetch: apiApp.fetch, hostname: "127.0.0.1", port }, () => {
  console.log(`[api] listening on http://127.0.0.1:${port}`);
});
