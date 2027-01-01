// Netlify Edge Function (Deno, 0ms cold start) for GET /api/bootstrap.
// Fast path: unseals the iron-session cookie via WebCrypto and fetches both
// `user:bootstrap:{userId}` and `bluesky:session:{did}` in ONE Upstash Redis
// MGET over HTTP (~15-30ms, zero Node.js Lambda cold start, zero RDS hit).
//
// Fallback: on cache miss, legacy cookie without blueskyDid, or expired Bluesky
// token, returns `context.next()` to fall through cleanly to the Node.js Hono
// function, which reads MariaDB / refreshes OAuth and populates Redis.

import { unsealData } from "npm:iron-session@8.0.4";

interface SessionData {
  userId?: number;
  blueskyDid?: string;
}

interface RawSavedBlueskySession {
  tokenSet?: {
    aud?: string;
    access_token?: string;
    expires_at?: string;
  };
  dpopJwk?: Record<string, unknown>;
}

interface CachedUserBootstrap {
  user: {
    id: number;
    blueskyDid: string;
    blueskyHandle: string;
    displayName: string | null;
    avatarUrl: string | null;
  };
  mastodon: {
    handle: string;
    accountId: string | null;
    instanceUrl: string;
    accessToken: string;
  } | null;
  identityData: {
    persons: Array<[number, string | null]>;
    identities: Array<[string, number, number | null]>;
    myHandles: string[];
  };
  settings: { repostFanout: boolean };
}

const SESSION_COOKIE_NAME = "alpaca_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;
const EXPIRY_MARGIN_MS = 120_000;

function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

function parseJsonValue<T>(v: unknown): T | null {
  if (!v) return null;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return null;
    }
  }
  if (typeof v === "object") return v as T;
  return null;
}

export default async function handler(
  request: Request,
  context: { next: () => Promise<Response> },
): Promise<Response> {
  if (request.method !== "GET") return context.next();

  const secret = Deno.env.get("SESSION_SECRET");
  const redisUrl = Deno.env.get("UPSTASH_REDIS_REST_URL");
  const redisToken = Deno.env.get("UPSTASH_REDIS_REST_TOKEN");
  const keyPrefix = Deno.env.get("REDIS_KEY_PREFIX") ?? "";

  if (!secret || !redisUrl || !redisToken) return context.next();

  const rawCookie = parseCookie(request.headers.get("cookie"), SESSION_COOKIE_NAME);
  if (!rawCookie) {
    return new Response(JSON.stringify({ error: "Not authenticated" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store, private" },
    });
  }

  let session: SessionData;
  try {
    session = await unsealData<SessionData>(rawCookie, {
      password: secret,
      ttl: SESSION_TTL_SECONDS,
    });
  } catch {
    return new Response(JSON.stringify({ error: "Not authenticated" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store, private" },
    });
  }

  if (typeof session?.userId !== "number" || !session.blueskyDid) {
    // Legacy cookie or invalid session → fall through to Node.js handler.
    return context.next();
  }

  try {
    const res = await fetch(redisUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${redisToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([
        "MGET",
        `${keyPrefix}user:bootstrap:${session.userId}`,
        `${keyPrefix}bluesky:session:${session.blueskyDid}`,
      ]),
    });
    if (!res.ok) return context.next();

    const data = (await res.json()) as { result?: unknown[] };
    const [rawUser, rawBsky] = data.result ?? [];
    const cachedUser = parseJsonValue<CachedUserBootstrap>(rawUser);
    const cachedBsky = parseJsonValue<RawSavedBlueskySession>(rawBsky);

    if (!cachedUser || !cachedBsky?.tokenSet?.access_token || !cachedBsky.tokenSet.aud || !cachedBsky.dpopJwk) {
      return context.next();
    }

    const exp = cachedBsky.tokenSet.expires_at;
    if (exp) {
      const expMs = Date.parse(exp);
      if (!Number.isFinite(expMs) || expMs <= Date.now() + EXPIRY_MARGIN_MS) {
        // Token expired / expiring soon → fall through to Node.js for locked refresh.
        return context.next();
      }
    }

    const payload = {
      user: { ...cachedUser.user, needsReauth: false },
      bluesky: {
        did: session.blueskyDid,
        pdsUrl: cachedBsky.tokenSet.aud,
        accessToken: cachedBsky.tokenSet.access_token,
        dpopPrivateJwk: cachedBsky.dpopJwk,
        expiresAt: exp ?? null,
      },
      mastodon: cachedUser.mastodon,
      identityData: cachedUser.identityData,
      settings: cachedUser.settings,
    };

    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store, private",
        "X-Bootstrap-Source": "edge-redis",
      },
    });
  } catch {
    return context.next();
  }
}

export const config = {
  path: "/api/bootstrap",
};
