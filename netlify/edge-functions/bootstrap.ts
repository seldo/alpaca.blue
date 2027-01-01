// Netlify Edge Function (Deno, 0ms cold start) for GET /api/bootstrap.
// Fast path: unseals the iron-session cookie via WebCrypto and fetches both
// `user:bootstrap:{userId}` and `bluesky:session:{did}` in ONE Upstash Redis
// MGET over HTTP (~15-30ms, zero Node.js Lambda cold start, zero RDS hit).
//
// Fallback: on cache miss, legacy cookie without blueskyDid, or expired Bluesky
// token, returns `undefined` so the request passes straight through to the
// Node.js Hono function, which reads MariaDB / refreshes OAuth and populates Redis.

import { unsealData } from "iron-session";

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

interface EdgeContext {
  cookies: {
    get: (name: string) => string | undefined;
  };
}

declare const Netlify: {
  env: {
    get: (name: string) => string | undefined;
  };
};

const SESSION_COOKIE_NAME = "alpaca_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;
const EXPIRY_MARGIN_MS = 120_000;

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
  context: EdgeContext,
): Promise<Response | undefined> {
  if (request.method !== "GET") return;

  const secret = Netlify.env.get("SESSION_SECRET");
  const redisUrl = Netlify.env.get("UPSTASH_REDIS_REST_URL");
  const redisToken = Netlify.env.get("UPSTASH_REDIS_REST_TOKEN");
  const keyPrefix = Netlify.env.get("REDIS_KEY_PREFIX") ?? "";

  if (!secret || !redisUrl || !redisToken) return;

  const rawCookie = context.cookies.get(SESSION_COOKIE_NAME);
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
    // Legacy cookie or invalid session → pass through to Node.js handler.
    return;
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
    if (!res.ok) return;

    const data = (await res.json()) as { result?: unknown[] };
    const [rawUser, rawBsky] = data.result ?? [];
    const cachedUser = parseJsonValue<CachedUserBootstrap>(rawUser);
    const cachedBsky = parseJsonValue<RawSavedBlueskySession>(rawBsky);

    if (
      !cachedUser ||
      !cachedBsky?.tokenSet?.access_token ||
      !cachedBsky.tokenSet.aud ||
      !cachedBsky.dpopJwk
    ) {
      return;
    }

    const exp = cachedBsky.tokenSet.expires_at;
    if (exp) {
      const expMs = Date.parse(exp);
      if (!Number.isFinite(expMs) || expMs <= Date.now() + EXPIRY_MARGIN_MS) {
        // Token expired / expiring soon → pass through to Node.js for locked refresh.
        return;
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
    return;
  }
}

export const config = {
  path: "/api/bootstrap",
  method: ["GET"],
  onError: "bypass",
};
