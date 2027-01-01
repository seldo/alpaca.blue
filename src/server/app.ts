import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { Agent } from "@atproto/api";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  connectedAccounts,
  matchSuggestions,
  persons,
  platformIdentities,
  users,
} from "@/db/schema";
import { redis, KEY_PREFIX } from "@/lib/redis";
import {
  destroySession,
  requireSession,
  saveSession,
  unauthorizedResponse,
} from "@/lib/session";
import {
  getBrokeredBlueskyCredentials,
  getNodeOAuthClient,
  getServerBlueskyAgent,
} from "@/lib/bluesky-server";
import {
  getServerBootstrap,
  invalidateUserBootstrap,
} from "@/lib/server-bootstrap";
import { storeBlueskyFollows } from "@/lib/bluesky";
import {
  checkInstanceUrl,
  exchangeMastodonToken,
  getMastodonAuthUrl,
  importMastodonFollows,
  instanceRequest,
  registerMastodonApp,
  saveMastodonAccount,
} from "@/lib/mastodon";
import { runResolutionPipeline } from "@/lib/identity-resolution";
import { fetchLinkCardMetadata } from "@/lib/link-preview";

function getAppUrl(): string {
  return (process.env.APP_URL || "https://alpaca.blue").replace(/\/$/, "");
}

function getAppOrigin(c: Context): string {
  const proto = c.req.header("x-forwarded-proto") || new URL(c.req.url).protocol.replace(/:$/, "");
  const host = c.req.header("x-forwarded-host") || c.req.header("host") || new URL(c.req.url).host;
  return `${proto}://${host}`;
}

function cleanBanner(url: string | null): string | null {
  if (!url || url === "null" || url.endsWith("/headers/original/missing.png")) return null;
  return url;
}

const bannerUrlExpr = sql<string | null>`CASE
  WHEN ${platformIdentities.platform} = 'bluesky'
    THEN JSON_UNQUOTE(JSON_EXTRACT(${platformIdentities.rawProfile}, '$.banner'))
  WHEN ${platformIdentities.platform} = 'mastodon'
    THEN JSON_UNQUOTE(JSON_EXTRACT(${platformIdentities.rawProfile}, '$.header'))
  ELSE NULL
END`;

const fullIdentityColumns = {
  id: platformIdentities.id,
  personId: platformIdentities.personId,
  platform: platformIdentities.platform,
  handle: platformIdentities.handle,
  did: platformIdentities.did,
  displayName: platformIdentities.displayName,
  avatarUrl: platformIdentities.avatarUrl,
  bio: platformIdentities.bio,
  profileUrl: platformIdentities.profileUrl,
  verifiedDomain: platformIdentities.verifiedDomain,
  isFollowed: platformIdentities.isFollowed,
  rawBanner: bannerUrlExpr,
};

function formatIdentity(row: {
  id: number;
  personId: number | null;
  platform: string;
  handle: string;
  did: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  bio: string | null;
  profileUrl: string | null;
  verifiedDomain: string | null;
  isFollowed: boolean;
  rawBanner: string | null;
}) {
  return {
    id: row.id,
    personId: row.personId,
    platform: row.platform,
    handle: row.handle,
    did: row.did,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    bio: row.bio,
    profileUrl: row.profileUrl,
    verifiedDomain: row.verifiedDomain,
    isFollowed: row.isFollowed,
    bannerUrl: cleanBanner(row.rawBanner),
  };
}

export const apiApp = new Hono();

// Never cache private API responses at the CDN layer.
apiApp.use("/api/*", async (c, next) => {
  await next();
  if (!c.res.headers.has("Cache-Control")) {
    c.res.headers.set("Cache-Control", "no-store, private");
  }
});

// ── AT Protocol OAuth client metadata ──────────────────────

apiApp.get("/api/client-metadata", (c) => {
  const origin = getAppUrl();
  const clientId = `${origin}/api/client-metadata`;
  c.header("Cache-Control", "public, max-age=3600");
  return c.json({
    client_id: clientId,
    client_name: "alpaca.blue",
    client_uri: origin,
    redirect_uris: [`${origin}/api/auth/bluesky/callback`],
    scope: "atproto transition:generic",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    application_type: "web",
    dpop_bound_access_tokens: true,
  });
});

// ── Consolidated cold-boot bootstrap ───────────────────────

