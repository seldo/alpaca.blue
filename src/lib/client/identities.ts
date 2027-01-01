// Client-side identity/person map. Seeded from SSR bootstrap on cold boot (0
// extra round-trips), or downloaded on demand via the slim projection
// `/api/graph/identities?slim=1` after manual identity resolution.

import type { ClientPost } from "./types";
import type { Reactor } from "@/lib/reactions";
import type { BootstrapIdentityData } from "@/lib/server-bootstrap";
import { BlueskyClient } from "./bluesky";
import { fetchMastodonAuthorStatuses, type MastodonCredentials } from "./mastodon";

export interface IdentityInfo {
  id: number; // platformIdentities.id
  personId: number | null;
  personDisplayName: string | null;
}

export interface IdentityMap {
  byHandle: Map<string, IdentityInfo>;
  // Normalized handles of the viewer's own connected accounts (see normHandle).
  myHandles: Set<string>;
}

// Normalizes a handle for "is this me?" matching: lowercase, no leading @.
// Bluesky handles are bare ("seldo.com"); Mastodon are "@user@instance".
function normHandle(handle: string): string {
  return handle.trim().toLowerCase().replace(/^@/, "");
}

let mapPromise: Promise<IdentityMap> | null = null;
let resolvedMap: IdentityMap | null = null;

function buildMapFromSlim(data: {
  persons?: Array<readonly [number, string | null]>;
  identities?: Array<readonly [string, number, number | null]>;
  myHandles?: string[];
}): IdentityMap {
  const byHandle = new Map<string, IdentityInfo>();
  const myHandles = new Set<string>();
  const personName = new Map<number, string | null>();
  for (const [id, name] of data.persons || []) {
    personName.set(id, name);
  }
  for (const [handle, id, personId] of data.identities || []) {
    byHandle.set(handle, {
      id,
      personId,
      personDisplayName: personId !== null ? personName.get(personId) ?? null : null,
    });
  }
  for (const h of data.myHandles || []) {
    if (h) myHandles.add(normHandle(h));
  }
  return { byHandle, myHandles };
}

// Synchronously seeds the identity map from SSR bootstrap data so the very
// first IndexedDB paint has enrichment available with zero network wait.
export function seedIdentityMap(data: BootstrapIdentityData): void {
  if (resolvedMap) return;
  const map = buildMapFromSlim(data);
  resolvedMap = map;
  mapPromise = Promise.resolve(map);
}

// Returns the already-resolved map synchronously if available, else null.
export function peekIdentityMap(): IdentityMap | null {
  return resolvedMap;
}

async function loadMap(): Promise<IdentityMap> {
  const [identitiesRes, accountsRes] = await Promise.allSettled([
    fetch("/api/graph/identities?slim=1"),
    fetch("/api/accounts"),
  ]);
  let persons: Array<readonly [number, string | null]> = [];
  let identities: Array<readonly [string, number, number | null]> = [];
  const myHandles: string[] = [];

  try {
    if (identitiesRes.status === "fulfilled" && identitiesRes.value.ok) {
      const data = await identitiesRes.value.json();
      persons = data.persons || [];
      identities = data.identities || [];
    }
  } catch (err) {
    console.error("[identities] map load failed:", err);
  }
  try {
    if (accountsRes.status === "fulfilled" && accountsRes.value.ok) {
      const accounts: Array<{ handle?: string }> = await accountsRes.value.json();
      for (const a of accounts) if (a.handle) myHandles.push(a.handle);
    }
  } catch (err) {
    console.error("[identities] accounts load failed:", err);
  }

  const map = buildMapFromSlim({ persons, identities, myHandles });
  resolvedMap = map;
  return map;
}

// Cached for the session (the matching results change rarely). Pass force after
// a manual re-resolve to pick up new links.
export function getIdentityMap(force = false): Promise<IdentityMap> {
  if (!mapPromise || force) {
    mapPromise = loadMap();
  }
  return mapPromise;
}

// Links a post's author to its in-app identity + resolved person.
export function enrichAuthor(post: ClientPost, map: IdentityMap): void {
  if (!post.author) return;
  if (map.myHandles.has(normHandle(post.author.handle))) post.author.isSelf = true;
  const info = map.byHandle.get(post.author.handle);
  if (!info) return;
  post.author.id = info.id;
  post.person = info.personId
    ? { id: info.personId, displayName: info.personDisplayName }
    : null;
}

export function enrichReactor(reactor: Reactor, map: IdentityMap): void {
  const info = map.byHandle.get(reactor.handle);
  if (!info) return;
  reactor.platformIdentityId = info.id;
  reactor.personId = info.personId;
}

// Fetches a page of one linked identity's posts directly from its platform.
export async function fetchPostsForIdentity(
  identity: { platform: string; did: string | null; handle: string },
  clients: { bluesky: BlueskyClient | null; mastodon: MastodonCredentials | null },
  opts: { cursor?: string; filter?: string } = {},
): Promise<{ posts: ClientPost[]; cursor: string | null }> {
  if (identity.platform === "bluesky" && clients.bluesky) {
    return clients.bluesky.getAuthorFeed(identity.did || identity.handle, {
      cursor: opts.cursor,
      filter: opts.filter,
    });
  }
  if (identity.platform === "mastodon" && clients.mastodon && identity.did) {
    return fetchMastodonAuthorStatuses(clients.mastodon, identity.did, { maxId: opts.cursor });
  }
  return { posts: [], cursor: null };
}

// Drops the cached map (logout / account change).
export function resetIdentityMap(): void {
  mapPromise = null;
  resolvedMap = null;
}
