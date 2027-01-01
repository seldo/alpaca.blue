import { useEffect, useMemo, useSyncExternalStore } from "react";
import { sharedClients } from "./clients";
import { likePost, repostPost } from "./actions";
import type { ClientActions } from "./ClientActionsContext";
import {
  getTimelineSnapshot,
  refreshTimeline,
  showNewTimelinePosts,
  startFeedStore,
  subscribeTimeline,
} from "./feed-store";

// Thin hook over the session-persistent feed store. Unmounting /timeline never
// drops posts, scroll, or the Mastodon WebSocket connection.
export function useClientTimeline() {
  const snap = useSyncExternalStore(subscribeTimeline, getTimelineSnapshot);

  useEffect(() => {
    startFeedStore();
  }, []);

  const actions = useMemo<ClientActions>(() => {
    return {
      like: async (post) => likePost(post, await sharedClients()),
      repost: async (post) => repostPost(post, await sharedClients()),
    };
  }, []);

  return {
    posts: snap.posts,
    newCount: snap.newCount,
    loading: snap.loading,
    fetching: snap.fetching,
    error: snap.error,
    refresh: () => refreshTimeline(false),
    showNew: showNewTimelinePosts,
    actions,
  };
}
