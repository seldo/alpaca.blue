// Session-persistent external store for Timeline and Mentions.
// - Lives outside route components, so switching tabs or viewing a post and
//   hitting Back never unmounts state, drops the Mastodon WebSocket, or
//   re-fetches timelines from scratch.
// - Uses incremental sync (Mastodon since_id + compact 15-item Bluesky polls).
// - Offloads enrich/sort/dedup/merge to feed.worker.ts.
// - Syncs likes/reposts/new-posts across tabs via BroadcastChannel.
// - Warms Mentions in the background during idle time after Timeline settles.

import type { ClientPost } from "./types";
import { byFeedTimeDesc, feedTime, storeKey } from "./types";
import type { ReactionGroup, RawReaction } from "@/lib/reactions";
import { groupReactions } from "@/lib/reactions";
import {
  fetchMastodonHomeTimeline,
  fetchMastodonMentionsAndReactions,
  type MastodonCredentials,
} from "./mastodon";
import { mapMastodonStatus, type MastodonStatus } from "./transform";
import type { BlueskyClient } from "./bluesky";
import { sharedClients } from "./clients";
import { loadBootstrap } from "./bootstrap";
import { putPosts, getRecent } from "./store";
import { attachDedupeHashes } from "./dedup";
import { startRealtime } from "./realtime";
import { getIdentityMap, peekIdentityMap, enrichReactor } from "./identities";
import { mergePostsOffThread } from "./worker-client";

const WINDOW_LIMIT = 300;
const MENTIONS_POLL_MS = 30_000;

export interface TimelineSnapshot {
  posts: ClientPost[];
  newCount: number;
  loading: boolean;
  fetching: boolean;
  error: string | null;
}

export interface MentionsSnapshot {
  posts: ClientPost[];
  reactions: ReactionGroup[];
  newCount: number;
  loading: boolean;
  fetching: boolean;
  error: string | null;
}

// Compares Mastodon Snowflake numeric string IDs without BigInt parse crashes.
function isNewerSnowflake(candidate: string, current: string | null): boolean {
  if (!current) return true;
  if (candidate.length !== current.length) return candidate.length > current.length;
  return candidate > current;
}

function keepNewestPosition(incoming: ClientPost, other: ClientPost): ClientPost {
  if (feedTime(other) <= feedTime(incoming)) return incoming;
  return {
    ...incoming,
    repostOfId: other.repostOfId,
    repostedBy: other.repostedBy ?? null,
    repostedAt: other.repostedAt ?? null,
  };
}

// Preserves existing ClientPost object references when rendered fields haven't
// changed, so memoized PostCard skips untouched cards.
function reconcilePosts(prev: ClientPost[], next: ClientPost[]): ClientPost[] {
  if (prev.length === 0) return next;
  const prevByKey = new Map<string, ClientPost>();
  for (const p of prev) prevByKey.set(storeKey(p.platform, p.platformPostId), p);
  return next.map((p) => {
    const old = prevByKey.get(storeKey(p.platform, p.platformPostId));
    if (!old) return p;
    if (
      old.likeCount === p.likeCount &&
      old.repostCount === p.repostCount &&
      old.replyCount === p.replyCount &&
      old.viewerLiked === p.viewerLiked &&
      old.viewerReposted === p.viewerReposted &&
      old.repostedAt === p.repostedAt &&
      old.person?.id === p.person?.id &&
      old.author?.id === p.author?.id &&
      old.alsoPostedOn.length === p.alsoPostedOn.length
    ) {
      return old;
    }
    return p;
  });
}

// ── Cross-tab sync ─────────────────────────────────────────

type SyncMessage =
  | { type: "patch"; key: string; partial: Partial<ClientPost> }
  | { type: "created" };

let channel: BroadcastChannel | null = null;
function getChannel(): BroadcastChannel | null {
  if (channel || typeof BroadcastChannel === "undefined") return channel;
  try {
    channel = new BroadcastChannel("alpaca:sync");
    channel.onmessage = (ev: MessageEvent<SyncMessage>) => {
      const msg = ev.data;
      if (msg?.type === "patch") {
        applyLocalPatch(msg.key, msg.partial, false);
      } else if (msg?.type === "created") {
        setTimeout(() => void refreshTimeline(), 1000);
      }
    };
  } catch {
    channel = null;
  }
  return channel;
}

