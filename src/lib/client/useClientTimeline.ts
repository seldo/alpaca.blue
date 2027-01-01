"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClientPost } from "./types";
import { byFeedTimeDesc, feedTime, storeKey } from "./types";
import { fetchMastodonHomeTimeline, type MastodonCredentials } from "./mastodon";
import { mapMastodonStatus, type MastodonStatus } from "./transform";
import type { BlueskyClient } from "./bluesky";
import { sharedClients } from "./clients";
import { putPosts, getRecent } from "./store";
import { mergeTimeline, attachDedupeHashes } from "./dedup";
import { startRealtime } from "./realtime";
import { likePost, repostPost } from "./actions";
import { getIdentityMap, peekIdentityMap, enrichAuthor, type IdentityMap } from "./identities";
import type { ClientActions } from "./ClientActionsContext";

const WINDOW_LIMIT = 300;

function keepNewestPosition(incoming: ClientPost, other: ClientPost): ClientPost {
  if (feedTime(other) <= feedTime(incoming)) return incoming;
  return {
    ...incoming,
    repostOfId: other.repostOfId,
    repostedBy: other.repostedBy ?? null,
    repostedAt: other.repostedAt ?? null,
  };
}

// Reuses existing ClientPost object references when a card's rendered fields
// haven't changed, so React.memo(PostCard) skips re-rendering untouched posts.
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

