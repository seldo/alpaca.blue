import { db } from "@/db";
import { connectedAccounts, persons, platformIdentities, users } from "@/db/schema";
import { eq } from "drizzle-orm";
import { redis, KEY_PREFIX } from "./redis";
import { getBrokeredBlueskyCredentials, type BrokeredBlueskyCredentials } from "./bluesky-server";

export interface BootstrapUser {
  id: number;
  blueskyDid: string;
  blueskyHandle: string;
  displayName: string | null;
  avatarUrl: string | null;
  needsReauth: boolean;
}

export interface BootstrapMastodonCreds {
  handle: string;
  accountId: string | null;
  instanceUrl: string;
  accessToken: string;
}

export interface BootstrapIdentityData {
  // Compact tuple arrays to minimize serialized JSON size:
  // persons: [personId, displayName]
  // identities: [handle, identityId, personId]
  persons: Array<[number, string | null]>;
  identities: Array<[string, number, number | null]>;
  myHandles: string[];
}

export interface BootstrapPayload {
  user: BootstrapUser;
  bluesky: BrokeredBlueskyCredentials | null;
  mastodon: BootstrapMastodonCreds | null;
  identityData: BootstrapIdentityData;
  settings: { repostFanout: boolean };
}

// Stored in Upstash Redis at `${KEY_PREFIX}user:bootstrap:${userId}`.
// Excludes the rotating Bluesky token (which lives in `bluesky:session:{did}`
// and is read in the same MGET).
export interface CachedUserBootstrap {
  user: Omit<BootstrapUser, "needsReauth">;
  mastodon: BootstrapMastodonCreds | null;
  identityData: BootstrapIdentityData;
  settings: { repostFanout: boolean };
}

const BOOTSTRAP_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const EXPIRY_MARGIN_MS = 120_000;

export function userBootstrapKey(userId: number): string {
  return `${KEY_PREFIX}user:bootstrap:${userId}`;
}

export async function invalidateUserBootstrap(userId: number): Promise<void> {
  await redis.del(userBootstrapKey(userId)).catch(() => {});
}

// Builds the per-user bootstrap blob from MariaDB and writes it to Upstash Redis.
export async function buildAndCacheUserBootstrap(userId: number): Promise<CachedUserBootstrap | null> {
  const [[user], accountRows, personRows, identityRows] = await Promise.all([
    db
      .select({
        id: users.id,
        blueskyDid: users.blueskyDid,
        blueskyHandle: users.blueskyHandle,
        displayName: users.displayName,
        avatarUrl: users.avatarUrl,
        repostFanout: users.repostFanout,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
    db
      .select({
        platform: connectedAccounts.platform,
        handle: connectedAccounts.handle,
        did: connectedAccounts.did,
        instanceUrl: connectedAccounts.instanceUrl,
        accessToken: connectedAccounts.accessToken,
      })
      .from(connectedAccounts)
      .where(eq(connectedAccounts.userId, userId)),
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

  if (!user) return null;

  const mastoRow = accountRows.find((a) => a.platform === "mastodon");
  const mastodon: BootstrapMastodonCreds | null =
    mastoRow?.accessToken && mastoRow.instanceUrl
      ? {
          handle: mastoRow.handle,
          accountId: mastoRow.did,
          instanceUrl: mastoRow.instanceUrl,
          accessToken: mastoRow.accessToken,
        }
      : null;

  const blob: CachedUserBootstrap = {
    user: {
      id: user.id,
      blueskyDid: user.blueskyDid,
      blueskyHandle: user.blueskyHandle,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl,
    },
    mastodon,
    identityData: {
      persons: personRows.map((p) => [p.id, p.displayName ?? null]),
      identities: identityRows.map((i) => [i.handle, i.id, i.personId ?? null]),
      myHandles: accountRows.map((a) => a.handle).filter(Boolean),
    },
    settings: {
      repostFanout: user.repostFanout ?? true,
    },
  };

  // Write-through to Upstash Redis (best-effort so Redis hiccups never break login).
  await redis.set(userBootstrapKey(userId), blob, { ex: BOOTSTRAP_TTL_SECONDS }).catch(() => {});
  return blob;
}

interface RawSavedBlueskySession {
  tokenSet?: {
    aud?: string;
    access_token?: string;
    expires_at?: string;
  };
  dpopJwk?: Record<string, unknown>;
}

function parseFreshBluesky(did: string, raw: RawSavedBlueskySession | null | undefined): BrokeredBlueskyCredentials | null {
  if (!raw?.tokenSet?.access_token || !raw.tokenSet.aud || !raw.dpopJwk) return null;
  const exp = raw.tokenSet.expires_at;
  if (exp) {
    const expMs = Date.parse(exp);
    if (!Number.isFinite(expMs) || expMs <= Date.now() + EXPIRY_MARGIN_MS) return null;
  }
  return {
    did,
    pdsUrl: raw.tokenSet.aud,
    accessToken: raw.tokenSet.access_token,
    dpopPrivateJwk: raw.dpopJwk,
    expiresAt: exp ?? null,
  };
}

// Loads everything the browser needs for cold boot.
// Fast path: 1 Upstash MGET (zero MariaDB queries, zero NodeOAuthClient init).
// Fallback: reads MariaDB (populating Redis) and/or refreshes Bluesky token.
export async function getServerBootstrap(
  userId: number,
  knownDid?: string,
): Promise<BootstrapPayload | null> {
  // Fast path: when blueskyDid is in the session cookie, fetch both blobs in 1 MGET.
  if (knownDid) {
    const [cachedUser, cachedBsky] = await redis
      .mget<[CachedUserBootstrap | null, RawSavedBlueskySession | null]>(
        userBootstrapKey(userId),
        `${KEY_PREFIX}bluesky:session:${knownDid}`,
      )
      .catch(() => [null, null] as [null, null]);

    const freshBsky = parseFreshBluesky(knownDid, cachedBsky);
    if (cachedUser && freshBsky) {
      return {
        user: { ...cachedUser.user, needsReauth: false },
        bluesky: freshBsky,
        mastodon: cachedUser.mastodon,
        identityData: cachedUser.identityData,
        settings: cachedUser.settings,
      };
    }

    // Partial hit: reuse whichever side is already warm.
    const [userBlob, bluesky] = await Promise.all([
      cachedUser ? Promise.resolve(cachedUser) : buildAndCacheUserBootstrap(userId),
      freshBsky
        ? Promise.resolve(freshBsky)
        : getBrokeredBlueskyCredentials(userId, { knownDid }).catch(() => null),
    ]);
    if (!userBlob) return null;
    return {
      user: { ...userBlob.user, needsReauth: !bluesky },
      bluesky,
      mastodon: userBlob.mastodon,
      identityData: userBlob.identityData,
      settings: userBlob.settings,
    };
  }

  // Legacy cookie without blueskyDid: check Redis for user blob first, then RDS.
  const cachedUser = await redis
    .get<CachedUserBootstrap>(userBootstrapKey(userId))
    .catch(() => null);
  const userBlob = cachedUser ?? (await buildAndCacheUserBootstrap(userId));
  if (!userBlob) return null;

  const bluesky = await getBrokeredBlueskyCredentials(userId, {
    knownDid: userBlob.user.blueskyDid,
  }).catch(() => null);

  return {
    user: { ...userBlob.user, needsReauth: !bluesky },
    bluesky,
    mastodon: userBlob.mastodon,
    identityData: userBlob.identityData,
    settings: userBlob.settings,
  };
}