// ── Shared store state ─────────────────────────────────────

let started = false;
let clientsReady = false;
let blueskyRef: BlueskyClient | null = null;
let mastodonRef: MastodonCredentials | null = null;
let stopRealtimeFn: (() => void) | null = null;
let mentionsPollTimer: ReturnType<typeof setInterval> | null = null;
let mentionsWarmed = false;

// Timeline state
const timelineRaw = new Map<string, ClientPost>();
let newestMastodonId: string | null = null;
let timelinePending: ClientPost[] | null = null;
let timelineInFlight: Promise<void> | null = null;
let wssQueue: MastodonStatus[] = [];
let wssTimer: ReturnType<typeof setTimeout> | null = null;
let timelineSnap: TimelineSnapshot = {
  posts: [],
  newCount: 0,
  loading: true,
  fetching: false,
  error: null,
};
const timelineListeners = new Set<() => void>();

// Mentions state
const mentionsRaw = new Map<string, ClientPost>();
let mentionsPending: ClientPost[] | null = null;
let mentionsInFlight: { promise: Promise<void>; stash: boolean } | null = null;
let mentionsSnap: MentionsSnapshot = {
  posts: [],
  reactions: [],
  newCount: 0,
  loading: true,
  fetching: false,
  error: null,
};
const mentionsListeners = new Set<() => void>();

function emitTimeline(next: Partial<TimelineSnapshot>) {
  timelineSnap = { ...timelineSnap, ...next };
  for (const fn of timelineListeners) fn();
}

function emitMentions(next: Partial<MentionsSnapshot>) {
  mentionsSnap = { ...mentionsSnap, ...next };
  for (const fn of mentionsListeners) fn();
}

export function subscribeTimeline(fn: () => void): () => void {
  timelineListeners.add(fn);
  return () => timelineListeners.delete(fn);
}

export function getTimelineSnapshot(): TimelineSnapshot {
  return timelineSnap;
}

export function subscribeMentions(fn: () => void): () => void {
  mentionsListeners.add(fn);
  return () => mentionsListeners.delete(fn);
}

export function getMentionsSnapshot(): MentionsSnapshot {
  return mentionsSnap;
}

// Synchronous lookup for instant /posts/:id rendering without even waiting on IDB.
export function getInMemoryPost(key: string): ClientPost | null {
  for (const p of timelineSnap.posts) {
    if (storeKey(p.platform, p.platformPostId) === key) return p;
  }
  for (const p of mentionsSnap.posts) {
    if (storeKey(p.platform, p.platformPostId) === key) return p;
  }
  return timelineRaw.get(key) ?? mentionsRaw.get(key) ?? null;
}

// Patches a post's viewerLiked / likeCount / viewerReposted / repostCount in
// memory (and notifies other tabs via BroadcastChannel).
export function applyLocalPatch(
  key: string,
  partial: Partial<ClientPost>,
  broadcast = true,
): void {
  const tlRaw = timelineRaw.get(key);
  if (tlRaw) timelineRaw.set(key, { ...tlRaw, ...partial });
  const mnRaw = mentionsRaw.get(key);
  if (mnRaw) mentionsRaw.set(key, { ...mnRaw, ...partial });

  if (timelineSnap.posts.some((p) => storeKey(p.platform, p.platformPostId) === key)) {
    emitTimeline({
      posts: timelineSnap.posts.map((p) =>
        storeKey(p.platform, p.platformPostId) === key ? { ...p, ...partial } : p,
      ),
    });
  }
  if (mentionsSnap.posts.some((p) => storeKey(p.platform, p.platformPostId) === key)) {
    emitMentions({
      posts: mentionsSnap.posts.map((p) =>
        storeKey(p.platform, p.platformPostId) === key ? { ...p, ...partial } : p,
      ),
    });
  }
  if (broadcast) {
    try {
      getChannel()?.postMessage({ type: "patch", key, partial } satisfies SyncMessage);
    } catch { /* ignore */ }
  }
}

export function notifyPostCreated(): void {
  try {
    getChannel()?.postMessage({ type: "created" } satisfies SyncMessage);
  } catch { /* ignore */ }
  setTimeout(() => {
    void refreshTimeline();
    if (mentionsWarmed) void loadMentions(true);
  }, 1000);
}