apiApp.get("/api/bootstrap", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);

    const payload = await getServerBootstrap(session.userId, session.blueskyDid);
    if (!payload) {
      destroySession(c);
      return unauthorizedResponse(c);
    }

    // Upgrade legacy session cookies that didn't carry blueskyDid so future
    // requests hit the Edge Function fast path.
    if (!session.blueskyDid && payload.user.blueskyDid) {
      await saveSession(c, { userId: session.userId, blueskyDid: payload.user.blueskyDid });
    }

    return c.json(payload);
  } catch (err) {
    console.error("[api/bootstrap] error:", err);
    return c.json({ error: "Failed to load bootstrap data" }, 500);
  }
});

// ── Auth: Bluesky OAuth, session, logout ───────────────────

apiApp.post("/api/auth/bluesky/authorize", async (c) => {
  try {
    const { handle } = await c.req.json();
    if (!handle) return c.json({ error: "Handle is required" }, 400);

    const trimmedHandle = String(handle).trim().replace(/^@/, "");
    const client = await getNodeOAuthClient();
    const authUrl = await client.authorize(trimmedHandle, {
      scope: "atproto transition:generic",
    });

    return c.json({ url: authUrl.toString() });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Authorization failed";
    console.error("[auth/bluesky/authorize]", err);
    return c.json({ error: message }, 500);
  }
});

apiApp.get("/api/auth/bluesky/callback", async (c) => {
  const appUrl = getAppUrl();
  try {
    const params = new URL(c.req.url).searchParams;
    const client = await getNodeOAuthClient();

    const { session } = await client.callback(params);
    const agent = new Agent(session);
    const profile = await agent.getProfile({ actor: session.did });
    const { handle, displayName, avatar: avatarUrl } = profile.data;

    let [user] = await db
      .select()
      .from(users)
      .where(eq(users.blueskyDid, session.did))
      .limit(1);

    if (!user) {
      const [result] = await db.insert(users).values({
        blueskyDid: session.did,
        blueskyHandle: handle,
        displayName: displayName || null,
        avatarUrl: avatarUrl || null,
      });
      [user] = await db
        .select()
        .from(users)
        .where(eq(users.id, result.insertId))
        .limit(1);
    } else {
      await db
        .update(users)
        .set({
          blueskyHandle: handle,
          ...(displayName ? { displayName } : {}),
          ...(avatarUrl ? { avatarUrl } : {}),
        })
        .where(eq(users.id, user.id));
    }

    await db
      .insert(connectedAccounts)
      .values({
        userId: user.id,
        platform: "bluesky",
        handle,
        did: session.did,
      })
      .onDuplicateKeyUpdate({
        set: { did: session.did, updatedAt: new Date() },
      });

    await invalidateUserBootstrap(user.id);
    await saveSession(c, { userId: user.id, blueskyDid: session.did });

    return c.redirect(`${appUrl}/timeline`);
  } catch (err) {
    const message = err instanceof Error ? err.message : "OAuth callback failed";
    console.error("[auth/bluesky/callback]", err);
    return c.redirect(`${appUrl}/login?error=${encodeURIComponent(message)}`);
  }
});

apiApp.post("/api/auth/bluesky", async (c) => {
  try {
    const { handle, did, avatarUrl, displayName } = await c.req.json();
    if (!handle || !did) {
      return c.json({ error: "Handle and DID are required" }, 400);
    }

    let [user] = await db.select().from(users).where(eq(users.blueskyDid, did)).limit(1);
    if (!user) {
      const [result] = await db.insert(users).values({
        blueskyDid: did,
        blueskyHandle: handle,
        displayName: displayName || null,
        avatarUrl: avatarUrl || null,
      });
      [user] = await db.select().from(users).where(eq(users.id, result.insertId)).limit(1);
    } else {
      await db
        .update(users)
        .set({
          blueskyHandle: handle,
          ...(displayName ? { displayName } : {}),
          ...(avatarUrl ? { avatarUrl } : {}),
        })
        .where(eq(users.id, user.id));
    }

    await db
      .insert(connectedAccounts)
      .values({ userId: user.id, platform: "bluesky", handle, did })
      .onDuplicateKeyUpdate({ set: { did, updatedAt: new Date() } });

    await invalidateUserBootstrap(user.id);
    await saveSession(c, { userId: user.id, blueskyDid: did });

    return c.json({ userId: user.id, handle, did });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to save connection";
    return c.json({ error: message }, 500);
  }
});

