import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useRouter } from "@/lib/client/router";
import { PostCard } from "@/components/PostCard";
import type { BlueskyClient } from "@/lib/client/bluesky";
import { fetchMastodonThread, type MastodonCredentials } from "@/lib/client/mastodon";
import { sharedBluesky, sharedMastodon, sharedClients } from "@/lib/client/clients";
import { loadBootstrap } from "@/lib/client/bootstrap";
import { getIdentityMap, peekIdentityMap, enrichAuthor } from "@/lib/client/identities";
import { getPostByKey } from "@/lib/client/store";
import { getInMemoryPost } from "@/lib/client/feed-store";
import { likePost, repostPost } from "@/lib/client/actions";
import { ClientActionsContext, type ClientActions } from "@/lib/client/ClientActionsContext";
import type { ClientPost } from "@/lib/client/types";

export default function PostDetailPage({ rawId }: { rawId: string }) {
  const router = useRouter();
  const idParam = (() => {
    try {
      return decodeURIComponent(rawId);
    } catch {
      return rawId;
    }
  })();

  // Synchronously seed focal post from the persistent feed store → 0ms render!
  const initialPost = useMemo(() => getInMemoryPost(idParam), [idParam]);
  const [post, setPost] = useState<ClientPost | null>(initialPost);
  const [ancestors, setAncestors] = useState<ClientPost[]>([]);
  const [replies, setReplies] = useState<ClientPost[]>([]);
  const [loading, setLoading] = useState(!initialPost);
  const [threadLoading, setThreadLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const bluesky = useRef<BlueskyClient | null>(null);
  const masto = useRef<MastodonCredentials | null>(null);

  const load = useCallback(async () => {
    setError(null);
    setThreadLoading(true);
    let hasSeed = !!getInMemoryPost(idParam);

    const cachePromise = !hasSeed
      ? getPostByKey(idParam)
          .then((cached) => {
            if (!cached) return;
            const map = peekIdentityMap();
            if (map) enrichAuthor(cached, map);
            hasSeed = true;
            setPost((prev) => prev ?? cached);
            setLoading(false);
          })
          .catch(() => {})
      : Promise.resolve();

    try {
      await loadBootstrap();
      const sep = idParam.indexOf(":");
      const platform = idParam.slice(0, sep);
      const platformPostId = idParam.slice(sep + 1);

      let result: { ancestors: ClientPost[]; main: ClientPost | null; replies: ClientPost[] };
      const mapPromise = getIdentityMap();
      if (platform === "bluesky") {
        bluesky.current = await sharedBluesky();
        if (!bluesky.current) throw new Error("Bluesky session not found");
        result = await bluesky.current.getPostThread(platformPostId);
      } else if (platform === "mastodon") {
        masto.current = await sharedMastodon();
        if (!masto.current) throw new Error("Mastodon not connected");
        result = await fetchMastodonThread(masto.current, platformPostId);
      } else {
        throw new Error("Unknown post");
      }
      if (!result.main) throw new Error("Post not found");

      const map = await mapPromise;
      for (const p of [result.main, ...result.ancestors, ...result.replies]) enrichAuthor(p, map);
      setPost(result.main);
      setAncestors(result.ancestors);
      setReplies(result.replies);
    } catch (err) {
      await cachePromise;
      if (!hasSeed) {
        setError(err instanceof Error ? err.message : "Failed to load post");
      }
    } finally {
      setLoading(false);
      setThreadLoading(false);
    }
  }, [idParam]);

  useEffect(() => {
    void load();
  }, [load]);

  const actions = useMemo<ClientActions>(() => {
    const getClients = async () => {
      if (bluesky.current || masto.current) {
        return { bluesky: bluesky.current, mastodon: masto.current };
      }
      return sharedClients();
    };
    return {
      like: async (p) => likePost(p, await getClients()),
      repost: async (p) => repostPost(p, await getClients()),
    };
  }, []);

  return (
    <>
      <button className="back-btn" onClick={() => router.back()}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M19 12H5" />
          <polyline points="12 19 5 12 12 5" />
        </svg>
        Back
      </button>

      {loading && (
        <div className="spinner-container">
          <div className="spinner" />
        </div>
      )}

      {error && (
        <p className="error" style={{ textAlign: "center", padding: "40px 0" }}>
          {error}
        </p>
      )}

      {post && (
        <ClientActionsContext.Provider value={actions}>
          <div className="thread-view">
            {ancestors.map((ancestor) => (
              <div
                key={`${ancestor.platform}-${ancestor.platformPostId}`}
                className="thread-ancestor-node"
              >
                <PostCard post={ancestor} />
              </div>
            ))}

            <div className="thread-focal-node">
              <PostCard post={post} />
            </div>

            {threadLoading && replies.length === 0 && (
              <div className="spinner-container">
                <div className="spinner" />
              </div>
            )}

            {replies.length > 0 && (
              <>
                <div className="thread-replies-label">Replies</div>
                {replies.map((reply) => (
                  <PostCard key={`${reply.platform}-${reply.platformPostId}`} post={reply} />
                ))}
              </>
            )}

            {!threadLoading && replies.length === 0 && ancestors.length === 0 && (
              <p className="thread-empty">No replies yet.</p>
            )}
          </div>
        </ClientActionsContext.Provider>
      )}
    </>
  );
}
