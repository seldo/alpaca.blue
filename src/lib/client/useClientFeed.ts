"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClientPost } from "./types";
import { byFeedTimeDesc, feedTime, storeKey } from "./types";
import type { MastodonCredentials } from "./mastodon";
import type { BlueskyClient } from "./bluesky";
import { sharedClients } from "./clients";
import { putPosts, getRecent, type Feed } from "./store";
import { mergeTimeline } from "./dedup";
import { likePost, repostPost } from "./actions";
import { getIdentityMap, peekIdentityMap, enrichAuthor, type IdentityMap } from "./identities";
import type { ClientActions } from "./ClientActionsContext";

export interface FeedClients {
  bluesky: BlueskyClient | null;
  mastodon: MastodonCredentials | null;
}

const WINDOW_LIMIT = 300;

// Generic client feed used by mentions (and any other feed). Supports either
// separate fetchPosts/fetchExtra OR a single combined fetchAll (so Mentions can
// fetch posts + reactions in 1 API call per platform instead of 2).
export function useClientFeed<E = undefined>(opts: {
  feed: Feed;
  fetchPosts?: (clients: FeedClients) => Promise<ClientPost[]>;
  fetchExtra?: (clients: FeedClients) => Promise<E>;
  fetchAll?: (clients: FeedClients) => Promise<{ posts: ClientPost[]; extra: E }>;
  pollMs?: number;
}) {
  const { feed, fetchPosts, fetchExtra, fetchAll, pollMs } = opts;
  const [posts, setPosts] = useState<ClientPost[]>([]);
  const [extra, setExtra] = useState<E | undefined>(undefined);
  const [newCount, setNewCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [fetching, setFetching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  const bluesky = useRef<BlueskyClient | null>(null);
  const masto = useRef<MastodonCredentials | null>(null);
  const rawMapRef = useRef<Map<string, ClientPost>>(new Map());
  const postsRef = useRef<ClientPost[]>([]);
  const pendingRef = useRef<ClientPost[] | null>(null);
  const inFlight = useRef<{ promise: Promise<void>; stash: boolean } | null>(null);

  const upsertAndMerge = useCallback((incoming: ClientPost[], map: IdentityMap | null) => {
    const store = rawMapRef.current;
    for (const p of incoming) {
      store.set(storeKey(p.platform, p.platformPostId), p);
    }
    const all = Array.from(store.values()).sort(byFeedTimeDesc).slice(0, WINDOW_LIMIT);
    if (map) {
      for (const p of all) enrichAuthor(p, map);
    }
    return mergeTimeline(all);
  }, []);

  const present = useCallback((merged: ClientPost[]) => {
    postsRef.current = merged;
    pendingRef.current = null;
    setPosts(merged);
    setNewCount(0);
  }, []);

  const stash = useCallback(
    (merged: ClientPost[]) => {
      if (postsRef.current.length === 0) return present(merged);
      const shown = new Set(postsRef.current.map((p) => storeKey(p.platform, p.platformPostId)));
      const top = postsRef.current[0] ? feedTime(postsRef.current[0]) : undefined;
      const fresh = merged.filter(
        (p) => !shown.has(storeKey(p.platform, p.platformPostId)) && (!top || feedTime(p) > top),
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
        masto.current = m;
        setReady(true);
      })
      .catch((err) => {
        clientsPromise.current = null;
        throw err;
      });
    return clientsPromise.current;
  }, []);

  const run = useCallback(
    async (stashMode: boolean) => {
      if (!stashMode) setFetching(true);
      setError(null);
      try {
        await ensureClients();
        const clients = { bluesky: bluesky.current, mastodon: masto.current };
        let fetched: ClientPost[] = [];
        let extraVal: E | undefined;

        const mapPromise = getIdentityMap();
        if (fetchAll) {
          const res = await fetchAll(clients);
          fetched = res.posts;
          extraVal = res.extra;
        } else {
          const [p, e] = await Promise.all([
            fetchPosts ? fetchPosts(clients) : Promise.resolve<ClientPost[]>([]),
            fetchExtra
              ? fetchExtra(clients).catch((err) => {
                  console.error(`[client-feed:${feed}] extra fetch failed:`, err);
                  return undefined;
                })
              : Promise.resolve(undefined),
          ]);
          fetched = p;
          extraVal = e as E | undefined;
        }

        const map = await mapPromise;
        if (extraVal !== undefined) setExtra(extraVal);
        const merged = upsertAndMerge(fetched, map);
        if (stashMode) stash(merged);
        else present(merged);
        void putPosts(fetched, feed).catch(() => {});
      } catch (err) {
        console.error(`[client-feed:${feed}] error:`, err);
        setError(err instanceof Error ? err.message : "Failed to load");
      } finally {
        setFetching(false);
        setLoading(false);
      }
    },
    [ensureClients, fetchAll, fetchPosts, fetchExtra, feed, upsertAndMerge, present, stash],
  );

  const load = useCallback(
    (stashMode: boolean): Promise<void> => {
      const cur = inFlight.current;
      if (cur) {
        if (stashMode || !cur.stash) return cur.promise;
        return cur.promise.then(() => load(false));
      }
      const promise = run(stashMode).finally(() => {
        if (inFlight.current?.promise === promise) inFlight.current = null;
      });
      inFlight.current = { promise, stash: stashMode };
      return promise;
    },
    [run],
  );

  const refresh = useCallback(() => load(false), [load]);
  const showNew = useCallback(() => {
    if (pendingRef.current) present(pendingRef.current);
  }, [present]);

  // Run local IndexedDB paint and network refresh IN PARALLEL on mount.
  useEffect(() => {
    let cancelled = false;
    getRecent(WINDOW_LIMIT, null, feed)
      .then((cached) => {
        if (cancelled || cached.length === 0) return;
        const merged = upsertAndMerge(cached, peekIdentityMap());
        if (postsRef.current.length === 0) {
          present(merged);
          setLoading(false);
        }
      })
      .catch(() => {});

    void load(false);
    return () => {
      cancelled = true;
    };
  }, [feed, upsertAndMerge, present, load]);

  useEffect(() => {
    if (!pollMs || !ready) return;
    const t = setInterval(() => {
      if (!document.hidden) load(true);
    }, pollMs);
    return () => clearInterval(t);
  }, [pollMs, ready, load]);

  useEffect(() => {
    function handler() {
      setTimeout(() => load(true), 1000);
    }
    window.addEventListener("posts:created", handler);
    return () => window.removeEventListener("posts:created", handler);
  }, [load]);

  const actions = useMemo<ClientActions>(() => {
    const getClients = async () => {
      if (bluesky.current || masto.current) {
        return { bluesky: bluesky.current, mastodon: masto.current };
      }
      return sharedClients();
    };
    return {
      like: async (post) => likePost(post, await getClients()),
      repost: async (post) => repostPost(post, await getClients()),
    };
  }, []);

  return { posts, extra, newCount, loading, fetching, error, refresh, showNew, actions };
}