apiApp.get("/api/auth/me", async (c) => {
  const session = await requireSession(c);
  if (!session) return unauthorizedResponse(c);

  const [user] = await db.select().from(users).where(eq(users.id, session.userId)).limit(1);
  if (!user) {
    destroySession(c);
    return unauthorizedResponse(c);
  }

  const hasBlueskySession = user.blueskyDid
    ? !!(await redis.exists(`${KEY_PREFIX}bluesky:session:${user.blueskyDid}`).catch(() => 1))
    : false;

  return c.json({
    id: user.id,
    blueskyDid: user.blueskyDid,
    blueskyHandle: user.blueskyHandle,
    displayName: user.displayName,
    avatarUrl: user.avatarUrl,
    needsReauth: !hasBlueskySession,
  });
});

apiApp.post("/api/auth/logout", (c) => {
  destroySession(c);
  return c.json({ ok: true });
});

// ── Auth: Mastodon OAuth ───────────────────────────────────

apiApp.post("/api/auth/mastodon", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);

    const { instanceUrl } = await c.req.json();
    if (!instanceUrl) return c.json({ error: "Instance URL is required" }, 400);

    let normalizedUrl = String(instanceUrl).trim();
    const handleMatch = normalizedUrl.match(/@?[^@]+@(.+)/);
    if (handleMatch) normalizedUrl = handleMatch[1];
    if (!normalizedUrl.startsWith("https://")) normalizedUrl = `https://${normalizedUrl}`;
    normalizedUrl = normalizedUrl.replace(/\/+$/, "");

    try {
      normalizedUrl = checkInstanceUrl(normalizedUrl);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Invalid Mastodon server" },
        400,
      );
    }

    const appOrigin = getAppOrigin(c);
    const app = await registerMastodonApp(normalizedUrl, appOrigin);
    const authUrl = getMastodonAuthUrl(normalizedUrl, app.client_id, appOrigin);

    const cookieOpts = {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "Lax" as const,
      path: "/",
      maxAge: 600,
    };
    setCookie(c, "mastodon_instance", normalizedUrl, cookieOpts);
    setCookie(c, "mastodon_client_id", app.client_id, cookieOpts);
    setCookie(c, "mastodon_client_secret", app.client_secret, cookieOpts);

    return c.json({ authUrl });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to start OAuth flow";
    return c.json({ error: message }, 500);
  }
});

apiApp.get("/api/auth/mastodon/callback", async (c) => {
  const origin = getAppOrigin(c);
  try {
    const session = await requireSession(c);
    if (!session) return c.redirect(`${origin}/login?error=not_authenticated`);

    const code = c.req.query("code");
    if (!code) return c.redirect(`${origin}/settings?error=mastodon_auth_failed`);

    const instanceUrl = getCookie(c, "mastodon_instance");
    const clientId = getCookie(c, "mastodon_client_id");
    const clientSecret = getCookie(c, "mastodon_client_secret");
    if (!instanceUrl || !clientId || !clientSecret) {
      return c.redirect(`${origin}/settings?error=mastodon_session_expired`);
    }

    const accessToken = await exchangeMastodonToken(
      instanceUrl,
      clientId,
      clientSecret,
      code,
      origin,
    );
    await saveMastodonAccount(instanceUrl, accessToken, session.userId);
    await invalidateUserBootstrap(session.userId);

    deleteCookie(c, "mastodon_instance", { path: "/" });
    deleteCookie(c, "mastodon_client_id", { path: "/" });
    deleteCookie(c, "mastodon_client_secret", { path: "/" });

    return c.redirect(`${origin}/settings?connected=mastodon`);
  } catch (err) {
    console.error("Mastodon callback error:", err);
    return c.redirect(`${origin}/settings?error=mastodon_auth_failed`);
  }
});

// ── Accounts & credentials ─────────────────────────────────

