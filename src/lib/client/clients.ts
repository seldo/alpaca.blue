// Lazy, session-shared platform clients. Created once (or seeded directly from
// the SSR bootstrap payload) and reused across all pages, hooks, compose, and
// mirror resolution so navigating never re-fetches credentials.

import { BlueskyClient, type BlueskyCredentials } from "./bluesky";
import { getMastodonCredentials, type MastodonCredentials } from "./mastodon";

let mastoPromise: Promise<MastodonCredentials | null> | null = null;
let mastoSeeded = false;

export function seedMastodonCredentials(creds: MastodonCredentials | null): void {
  if (mastoSeeded) return;
  mastoSeeded = true;
  mastoPromise = Promise.resolve(creds);
}

export function seedClients(creds: {
  bluesky: BlueskyCredentials | null;
  mastodon: MastodonCredentials | null;
}): void {
  BlueskyClient.seed(creds.bluesky);
  seedMastodonCredentials(creds.mastodon);
}

// BlueskyClient.create() already returns the one shared instance.
export function sharedBluesky(): Promise<BlueskyClient | null> {
  return BlueskyClient.create();
}

export function sharedMastodon(): Promise<MastodonCredentials | null> {
  if (!mastoPromise) {
    const p = getMastodonCredentials();
    mastoPromise = p;
    p.catch(() => {
      if (mastoPromise === p) mastoPromise = null;
    });
  }
  return mastoPromise;
}

// Resolves both platform clients in parallel.
export async function sharedClients(): Promise<{
  bluesky: BlueskyClient | null;
  mastodon: MastodonCredentials | null;
}> {
  const [bluesky, mastodon] = await Promise.all([sharedBluesky(), sharedMastodon()]);
  return { bluesky, mastodon };
}

export function resetSharedClients(): void {
  mastoPromise = null;
  mastoSeeded = false;
  BlueskyClient.resetShared();
}
