"use client";

import { useCallback, useEffect } from "react";
import { useRouter } from "next/navigation";
import { PullToRefresh } from "@/components/PullToRefresh";
import { ProgressiveFeed } from "@/components/ProgressiveFeed";
import { useClientTimeline } from "@/lib/client/useClientTimeline";
import { ClientActionsContext } from "@/lib/client/ClientActionsContext";
import { PostCard } from "@/components/PostCard";
import type { ClientPost } from "@/lib/client/types";

export default function TimelinePage() {
  const router = useRouter();
  const { posts, newCount, loading, fetching, error, refresh, showNew, actions } = useClientTimeline();

  // Compose success and bottom-nav tap-on-active-tab both ask the feed to reload.
  useEffect(() => {
    function onCreated() { setTimeout(refresh, 1000); }
    function onRefresh() { refresh(); }
    window.addEventListener("posts:created", onCreated);
    window.addEventListener("feed:refresh", onRefresh);
    return () => {
      window.removeEventListener("posts:created", onCreated);
      window.removeEventListener("feed:refresh", onRefresh);
    };
  }, [refresh]);

  // No posts and nothing connected → send the user to onboarding.
  useEffect(() => {
    if (!loading && !fetching && posts.length === 0) router.replace("/settings");
  }, [loading, fetching, posts.length, router]);

  const renderPost = useCallback(
    (post: ClientPost) => (
      <PostCard key={`${post.platform}-${post.platformPostId}`} post={post} />
    ),
    [],
  );

  return (
    <>
      <PullToRefresh onRefresh={refresh} refreshing={fetching} />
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
        <p className="text-muted" style={{ textAlign: "center", padding: "8px 0", color: "var(--color-error, #c0392b)" }}>
          {error}
        </p>
      )}

      {loading && <div className="spinner-container"><div className="spinner" /></div>}

      {!loading && (
        <ClientActionsContext.Provider value={actions}>
          <ProgressiveFeed items={posts} renderItem={renderPost} />
        </ClientActionsContext.Provider>
      )}
    </>
  );
}