apiApp.get("/api/accounts", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);
    const userId = session.userId;

    const acctBannerExpr = sql<string | null>`CASE
      WHEN ${connectedAccounts.platform} = 'bluesky'
        THEN JSON_UNQUOTE(JSON_EXTRACT(${platformIdentities.rawProfile}, '$.banner'))
      WHEN ${connectedAccounts.platform} = 'mastodon'
        THEN JSON_UNQUOTE(JSON_EXTRACT(${platformIdentities.rawProfile}, '$.header'))
      ELSE NULL
    END`;

    const rows = await db
      .select({
        id: connectedAccounts.id,
        platform: connectedAccounts.platform,
        handle: connectedAccounts.handle,
        lastSyncAt: connectedAccounts.lastSyncAt,
        createdAt: connectedAccounts.createdAt,
        displayName: platformIdentities.displayName,
        avatarUrl: platformIdentities.avatarUrl,
        bio: platformIdentities.bio,
        profileUrl: platformIdentities.profileUrl,
        rawBanner: acctBannerExpr,
      })
      .from(connectedAccounts)
      .leftJoin(
        platformIdentities,
        and(
          eq(platformIdentities.userId, connectedAccounts.userId),
          eq(platformIdentities.platform, connectedAccounts.platform),
          eq(platformIdentities.handle, connectedAccounts.handle),
        ),
      )
      .where(eq(connectedAccounts.userId, userId));

    return c.json(
      rows.map((r) => ({
        id: r.id,
        platform: r.platform,
        handle: r.handle,
        lastSyncAt: r.lastSyncAt,
        createdAt: r.createdAt,
        displayName: r.displayName ?? null,
        avatarUrl: r.avatarUrl ?? null,
        bio: r.bio ?? null,
        bannerUrl: cleanBanner(r.rawBanner),
        profileUrl: r.profileUrl ?? null,
      })),
    );
  } catch (err) {
    console.error("[api/accounts] error:", err);
    return c.json({ error: "Failed to fetch accounts" }, 500);
  }
});

apiApp.get("/api/accounts/credentials", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);

    const [mastodon] = await db
      .select({
        handle: connectedAccounts.handle,
        did: connectedAccounts.did,
        instanceUrl: connectedAccounts.instanceUrl,
        accessToken: connectedAccounts.accessToken,
      })
      .from(connectedAccounts)
      .where(
        and(eq(connectedAccounts.userId, session.userId), eq(connectedAccounts.platform, "mastodon")),
      )
      .limit(1);

    return c.json({
      mastodon:
        mastodon?.accessToken && mastodon.instanceUrl
          ? {
              handle: mastodon.handle,
              accountId: mastodon.did,
              instanceUrl: mastodon.instanceUrl,
              accessToken: mastodon.accessToken,
            }
          : null,
    });
  } catch (err) {
    console.error("[api/accounts/credentials] error:", err);
    return c.json({ error: "Failed to load credentials" }, 500);
  }
});

apiApp.post("/api/accounts/disconnect", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);
    const userId = session.userId;

    const { platform } = await c.req.json();
    if (platform === "mastodon") {
      await db
        .delete(connectedAccounts)
        .where(and(eq(connectedAccounts.userId, userId), eq(connectedAccounts.platform, "mastodon")));
      await db
        .update(platformIdentities)
        .set({ isFollowed: false })
        .where(
          and(eq(platformIdentities.userId, userId), eq(platformIdentities.platform, "mastodon")),
        );
      await invalidateUserBootstrap(userId);
      return c.json({ ok: true, platform: "mastodon" });
    }

    if (platform === "all") {
      await db.delete(matchSuggestions).where(eq(matchSuggestions.userId, userId));
      await db.delete(platformIdentities).where(eq(platformIdentities.userId, userId));
      await db.delete(persons).where(eq(persons.userId, userId));
      await db.delete(connectedAccounts).where(eq(connectedAccounts.userId, userId));
      await invalidateUserBootstrap(userId);
      return c.json({ ok: true, platform: "all" });
    }

    return c.json({ error: "Invalid platform" }, 400);
  } catch (err) {
    console.error("Disconnect error:", err);
    return c.json({ error: "Failed to disconnect account" }, 500);
  }
});

// ── Bluesky brokered credentials & link-card ───────────────

apiApp.get("/api/bluesky/credentials", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);
    const creds = await getBrokeredBlueskyCredentials(session.userId, {
      knownDid: session.blueskyDid,
    });
    return c.json({ bluesky: creds });
  } catch (err) {
    console.error("[api/bluesky/credentials] error:", err);
    return c.json({ error: "Failed to load credentials" }, 500);
  }
});

apiApp.post("/api/bluesky/credentials/refresh", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);

    const body = await c.req.json().catch(() => null);
    const staleToken = typeof body?.staleToken === "string" ? body.staleToken : undefined;
    const creds = await getBrokeredBlueskyCredentials(session.userId, {
      refresh: true,
      staleToken,
      knownDid: session.blueskyDid,
    });
    if (!creds) return c.json({ error: "Session expired" }, 401);
    return c.json({ bluesky: creds });
  } catch (err) {
    console.error("[api/bluesky/credentials/refresh] error:", err);
    return c.json({ error: "Refresh failed" }, 500);
  }
});

