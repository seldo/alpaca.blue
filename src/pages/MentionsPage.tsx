import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { PullToRefresh } from "@/components/PullToRefresh";
import { ProgressiveFeed } from "@/components/ProgressiveFeed";
import { ClientActionsContext, type ClientActions } from "@/lib/client/ClientActionsContext";
import { PostCard } from "@/components/PostCard";
import { ReactionCard } from "@/components/ReactionCard";
import { sharedClients } from "@/lib/client/clients";
import { likePost, repostPost } from "@/lib/client/actions";
import {
  ensureMentionsStarted,
  getMentionsSnapshot,
  loadMentions,
  showNewMentions,
  subscribeMentions,
} from "@/lib/client/feed-store";
import type { ReactionGroup } from "@/lib/reactions";
import type { ClientPost } from "@/lib/client/types";

type FeedItem =
  | { sortKey: string; kind: "post"; data: ClientPost }
  | { sortKey: string; kind: "reaction"; data: ReactionGroup };

export default function MentionsPage({ active = true }: { active?: boolean }) {
  const snap = useSyncExternalStore(subscribeMentions, getMentionsSnapshot);

  useEffect(() => {
    ensureMentionsStarted();
  }, []);

  const refresh = useCallback(() => loadMentions(false), []);

  useEffect(() => {
    if (!active) return;
    function onRefresh() {
      void refresh();
    }
    window.addEventListener("feed:refresh", onRefresh);
    return () => window.removeEventListener("feed:refresh", onRefresh);
  }, [active, refresh]);

  const items = useMemo<FeedItem[]>(() => {
    const arr: FeedItem[] = [
      ...snap.posts.map((p) => ({ sortKey: p.postedAt, kind: "post" as const, data: p })),
      ...snap.reactions.map((g) => ({ sortKey: g.latestAt, kind: "reaction" as const, data: g })),
    ];
    return arr.sort((a, b) => b.sortKey.localeCompare(a.sortKey));
  }, [snap.posts, snap.reactions]);

  const actions = useMemo<ClientActions>(() => {
    return {
      like: async (post) => likePost(post, await sharedClients()),
      repost: async (post) => repostPost(post, await sharedClients()),
    };
  }, []);

  const renderItem = useCallback((item: FeedItem) => {
    return item.kind === "reaction" ? (
      <ReactionCard key={item.data.id} group={item.data} />
    ) : (
      <PostCard key={`${item.data.platform}-${item.data.platformPostId}`} post={item.data} />
    );
  }, []);

  return (
    <>
      <PullToRefresh onRefresh={refresh} refreshing={snap.fetching} active={active} />

      {snap.newCount > 0 && (
        <div className="new-posts-pill-wrap">
          <button className="new-posts-pill" onClick={showNewMentions}>
            ↑ {snap.newCount} new {snap.newCount === 1 ? "mention" : "mentions"}
          </button>
        </div>
      )}

      {snap.error && (
        <p
          className="text-muted"
          style={{ textAlign: "center", padding: "8px 0", color: "var(--color-error, #c0392b)" }}
        >
          {snap.error}
        </p>
      )}

      {snap.loading && (
        <div className="spinner-container">
          <div className="spinner" />
        </div>
      )}

      {!snap.loading && items.length === 0 && (
        <p className="text-muted" style={{ textAlign: "center", padding: "24px 0" }}>
          No mentions or reactions yet.
        </p>
      )}

      {!snap.loading && items.length > 0 && (
        <ClientActionsContext.Provider value={actions}>
          <ProgressiveFeed items={items} renderItem={renderItem} />
        </ClientActionsContext.Provider>
      )}
    </>
  );
}