// ── Timeline internals ─────────────────────────────────────

function upsertTimelineRaw(incoming: ClientPost[]): void {
  for (const post of incoming) {
    const key = storeKey(post.platform, post.platformPostId);
    const prev = timelineRaw.get(key);
    timelineRaw.set(key, prev ? keepNewestPosition(post, prev) : post);

    if (post.platform === "mastodon") {
      // Track highest numeric Mastodon status ID (wrapper repost id or status id)
      const idForCursor = post.repostOfId || post.platformPostId;
      if (/^\d+$/.test(idForCursor) && isNewerSnowflake(idForCursor, newestMastodonId)) {
        newestMastodonId = idForCursor;
      }
    }
  }
  if (timelineRaw.size > WINDOW_LIMIT + 100) {
    const sorted = Array.from(timelineRaw.entries()).sort((a, b) => byFeedTimeDesc(a[1], b[1]));
    timelineRaw.clear();
    for (const [k, v] of sorted.slice(0, WINDOW_LIMIT)) timelineRaw.set(k, v);
  }
}

function presentTimeline(merged: ClientPost[]): void {
  const reconciled = reconcilePosts(timelineSnap.posts, merged);
  timelinePending = null;
  emitTimeline({ posts: reconciled, newCount: 0, loading: false });
}

function stashTimeline(merged: ClientPost[]): void {
  if (timelineSnap.posts.length === 0) {
    presentTimeline(merged);
    return;
  }
  const shown = new Set(timelineSnap.posts.map((p) => storeKey(p.platform, p.platformPostId)));
  const top = timelineSnap.posts[0] ? feedTime(timelineSnap.posts[0]) : undefined;
  const fresh = merged.filter(
    (p) => !shown.has(storeKey(p.platform, p.platformPostId)) && (!top || feedTime(p) > top),
  );
  if (fresh.length > 0) {
    timelinePending = merged;
    emitTimeline({ newCount: fresh.length });
  }
}

export function showNewTimelinePosts(): void {
  if (timelinePending) presentTimeline(timelinePending);
}

async function ensureBootstrappedClients(): Promise<void> {
  if (clientsReady) return;
  await loadBootstrap();
  const c = await sharedClients();
  blueskyRef = c.bluesky;
  mastodonRef = c.mastodon;
  clientsReady = true;

  if (!stopRealtimeFn && (blueskyRef || mastodonRef)) {
    stopRealtimeFn = startRealtime({
      mastodon: mastodonRef,
      bluesky: blueskyRef,
      onMastodonStatuses: ingestMastodonWss,
      onBlueskyTick: pollBlueskyIncremental,
    });
  }
}

async function doRefreshTimeline(fullFetch = false): Promise<void> {
  emitTimeline({ fetching: true, error: null });
  try {
    await ensureBootstrappedClients();
    // Use Mastodon `since_id` when we already have cached timeline posts,
    // falling back to a full 40-item window on initial empty state or forced full.
    const sinceId = !fullFetch && timelineRaw.size > 0 ? newestMastodonId : null;
    const [results, map] = await Promise.all([
      Promise.allSettled([
        blueskyRef ? blueskyRef.getTimeline(50) : Promise.resolve<ClientPost[]>([]),
        mastodonRef
          ? fetchMastodonHomeTimeline(mastodonRef, { limit: 40, sinceId })
          : Promise.resolve<ClientPost[]>([]),
      ]),
      getIdentityMap(),
    ]);

    const fetched: ClientPost[] = [];
    for (const r of results) {
      if (r.status === "fulfilled") fetched.push(...r.value);
      else console.error("[feed-store] timeline platform fetch failed:", r.reason);
    }

    if (fetched.length === 0 && results.every((r) => r.status === "rejected")) {
      emitTimeline({ error: "Failed to load timeline from both platforms." });
    } else {
      upsertTimelineRaw(fetched);
      const merged = await mergePostsOffThread(Array.from(timelineRaw.values()), map, {
        excludeReplies: true,
        limit: WINDOW_LIMIT,
      });
      presentTimeline(merged);
      void putPosts(fetched, "timeline").catch(() => {});
      scheduleMentionsWarmup();
    }
  } catch (err) {
    console.error("[feed-store] timeline refresh error:", err);
    emitTimeline({ error: err instanceof Error ? err.message : "Failed to load timeline" });
  } finally {
    emitTimeline({ fetching: false, loading: false });
  }
}