apiApp.get("/api/bluesky/link-card", async (c) => {
  const session = await requireSession(c);
  if (!session) return unauthorizedResponse(c);

  const url = c.req.query("url");
  if (!url) return c.json({ error: "url is required" }, 400);

  try {
    const card = await fetchLinkCardMetadata(url);
    return c.json({ card });
  } catch (err) {
    console.error("[api/bluesky/link-card] error:", err);
    return c.json({ card: null });
  }
});

// ── AI alt text ────────────────────────────────────────────

apiApp.post("/api/ai/describe-image", async (c) => {
  const session = await requireSession(c);
  if (!session) return unauthorizedResponse(c);

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return c.json({ error: "AI is not configured" }, 500);

  const formData = await c.req.formData();
  const file = formData.get("file") as File | null;
  if (!file) return c.json({ error: "file is required" }, 400);
  if (!file.type.startsWith("image/")) return c.json({ error: "file must be an image" }, 400);

  const base64 = Buffer.from(await file.arrayBuffer()).toString("base64");
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-haiku-5-5",
      max_tokens: 200,
      thinking: { type: "disabled" },
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: file.type, data: base64 } },
            {
              type: "text",
              text:
                "Generate concise alt text for this image, suitable for a screen reader on a social media post. " +
                "Describe what's visible factually and informatively. Maximum 250 characters. " +
                "Output only the alt text itself — no preamble, no quotes, no markdown.",
            },
          ],
        },
      ],
    }),
  });

  if (!response.ok) {
    console.error("[ai/describe-image] Claude API error:", response.status, await response.text());
    return c.json({ error: "AI request failed" }, 502);
  }

  const data = await response.json();
  if (data.stop_reason === "refusal") {
    return c.json({ error: "AI declined to describe this image" }, 502);
  }
  const description = (data.content ?? [])
    .filter((b: { type: string }) => b.type === "text")
    .map((b: { text: string }) => b.text)
    .join("")
    .trim();
  return c.json({ description });
});

// ── Settings ───────────────────────────────────────────────

apiApp.get("/api/settings", async (c) => {
  const session = await requireSession(c);
  if (!session) return unauthorizedResponse(c);

  const [user] = await db
    .select({ repostFanout: users.repostFanout })
    .from(users)
    .where(eq(users.id, session.userId))
    .limit(1);
  if (!user) return unauthorizedResponse(c);
  return c.json({ repostFanout: user.repostFanout });
});

apiApp.patch("/api/settings", async (c) => {
  const session = await requireSession(c);
  if (!session) return unauthorizedResponse(c);

  const body = await c.req.json().catch(() => null);
  if (typeof body?.repostFanout !== "boolean") {
    return c.json({ error: "repostFanout must be a boolean" }, 400);
  }

  await db
    .update(users)
    .set({ repostFanout: body.repostFanout })
    .where(eq(users.id, session.userId));
  await invalidateUserBootstrap(session.userId);
  return c.json({ repostFanout: body.repostFanout });
});

// ── Graph: import, identities, resolution, suggestions ─────

apiApp.post("/api/graph/import", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);
    const userId = session.userId;

    const { platform } = await c.req.json();
    if (platform === "bluesky") {
      const agent = await getServerBlueskyAgent(userId);
      if (!agent) return c.json({ error: "Bluesky session not found" }, 401);

      const [user] = await db
        .select({ blueskyDid: users.blueskyDid })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (!user?.blueskyDid) return c.json({ error: "No Bluesky account" }, 400);

      const allFollows: Array<{
        handle: string;
        did: string;
        displayName?: string;
        avatar?: string;
        description?: string;
      }> = [];
      let cursor: string | undefined;
      do {
        const response = await agent.getFollows({ actor: user.blueskyDid, limit: 100, cursor });
        for (const follow of response.data.follows) {
          allFollows.push({
            handle: follow.handle,
            did: follow.did,
            displayName: follow.displayName,
            avatar: follow.avatar,
            description: follow.description,
          });
        }
        cursor = response.data.cursor;
      } while (cursor);

      const result = await storeBlueskyFollows(allFollows, userId);
      await invalidateUserBootstrap(userId);
      return c.json({ platform: "bluesky", imported: result.imported });
    }

    if (platform === "mastodon") {
      const result = await importMastodonFollows(userId);
      await invalidateUserBootstrap(userId);
      return c.json({ platform: "mastodon", imported: result.imported });
    }

    return c.json({ error: "Invalid platform. Use 'bluesky' or 'mastodon'." }, 400);
  } catch (err) {
    console.error("Import error:", err);
    return c.json({ error: err instanceof Error ? err.message : "Import failed" }, 500);
  }
});

