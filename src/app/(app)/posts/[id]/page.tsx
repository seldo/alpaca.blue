"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useParams, useRouter } from "next/navigation";
import { PostCard } from "@/components/PostCard";
import type { BlueskyClient } from "@/lib/client/bluesky";
import { fetchMastodonThread, type MastodonCredentials } from "@/lib/client/mastodon";
import { sharedBluesky, sharedMastodon, sharedClients } from "@/lib/client/clients";
import { getIdentityMap, peekIdentityMap, enrichAuthor } from "@/lib/client/identities";
import { getPostByKey } from "@/lib/client/store";
import { likePost, repostPost } from "@/lib/client/actions";
import { ClientActionsContext, type ClientActions } from "@/lib/client/ClientActionsContext";
import type { ClientPost } from "@/lib/client/types";

export default function PostPage() {
  const params = useParams();
  const router = useRouter();
  const idParam = decodeURIComponent(params.id as string);

  const [post, setPost] = useState<ClientPost | null>(null);
  const [ancestors, setAncestors] = useState<ClientPost[]>([]);
  const [replies, setReplies] = useState<ClientPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [threadLoading, setThreadLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const bluesky = useRef<BlueskyClient | null>(null);
  const masto = useRef<MastodonCredentials | null>(null);

  const load = useCallback(async () => {
    setError(null);
    setThreadLoading(true);
    let paintedFromCache = false;

    // Paint the clicked focal post immediately from IndexedDB while the full
    // thread fetches from the platform.
    const cachePromise = getPostByKey(idParam)
      .then((cached) => {
        if (!cached) return;
        const map = peekIdentityMap();
        if (map) enrichAuthor(cached, map);
        paintedFromCache = true;
        setPost((prev) => prev ?? cached);
        setLoading(false);
      })
      .catch(() => {});

    try {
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
      if (!paintedFromCache) {
        setError(err instanceof Error ? err.message : "Failed to load post");
      }
    } finally {
      setLoading(false);
      setThreadLoading(false);
    }
  }, [idParam]);

  useEffect(() => { load(); }, [load]);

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

      {loading && <div className="spinner-container"><div className="spinner" /></div>}

      {error && (
        <p className="error" style={{ textAlign: "center", padding: "40px 0" }}>{error}</p>
      )}

      {post && (
        <ClientActionsContext.Provider value={actions}>
          <div className="thread-view">
            {ancestors.map((ancestor) => (
              <div key={`${ancestor.platform}-${ancestor.platformPostId}`} className="thread-ancestor-node">
                <PostCard post={ancestor} />
              </div>
            ))}

            <div className="thread-focal-node">
              <PostCard post={post} />
            </div>

            {threadLoading && replies.length === 0 && (
              <div className="spinner-container"><div className="spinner" /></div>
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
