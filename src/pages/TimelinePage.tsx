import { useCallback, useEffect } from "react";
import { useRouter } from "@/lib/client/router";
import { PullToRefresh } from "@/components/PullToRefresh";
import { ProgressiveFeed } from "@/components/ProgressiveFeed";
import { useClientTimeline } from "@/lib/client/useClientTimeline";
import { ClientActionsContext } from "@/lib/client/ClientActionsContext";
import { PostCard } from "@/components/PostCard";
import type { ClientPost } from "@/lib/client/types";

export default function TimelinePage({ active = true }: { active?: boolean }) {
  const router = useRouter();
  const { posts, newCount, loading, fetching, error, refresh, showNew, actions } =
    useClientTimeline();

  useEffect(() => {
    if (!active) return;
    function onRefresh() {
      void refresh();
    }
    window.addEventListener("feed:refresh", onRefresh);
    return () => window.removeEventListener("feed:refresh", onRefresh);
  }, [active, refresh]);

  // No posts and nothing connected → send the user to onboarding.
  useEffect(() => {
    if (active && !loading && !fetching && posts.length === 0) {
      router.replace("/settings");
    }
  }, [active, loading, fetching, posts.length, router]);

  const renderPost = useCallback(
    (post: ClientPost) => (
      <PostCard key={`${post.platform}-${post.platformPostId}`} post={post} />
    ),
    [],
  );

  return (
    <>
      <PullToRefresh onRefresh={refresh} refreshing={fetching} active={active} />
      <button
        className="create-post-trigger"
        onClick={() => window.dispatchEvent(new CustomEvent("compose:open"))}
      >
        What&apos;s up?
      </button>

      {newCount > 0 && (
        <div className="new-posts-pill-wrap">
          <button className="new-posts-pill" onClick={showNew}>
            ↑ {newCount} new {newCount === 1 ? "post" : "posts"}
          </button>
        </div>
      )}

      {error && (
        <p
          className="text-muted"
          style={{ textAlign: "center", padding: "8px 0", color: "var(--color-error, #c0392b)" }}
        >
          {error}
        </p>
      )}

      {loading && (
        <div className="spinner-container">
          <div className="spinner" />
        </div>
      )}

      {!loading && (
        <ClientActionsContext.Provider value={actions}>
          <ProgressiveFeed items={posts} renderItem={renderPost} />
        </ClientActionsContext.Provider>
      )}
    </>
  );
}