apiApp.get("/api/graph/identities", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);
    const userId = session.userId;

    const personIdParam = c.req.query("personId");
    if (personIdParam && /^\d+$/.test(personIdParam)) {
      const pid = Number(personIdParam);
      const [[person], idents] = await Promise.all([
        db
          .select()
          .from(persons)
          .where(and(eq(persons.userId, userId), eq(persons.id, pid)))
          .limit(1),
        db
          .select(fullIdentityColumns)
          .from(platformIdentities)
          .where(and(eq(platformIdentities.userId, userId), eq(platformIdentities.personId, pid))),
      ]);
      return c.json({
        person: person ? { ...person, identities: idents.map(formatIdentity) } : null,
      });
    }

    const identityIdParam = c.req.query("identityId");
    if (identityIdParam && /^\d+$/.test(identityIdParam)) {
      const iid = Number(identityIdParam);
      const [ident] = await db
        .select(fullIdentityColumns)
        .from(platformIdentities)
        .where(and(eq(platformIdentities.userId, userId), eq(platformIdentities.id, iid)))
        .limit(1);
      return c.json({ identity: ident ? formatIdentity(ident) : null });
    }

    if (c.req.query("slim") === "1") {
      const [allPersons, allIdentities] = await Promise.all([
        db
          .select({ id: persons.id, displayName: persons.displayName })
          .from(persons)
          .where(eq(persons.userId, userId)),
        db
          .select({
            id: platformIdentities.id,
            personId: platformIdentities.personId,
            handle: platformIdentities.handle,
          })
          .from(platformIdentities)
          .where(eq(platformIdentities.userId, userId)),
      ]);
      return c.json({
        persons: allPersons.map((p) => [p.id, p.displayName ?? null] as const),
        identities: allIdentities.map((i) => [i.handle, i.id, i.personId ?? null] as const),
      });
    }

    const [allPersons, allIdentities] = await Promise.all([
      db.select().from(persons).where(eq(persons.userId, userId)),
      db.select(fullIdentityColumns).from(platformIdentities).where(eq(platformIdentities.userId, userId)),
    ]);

    const byPerson = new Map<number, ReturnType<typeof formatIdentity>[]>();
    const unlinked: ReturnType<typeof formatIdentity>[] = [];
    for (const row of allIdentities) {
      const item = formatIdentity(row);
      if (item.personId !== null) {
        let list = byPerson.get(item.personId);
        if (!list) {
          list = [];
          byPerson.set(item.personId, list);
        }
        list.push(item);
      } else {
        unlinked.push(item);
      }
    }

    return c.json({
      persons: allPersons.map((person) => ({
        ...person,
        identities: byPerson.get(person.id) ?? [],
      })),
      unlinked,
    });
  } catch (err) {
    console.error("Error fetching identities:", err);
    return c.json({ error: "Failed to fetch identities" }, 500);
  }
});

apiApp.post("/api/graph/identities/resolve", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);

    const stats = await runResolutionPipeline(session.userId);
    await invalidateUserBootstrap(session.userId);
    return c.json(stats);
  } catch (err) {
    console.error("Resolution pipeline error:", err);
    return c.json({ error: err instanceof Error ? err.message : "Resolution failed" }, 500);
  }
});

apiApp.get("/api/graph/identities/suggestions", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);
    const userId = session.userId;

    const suggestions = await db
      .select()
      .from(matchSuggestions)
      .where(and(eq(matchSuggestions.status, "pending"), eq(matchSuggestions.userId, userId)));
    if (suggestions.length === 0) return c.json([]);

    const identityIds = [
      ...new Set(suggestions.flatMap((s) => [s.blueskyIdentityId, s.mastodonIdentityId])),
    ];
    const identities = await db
      .select(fullIdentityColumns)
      .from(platformIdentities)
      .where(inArray(platformIdentities.id, identityIds));
    const identityMap = new Map(identities.map((i) => [i.id, formatIdentity(i)]));

    return c.json(
      suggestions.map((s) => ({
        ...s,
        bluesky: identityMap.get(s.blueskyIdentityId),
        mastodon: identityMap.get(s.mastodonIdentityId),
      })),
    );
  } catch (err) {
    console.error("Error fetching suggestions:", err);
    return c.json({ error: "Failed to fetch suggestions" }, 500);
  }
});

