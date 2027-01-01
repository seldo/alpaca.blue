import { apiApp } from "../../src/server/app";

// Netlify Functions v2 catch-all handler for the Hono API.
export default async function handler(req: Request): Promise<Response> {
  return apiApp.fetch(req);
}

export const config = {
  path: ["/api/*", "/identities/lookup"],
};
