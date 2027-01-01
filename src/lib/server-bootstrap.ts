import { db } from "@/db";
import { connectedAccounts, persons, platformIdentities, users } from "@/db/schema";
import { eq } from "drizzle-orm";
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
  // Compact tuple arrays to minimize serialized HTML/JSON size:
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

// Loads everything the browser needs for cold boot in a single parallel pass,
// replacing 5-6 separate serverless API calls (auth/me ×2, graph/identities,
// accounts, accounts/credentials, bluesky/credentials, settings).
export async function getServerBootstrap(
  userId: number,
  knownDid?: string,
): Promise<BootstrapPayload | null> {
  // Start all independent reads concurrently. When blueskyDid is in the
  // session cookie, the Upstash Redis credential lookup overlaps with RDS.
  const userPromise = db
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
    .limit(1);

  const accountsPromise = db
    .select({
      platform: connectedAccounts.platform,
      handle: connectedAccounts.handle,
      did: connectedAccounts.did,
      instanceUrl: connectedAccounts.instanceUrl,
      accessToken: connectedAccounts.accessToken,
    })
    .from(connectedAccounts)
    .where(eq(connectedAccounts.userId, userId));

  const personsPromise = db
    .select({ id: persons.id, displayName: persons.displayName })
    .from(persons)
    .where(eq(persons.userId, userId));

  const identitiesPromise = db
    .select({
      id: platformIdentities.id,
      personId: platformIdentities.personId,
      handle: platformIdentities.handle,
    })
    .from(platformIdentities)
    .where(eq(platformIdentities.userId, userId));

  const blueskyEarlyPromise = knownDid
    ? getBrokeredBlueskyCredentials(userId, { knownDid }).catch(() => null)
    : null;

  const [[user], accountRows, personRows, identityRows] = await Promise.all([
    userPromise,
    accountsPromise,
    personsPromise,
    identitiesPromise,
  ]);

  if (!user) return null;

  const bluesky = blueskyEarlyPromise
    ? await blueskyEarlyPromise
    : await getBrokeredBlueskyCredentials(userId, { knownDid: user.blueskyDid }).catch(() => null);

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

  return {
    user: {
      id: user.id,
      blueskyDid: user.blueskyDid,
      blueskyHandle: user.blueskyHandle,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl,
      needsReauth: !bluesky,
    },
    bluesky,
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
}