apiApp.post("/api/graph/identities/suggestions", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);
    const userId = session.userId;

    const { suggestionId, action } = await c.req.json();
    if (!suggestionId || !["confirm", "reject"].includes(action)) {
      return c.json({ error: "Missing suggestionId or invalid action" }, 400);
    }

    const [suggestion] = await db
      .select()
      .from(matchSuggestions)
      .where(and(eq(matchSuggestions.id, suggestionId), eq(matchSuggestions.userId, userId)));
    if (!suggestion) return c.json({ error: "Suggestion not found" }, 404);

    if (action === "reject") {
      await db
        .update(matchSuggestions)
        .set({ status: "rejected" })
        .where(eq(matchSuggestions.id, suggestionId));
      return c.json({ status: "rejected" });
    }

    const [[bluesky], [mastodon]] = await Promise.all([
      db.select().from(platformIdentities).where(eq(platformIdentities.id, suggestion.blueskyIdentityId)),
      db.select().from(platformIdentities).where(eq(platformIdentities.id, suggestion.mastodonIdentityId)),
    ]);

    let personId: number;
    if (bluesky?.personId) {
      personId = bluesky.personId;
    } else if (mastodon?.personId) {
      personId = mastodon.personId;
    } else {
      const displayName = bluesky?.displayName || mastodon?.displayName || "Unknown";
      const [result] = await db.insert(persons).values({
        userId,
        displayName,
        autoMatched: false,
        matchConfidence: suggestion.llmConfidence,
      });
      personId = result.insertId;
    }

    await db
      .update(platformIdentities)
      .set({ personId })
      .where(inArray(platformIdentities.id, [suggestion.blueskyIdentityId, suggestion.mastodonIdentityId]));
    await db
      .update(matchSuggestions)
      .set({ status: "confirmed", personId })
      .where(eq(matchSuggestions.id, suggestionId));
    await invalidateUserBootstrap(userId);

    return c.json({ status: "confirmed", personId });
  } catch (err) {
    console.error("Error processing suggestion:", err);
    return c.json({ error: "Failed to process suggestion" }, 500);
  }
});

apiApp.post("/api/graph/identities/link", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);
    const userId = session.userId;

    const { identityIds } = await c.req.json();
    if (!Array.isArray(identityIds) || identityIds.length < 2) {
      return c.json({ error: "Provide at least 2 identity IDs to link" }, 400);
    }

    const identities = await db
      .select()
      .from(platformIdentities)
      .where(and(inArray(platformIdentities.id, identityIds), eq(platformIdentities.userId, userId)));
    if (identities.length < 2) {
      return c.json({ error: "Could not find the specified identities" }, 404);
    }

    const existingPersonId = identities.find((i) => i.personId)?.personId;
    let personId: number;
    if (existingPersonId) {
      personId = existingPersonId;
    } else {
      const displayName = identities.find((i) => i.displayName)?.displayName || "Unknown";
      const [result] = await db.insert(persons).values({ userId, displayName, autoMatched: false });
      personId = result.insertId;
    }

    await db
      .update(platformIdentities)
      .set({ personId })
      .where(
        and(
          inArray(platformIdentities.id, identities.map((i) => i.id)),
          eq(platformIdentities.userId, userId),
        ),
      );
    await invalidateUserBootstrap(userId);

    return c.json({ personId });
  } catch (err) {
    console.error("Error linking identities:", err);
    return c.json({ error: "Failed to link identities" }, 500);
  }
});

apiApp.post("/api/graph/identities/unlink", async (c) => {
  try {
    const session = await requireSession(c);
    if (!session) return unauthorizedResponse(c);
    const userId = session.userId;

    const { identityId } = await c.req.json();
    if (!identityId) return c.json({ error: "Missing identityId" }, 400);

    const [identity] = await db
      .select()
      .from(platformIdentities)
      .where(and(eq(platformIdentities.id, identityId), eq(platformIdentities.userId, userId)));
    if (!identity) return c.json({ error: "Identity not found" }, 404);

    const personId = identity.personId;
    await db
      .update(platformIdentities)
      .set({ personId: null })
      .where(eq(platformIdentities.id, identityId));

    if (personId) {
      const remaining = await db
        .select({ id: platformIdentities.id })
        .from(platformIdentities)
        .where(eq(platformIdentities.personId, personId));
      if (remaining.length === 0) {
        await db.delete(persons).where(eq(persons.id, personId));
      }
    }

    await invalidateUserBootstrap(userId);
    return c.json({ unlinked: true });
  } catch (err) {
    console.error("Error unlinking identity:", err);
    return c.json({ error: "Failed to unlink identity" }, 500);
  }
});