// Orchestrates the client-side timeline pipeline:
// - Opens IndexedDB and starts platform network refreshes IN PARALLEL on mount.
// - Keeps the 300-post working set in memory so Mastodon WSS updates and polls
//   merge incrementally without re-reading all 300 rows from IndexedDB.
// - Exposes a stable ClientActions context value so PostCards don't re-render
//   when credentials finish resolving.
export function useClientTimeline() {
  const [posts, setPosts] = useState<ClientPost[]>([]);
  const [newCount, setNewCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const mastoCreds = useRef<MastodonCredentials | null>(null);
  const bluesky = useRef<BlueskyClient | null>(null);
  // Raw unmerged working set in memory (key → ClientPost) so WSS updates don't
  // need to scan 300 rows out of IndexedDB on every single event.
  const rawMapRef = useRef<Map<string, ClientPost>>(new Map());
  const postsRef = useRef<ClientPost[]>([]);
  const pendingRef = useRef<ClientPost[] | null>(null);
  const inFlight = useRef<Promise<void> | null>(null);
  const wssQueueRef = useRef<MastodonStatus[]>([]);
  const wssTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const mergeInMemory = useCallback((map: IdentityMap | null): ClientPost[] => {
    const timelineOnly: ClientPost[] = [];
    for (const p of rawMapRef.current.values()) {
      if (!p.replyToId) timelineOnly.push(p);
    }
    timelineOnly.sort(byFeedTimeDesc);
    const trimmed = timelineOnly.slice(0, WINDOW_LIMIT);
    if (map) {
      for (const p of trimmed) enrichAuthor(p, map);
    }
    return mergeTimeline(trimmed);
  }, []);

  const upsertInMemory = useCallback((incoming: ClientPost[]) => {
    const store = rawMapRef.current;
    for (const post of incoming) {
      const key = storeKey(post.platform, post.platformPostId);
      const prev = store.get(key);
      store.set(key, prev ? keepNewestPosition(post, prev) : post);
    }
    // Keep the in-memory map bounded to ~400 newest items.
    if (store.size > WINDOW_LIMIT + 100) {
      const sorted = Array.from(store.entries()).sort((a, b) => byFeedTimeDesc(a[1], b[1]));
      rawMapRef.current = new Map(sorted.slice(0, WINDOW_LIMIT));
    }
  }, []);

  const present = useCallback((merged: ClientPost[]) => {
    const reconciled = reconcilePosts(postsRef.current, merged);
    postsRef.current = reconciled;
    pendingRef.current = null;
    setPosts(reconciled);
    setNewCount(0);
  }, []);

  const stash = useCallback(
    (merged: ClientPost[]) => {
      if (postsRef.current.length === 0) return present(merged);
      const shownKeys = new Set(postsRef.current.map((p) => storeKey(p.platform, p.platformPostId)));
      const top = postsRef.current[0] ? feedTime(postsRef.current[0]) : undefined;
      const fresh = merged.filter(
        (p) => !shownKeys.has(storeKey(p.platform, p.platformPostId)) && (!top || feedTime(p) > top),
      );
      if (fresh.length > 0) {
        pendingRef.current = merged;
        setNewCount(fresh.length);
      }
    },
    [present],
  );

  const clientsPromise = useRef<Promise<void> | null>(null);
  const ensureClients = useCallback(() => {
    clientsPromise.current ??= sharedClients()
      .then(({ bluesky: b, mastodon: m }) => {
        bluesky.current = b;
        mastoCreds.current = m;
        setReady(true);
      })
      .catch((err) => {
        clientsPromise.current = null;
        throw err;
      });
    return clientsPromise.current;
  }, []);

  const doRefresh = useCallback(async () => {
    setFetching(true);
    setError(null);
    try {
      await ensureClients();
      const [results, map] = await Promise.all([
        Promise.allSettled([
          bluesky.current ? bluesky.current.getTimeline() : Promise.resolve<ClientPost[]>([]),
          mastoCreds.current ? fetchMastodonHomeTimeline(mastoCreds.current) : Promise.resolve<ClientPost[]>([]),
        ]),
        getIdentityMap(),
      ]);
      const fetched: ClientPost[] = [];
      for (const r of results) {
        if (r.status === "fulfilled") fetched.push(...r.value);
        else console.error("[client-timeline] platform fetch failed:", r.reason);
      }
      if (fetched.length === 0 && results.every((r) => r.status === "rejected")) {
        setError("Failed to load timeline from both platforms.");
      } else {
        upsertInMemory(fetched);
        present(mergeInMemory(map));
        // Persist in background so UI paint never waits on IndexedDB write/prune.
        void putPosts(fetched).catch((e) => console.error("[client-timeline] putPosts failed:", e));
      }
    } catch (err) {
      console.error("[client-timeline] refresh error:", err);
      setError(err instanceof Error ? err.message : "Failed to load timeline");
    } finally {
      setFetching(false);
      setLoading(false);
    }
  }, [ensureClients, upsertInMemory, mergeInMemory, present]);

  const refresh = useCallback((): Promise<void> => {
    inFlight.current ??= doRefresh().finally(() => {
      inFlight.current = null;
    });
    return inFlight.current;
  }, [doRefresh]);

  // Debounced Mastodon WSS ingest: batches bursts of statuses over 150ms and
  // merges in memory without scanning IndexedDB.
  const flushMastodonQueue = useCallback(async () => {
    wssTimerRef.current = null;
    const creds = mastoCreds.current;
    const batch = wssQueueRef.current;
    if (!creds || batch.length === 0) return;
    wssQueueRef.current = [];

    const host = new URL(creds.instanceUrl).hostname;
    const mapped = attachDedupeHashes(batch.map((s) => mapMastodonStatus(s, host)));
    upsertInMemory(mapped);
    const map = peekIdentityMap() ?? (await getIdentityMap());
    stash(mergeInMemory(map));
    void putPosts(mapped).catch(() => {});
  }, [upsertInMemory, mergeInMemory, stash]);

  const ingestMastodon = useCallback(
    (statuses: MastodonStatus[]) => {
      wssQueueRef.current.push(...statuses);
      if (!wssTimerRef.current) {
        wssTimerRef.current = setTimeout(flushMastodonQueue, 150);
      }
    },
    [flushMastodonQueue],
  );

  const pollBluesky = useCallback(async () => {
    if (!bluesky.current) return;
    try {
      const fetched = await bluesky.current.getTimeline();
      upsertInMemory(fetched);
      const map = peekIdentityMap() ?? (await getIdentityMap());
      stash(mergeInMemory(map));
      void putPosts(fetched).catch(() => {});
    } catch (err) {
      console.error("[client-timeline] bluesky poll failed:", err);
    }
  }, [upsertInMemory, mergeInMemory, stash]);

  const showNew = useCallback(() => {
    if (pendingRef.current) present(pendingRef.current);
  }, [present]);

  // Constant context value — reads live refs (or resolves sharedClients lazily)
  // so toggling `ready` never triggers a 300-card re-render wave.
  const actions = useMemo<ClientActions>(() => {
    const getClients = async () => {
      if (bluesky.current || mastoCreds.current) {
        return { bluesky: bluesky.current, mastodon: mastoCreds.current };
      }
      return sharedClients();
    };
    return {
      like: async (post) => likePost(post, await getClients()),
      repost: async (post) => repostPost(post, await getClients()),
    };
  }, []);

  // Run local IndexedDB paint AND network refresh IN PARALLEL on mount.
  useEffect(() => {
    let cancelled = false;
    getRecent(WINDOW_LIMIT)
      .then((cached) => {
        if (cancelled || cached.length === 0) return;
        upsertInMemory(cached);
        // Only paint from IndexedDB if the network refresh hasn't already landed.
        if (postsRef.current.length === 0) {
          present(mergeInMemory(peekIdentityMap()));
          setLoading(false);
        }
      })
      .catch(() => {});

    void refresh();
    return () => {
      cancelled = true;
      if (wssTimerRef.current) clearTimeout(wssTimerRef.current);
    };
  }, [upsertInMemory, mergeInMemory, present, refresh]);

  // Start realtime once clients are resolved.
  useEffect(() => {
    if (!ready) return;
    const stop = startRealtime({
      mastodon: mastoCreds.current,
      bluesky: bluesky.current,
      onMastodonStatuses: ingestMastodon,
      onBlueskyTick: pollBluesky,
    });
    return stop;
  }, [ready, ingestMastodon, pollBluesky]);

  return { posts, newCount, loading, fetching, error, refresh, showNew, actions };
}
