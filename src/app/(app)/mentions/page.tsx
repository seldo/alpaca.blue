"use client";

// Mentions feed: fetches Bluesky notifications (1 listNotifications call +
// parallel getPosts batches) and Mastodon notifications (1 combined call) in
// parallel, then interleaves mention posts and grouped reactions newest-first.

import { useCallback, useEffect, useMemo } from "react";
import { PullToRefresh } from "@/components/PullToRefresh";
import { ProgressiveFeed } from "@/components/ProgressiveFeed";
import { useClientFeed, type FeedClients } from "@/lib/client/useClientFeed";
import { fetchMastodonMentionsAndReactions } from "@/lib/client/mastodon";
import { getIdentityMap, enrichReactor } from "@/lib/client/identities";
import { ClientActionsContext } from "@/lib/client/ClientActionsContext";
import { PostCard } from "@/components/PostCard";
import { ReactionCard } from "@/components/ReactionCard";
import { groupReactions, type RawReaction, type ReactionGroup } from "@/lib/reactions";
import type { ClientPost } from "@/lib/client/types";

type FeedItem =
  | { sortKey: string; kind: "post"; data: ClientPost }
  | { sortKey: string; kind: "reaction"; data: ReactionGroup };

export default function MentionsPage() {
  const fetchAll = useCallback(
    async (c: FeedClients): Promise<{ posts: ClientPost[]; extra: ReactionGroup[] }> => {
      const [settled, map] = await Promise.all([
        Promise.allSettled([
          c.bluesky
            ? c.bluesky.getMentionsAndReactions()
            : Promise.resolve({ mentions: [] as ClientPost[], reactions: [] as RawReaction[] }),
          c.mastodon
            ? fetchMastodonMentionsAndReactions(c.mastodon)
            : Promise.resolve({ mentions: [] as ClientPost[], reactions: [] as RawReaction[] }),
        ]),
        getIdentityMap(),
      ]);

      const posts: ClientPost[] = [];
      const rawReactions: RawReaction[] = [];
      for (const r of settled) {
        if (r.status === "fulfilled") {
          posts.push(...r.value.mentions);
          rawReactions.push(...r.value.reactions);
        } else {
          console.error("[mentions] fetch failed:", r.reason);
        }
      }

      for (const r of rawReactions) enrichReactor(r.reactor, map);
      return { posts, extra: groupReactions(rawReactions) };
    },
    [],
  );

  const { posts, extra: reactionGroups, newCount, loading, fetching, error, refresh, showNew, actions } =
    useClientFeed<ReactionGroup[]>({ feed: "mentions", fetchAll, pollMs: 30_000 });

  const items = useMemo<FeedItem[]>(() => {
    const arr: FeedItem[] = [
      ...posts.map((p) => ({ sortKey: p.postedAt, kind: "post" as const, data: p })),
      ...(reactionGroups ?? []).map((g) => ({ sortKey: g.latestAt, kind: "reaction" as const, data: g })),
    ];
    return arr.sort((a, b) => b.sortKey.localeCompare(a.sortKey));
  }, [posts, reactionGroups]);

  useEffect(() => {
    function onRefresh() { refresh(); }
    window.addEventListener("feed:refresh", onRefresh);
    return () => window.removeEventListener("feed:refresh", onRefresh);
  }, [refresh]);

  const renderItem = useCallback((item: FeedItem) => {
    return item.kind === "reaction" ? (
      <ReactionCard key={item.data.id} group={item.data} />
    ) : (
      <PostCard key={`${item.data.platform}-${item.data.platformPostId}`} post={item.data} />
    );
  }, []);

  return (
    <>
      <PullToRefresh onRefresh={refresh} refreshing={fetching} />

      {newCount > 0 && (
        <div className="new-posts-pill-wrap">
          <button className="new-posts-pill" onClick={showNew}>
            ↑ {newCount} new {newCount === 1 ? "mention" : "mentions"}
          </button>
        </div>
      )}

      {error && (
        <p className="text-muted" style={{ textAlign: "center", padding: "8px 0", color: "var(--color-error, #c0392b)" }}>
          {error}
        </p>
      )}

      {loading && <div className="spinner-container"><div className="spinner" /></div>}

      {!loading && items.length === 0 && (
        <p className="text-muted" style={{ textAlign: "center", padding: "24px 0" }}>No mentions or reactions yet.</p>
      )}

      {!loading && items.length > 0 && (
        <ClientActionsContext.Provider value={actions}>
          <ProgressiveFeed items={items} renderItem={renderItem} />
        </ClientActionsContext.Provider>
      )}
    </>
  );
}