// ── Identity avatar refresh ────────────────────────────────

apiApp.post("/api/identities/:id/refresh", async (c) => {
  const session = await requireSession(c);
  if (!session) return unauthorizedResponse(c);
  const userId = session.userId;

  const identityId = parseInt(c.req.param("id"), 10);
  if (Number.isNaN(identityId)) return c.json({ error: "Invalid identity ID" }, 400);

  const [identity] = await db
    .select()
    .from(platformIdentities)
    .where(and(eq(platformIdentities.id, identityId), eq(platformIdentities.userId, userId)))
    .limit(1);
  if (!identity) return c.json({ error: "Identity not found" }, 404);

  let avatarUrl: string | null = identity.avatarUrl ?? null;
  let displayName: string | null = identity.displayName ?? null;

  try {
    if (identity.platform === "bluesky" && identity.did) {
      const agent = await getServerBlueskyAgent(userId);
      if (agent) {
        const res = await agent.getProfile({ actor: identity.did });
        const data = res.data as { avatar?: string; displayName?: string };
        avatarUrl = data.avatar || null;
        displayName = data.displayName || identity.displayName || null;
      }
    } else if (identity.platform === "mastodon") {
      const [account] = await db
        .select()
        .from(connectedAccounts)
        .where(and(eq(connectedAccounts.userId, userId), eq(connectedAccounts.platform, "mastodon")))
        .limit(1);
      if (account?.accessToken && account.instanceUrl) {
        const acct = identity.handle.replace(/^@/, "");
        const r = await instanceRequest(
          account.instanceUrl,
          `/api/v1/accounts/lookup?acct=${encodeURIComponent(acct)}`,
          { headers: { Authorization: `Bearer ${account.accessToken}` } },
        );
        if (r.ok) {
          const data = (await r.json()) as { avatar?: string; display_name?: string };
          avatarUrl = data.avatar || null;
          displayName = data.display_name || identity.displayName || null;
        }
      }
    }
  } catch (err) {
    console.error("[identities/refresh] platform fetch failed", err);
  }

  if (avatarUrl !== identity.avatarUrl || displayName !== identity.displayName) {
    await db
      .update(platformIdentities)
      .set({ avatarUrl, displayName })
      .where(eq(platformIdentities.id, identityId));
    await invalidateUserBootstrap(userId);
  }

  return c.json({ avatarUrl, displayName });
});

// ── Legacy /identities/lookup read-only redirect ───────────

apiApp.get("/identities/lookup", async (c) => {
  const session = await requireSession(c);
  if (!session) return c.redirect("/login");
  const userId = session.userId;

  const platform = c.req.query("platform");
  const did = c.req.query("did")?.trim() || null;
  const handle = c.req.query("handle")?.trim() || null;
  if ((platform !== "bluesky" && platform !== "mastodon") || !handle) {
    return c.redirect("/mentions");
  }

  let identity: { id: number; personId: number | null } | undefined;
  if (platform === "bluesky" && did) {
    [identity] = await db
      .select({ id: platformIdentities.id, personId: platformIdentities.personId })
      .from(platformIdentities)
      .where(
        and(
          eq(platformIdentities.userId, userId),
          eq(platformIdentities.platform, "bluesky"),
          eq(platformIdentities.did, did),
        ),
      )
      .limit(1);
  }
  if (!identity) {
    [identity] = await db
      .select({ id: platformIdentities.id, personId: platformIdentities.personId })
      .from(platformIdentities)
      .where(
        and(
          eq(platformIdentities.userId, userId),
          eq(platformIdentities.platform, platform),
          eq(platformIdentities.handle, handle),
        ),
      )
      .limit(1);
  }

  if (identity?.personId) return c.redirect(`/persons/${identity.personId}`);
  if (identity) return c.redirect(`/identities/${identity.id}`);
  const actor = platform === "bluesky" ? did || handle : handle;
  return c.redirect(`/identities/${encodeURIComponent(`${platform}:${actor}`)}`);
});