export function refreshTimeline(fullFetch = false): Promise<void> {
  timelineInFlight ??= doRefreshTimeline(fullFetch).finally(() => {
    timelineInFlight = null;
  });
  return timelineInFlight;
}

function ingestMastodonWss(statuses: MastodonStatus[]): void {
  wssQueue.push(...statuses);
  if (!wssTimer) {
    wssTimer = setTimeout(async () => {
      wssTimer = null;
      const creds = mastodonRef;
      const batch = wssQueue;
      if (!creds || batch.length === 0) return;
      wssQueue = [];
      const host = new URL(creds.instanceUrl).hostname;
      const mapped = attachDedupeHashes(batch.map((s) => mapMastodonStatus(s, host)));
      upsertTimelineRaw(mapped);
      const map = peekIdentityMap() ?? (await getIdentityMap());
      const merged = await mergePostsOffThread(Array.from(timelineRaw.values()), map, {
        excludeReplies: true,
        limit: WINDOW_LIMIT,
      });
      stashTimeline(merged);
      void putPosts(mapped, "timeline").catch(() => {});
    }, 150);
  }
}

async function pollBlueskyIncremental(): Promise<void> {
  if (!blueskyRef) return;
  try {
    const fetched = await blueskyRef.getTimelineIncremental(new Set(timelineRaw.keys()));
    if (fetched.length === 0) return;
    upsertTimelineRaw(fetched);
    const map = peekIdentityMap() ?? (await getIdentityMap());
    const merged = await mergePostsOffThread(Array.from(timelineRaw.values()), map, {
      excludeReplies: true,
      limit: WINDOW_LIMIT,
    });
    stashTimeline(merged);
    void putPosts(fetched, "timeline").catch(() => {});
  } catch (err) {
    console.error("[feed-store] bluesky incremental poll failed:", err);
  }
}

// ── Mentions internals ─────────────────────────────────────

function presentMentions(merged: ClientPost[], reactions?: ReactionGroup[]): void {
  const reconciled = reconcilePosts(mentionsSnap.posts, merged);
  mentionsPending = null;
  emitMentions({
    posts: reconciled,
    ...(reactions !== undefined ? { reactions } : {}),
    newCount: 0,
    loading: false,
  });
}

function stashMentions(merged: ClientPost[], reactions?: ReactionGroup[]): void {
  if (mentionsSnap.posts.length === 0) {
    presentMentions(merged, reactions);
    return;
  }
  const shown = new Set(mentionsSnap.posts.map((p) => storeKey(p.platform, p.platformPostId)));
  const top = mentionsSnap.posts[0] ? feedTime(mentionsSnap.posts[0]) : undefined;
  const fresh = merged.filter(
    (p) => !shown.has(storeKey(p.platform, p.platformPostId)) && (!top || feedTime(p) > top),
  );
  if (reactions !== undefined) emitMentions({ reactions });
  if (fresh.length > 0) {
    mentionsPending = merged;
    emitMentions({ newCount: fresh.length });
  }
}

export function showNewMentions(): void {
  if (mentionsPending) presentMentions(mentionsPending);
}

async function doLoadMentions(stashMode: boolean): Promise<void> {
  if (!stashMode) emitMentions({ fetching: true });
  emitMentions({ error: null });
  try {
    await ensureBootstrappedClients();
    const [settled, map] = await Promise.all([
      Promise.allSettled([
        blueskyRef
          ? blueskyRef.getMentionsAndReactions()
          : Promise.resolve({ mentions: [] as ClientPost[], reactions: [] as RawReaction[] }),
        mastodonRef
          ? fetchMastodonMentionsAndReactions(mastodonRef)
          : Promise.resolve({ mentions: [] as ClientPost[], reactions: [] as RawReaction[] }),
      ]),
      getIdentityMap(),
    ]);

    const fetchedPosts: ClientPost[] = [];
    const rawReactions: RawReaction[] = [];
    for (const r of settled) {
      if (r.status === "fulfilled") {
        fetchedPosts.push(...r.value.mentions);
        rawReactions.push(...r.value.reactions);
      } else {
        console.error("[feed-store] mentions fetch failed:", r.reason);
      }
    }

    for (const p of fetchedPosts) mentionsRaw.set(storeKey(p.platform, p.platformPostId), p);
    for (const r of rawReactions) enrichReactor(r.reactor, map);
    const grouped = groupReactions(rawReactions);

    const merged = await mergePostsOffThread(Array.from(mentionsRaw.values()), map, {
      excludeReplies: false,
      limit: WINDOW_LIMIT,
    });
    if (stashMode) stashMentions(merged, grouped);
    else presentMentions(merged, grouped);
    mentionsWarmed = true;
    void putPosts(fetchedPosts, "mentions").catch(() => {});
  } catch (err) {
    console.error("[feed-store] mentions error:", err);
    emitMentions({ error: err instanceof Error ? err.message : "Failed to load mentions" });
  } finally {
    emitMentions({ fetching: false, loading: false });
  }
}

export function loadMentions(stashMode = false): Promise<void> {
  const cur = mentionsInFlight;
  if (cur) {
    if (stashMode || !cur.stash) return cur.promise;
    return cur.promise.then(() => loadMentions(false));
  }
  const promise = doLoadMentions(stashMode).finally(() => {
    if (mentionsInFlight?.promise === promise) mentionsInFlight = null;
  });
  mentionsInFlight = { promise, stash: stashMode };
  return promise;
}

export function ensureMentionsStarted(): void {
  if (!mentionsWarmed && mentionsRaw.size === 0) {
    getRecent(WINDOW_LIMIT, null, "mentions")
      .then(async (cached) => {
        if (cached.length === 0 || mentionsSnap.posts.length > 0) return;
        for (const p of cached) mentionsRaw.set(storeKey(p.platform, p.platformPostId), p);
        const merged = await mergePostsOffThread(cached, peekIdentityMap(), {
          excludeReplies: false,
          limit: WINDOW_LIMIT,
        });
        if (mentionsSnap.posts.length === 0) presentMentions(merged);
      })
      .catch(() => {});
    void loadMentions(false);
  }
  if (!mentionsPollTimer) {
    mentionsPollTimer = setInterval(() => {
      if (!document.hidden) void loadMentions(true);
    }, MENTIONS_POLL_MS);
  }
}

function scheduleMentionsWarmup(): void {
  if (mentionsWarmed) return;
  const run = () => {
    if (mentionsWarmed || document.hidden) return;
    ensureMentionsStarted();
  };
  if (typeof requestIdleCallback !== "undefined") {
    requestIdleCallback(run, { timeout: 2500 });
  } else {
    setTimeout(run, 1500);
  }
}

// ── Boot & Reset ───────────────────────────────────────────

// Starts the session store once: opens IndexedDB immediately (0ms network wait)
// while booting /api/bootstrap + platform refreshes in parallel.
export function startFeedStore(): void {
  if (started) return;
  started = true;
  getChannel();

  // Instant paint from IndexedDB in parallel with /api/bootstrap + platform fetch.
  getRecent(WINDOW_LIMIT, null, "timeline")
    .then(async (cached) => {
      if (cached.length === 0) return;
      upsertTimelineRaw(cached);
      if (timelineSnap.posts.length === 0) {
        const merged = await mergePostsOffThread(cached, peekIdentityMap(), {
          excludeReplies: true,
          limit: WINDOW_LIMIT,
        });
        if (timelineSnap.posts.length === 0) presentTimeline(merged);
      }
    })
    .catch(() => {});

  void refreshTimeline(false);
}

export function resetFeedStore(): void {
  started = false;
  clientsReady = false;
  blueskyRef = null;
  mastodonRef = null;
  stopRealtimeFn?.();
  stopRealtimeFn = null;
  if (mentionsPollTimer) {
    clearInterval(mentionsPollTimer);
    mentionsPollTimer = null;
  }
  if (wssTimer) {
    clearTimeout(wssTimer);
    wssTimer = null;
  }
  wssQueue = [];
  mentionsWarmed = false;
  timelineRaw.clear();
  mentionsRaw.clear();
  newestMastodonId = null;
  timelinePending = null;
  mentionsPending = null;
  timelineInFlight = null;
  mentionsInFlight = null;
  emitTimeline({ posts: [], newCount: 0, loading: true, fetching: false, error: null });
  emitMentions({ posts: [], reactions: [], newCount: 0, loading: true, fetching: false, error: null });
}
