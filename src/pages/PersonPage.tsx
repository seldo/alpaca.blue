import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useRouter } from "@/lib/client/router";
import { PostCard } from "@/components/PostCard";
import { ProgressiveFeed } from "@/components/ProgressiveFeed";
import { Avatar } from "@/components/Avatar";
import { PullToRefresh } from "@/components/PullToRefresh";
import type { BlueskyClient } from "@/lib/client/bluesky";
import type { MastodonCredentials } from "@/lib/client/mastodon";
import { sharedClients } from "@/lib/client/clients";
import { loadBootstrap } from "@/lib/client/bootstrap";
import { getIdentityMap, enrichAuthor, fetchPostsForIdentity } from "@/lib/client/identities";
import { mergeTimeline } from "@/lib/client/dedup";
import { likePost, repostPost } from "@/lib/client/actions";
import { ClientActionsContext, type ClientActions } from "@/lib/client/ClientActionsContext";
import type { ClientPost } from "@/lib/client/types";
import { SafeHtml } from "@/components/SafeHtml";
import { byFeedTimeDesc } from "@/lib/client/types";

interface Identity {
  id: number;
  platform: string;
  handle: string;
  did: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  bio: string | null;
  bannerUrl: string | null;
}

export default function PersonPage({ personId }: { personId: string }) {
  const router = useRouter();

  const [personName, setPersonName] = useState("");
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [posts, setPosts] = useState<ClientPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const bluesky = useRef<BlueskyClient | null>(null);
  const masto = useRef<MastodonCredentials | null>(null);
  const ready = useRef(false);
  const inFlight = useRef<Promise<void> | null>(null);
  const identitiesRef = useRef<Identity[]>([]);
  const allPosts = useRef<ClientPost[]>([]);
  const cursors = useRef<Record<number, string | null>>({});

  const fetchPage = useCallback(async (reset: boolean) => {
    const clients = { bluesky: bluesky.current, mastodon: masto.current };
    const [results, map] = await Promise.all([
      Promise.all(
        identitiesRef.current.map(async (i) => {
          const cursor = reset ? undefined : cursors.current[i.id];
          if (!reset && cursor === null)
            return { id: i.id, posts: [] as ClientPost[], cursor: null };
          try {
            const r = await fetchPostsForIdentity(i, clients, { cursor: cursor ?? undefined });
            return { id: i.id, posts: r.posts, cursor: r.cursor };
          } catch (err) {
            console.error("[person] identity feed failed:", err);
            return {
              id: i.id,
              posts: [] as ClientPost[],
              cursor: cursors.current[i.id] ?? null,
            };
          }
        }),
      ),
      getIdentityMap(),
    ]);
    for (const res of results) {
      cursors.current[res.id] = res.cursor;
      allPosts.current.push(...res.posts);
    }
    const all = [...allPosts.current];
    for (const p of all) enrichAuthor(p, map);
    all.sort(byFeedTimeDesc);
    setPosts(mergeTimeline(all));
    setHasMore(Object.values(cursors.current).some((c) => c !== null));
  }, []);

  const doLoad = useCallback(async () => {
    try {
      await loadBootstrap();
      const [clients, identRes] = await Promise.all([
        ready.current
          ? Promise.resolve({ bluesky: bluesky.current, mastodon: masto.current })
          : sharedClients(),
        fetch(`/api/graph/identities?personId=${encodeURIComponent(personId)}`),
      ]);
      if (!ready.current) {
        bluesky.current = clients.bluesky;
        masto.current = clients.mastodon;
        ready.current = true;
      }
      const identData = identRes.ok ? await identRes.json() : { person: null };
      const person = identData.person;
      const personIdentities: Identity[] = person?.identities || [];
      setPersonName(person?.displayName || "Unknown");
      setIdentities(personIdentities);
      identitiesRef.current = personIdentities;

      allPosts.current = [];
      cursors.current = {};
      await fetchPage(true);
    } catch (err) {
      console.error("Failed to load person:", err);
    } finally {
      setLoading(false);
    }
  }, [personId, fetchPage]);

  const load = useCallback((): Promise<void> => {
    inFlight.current ??= doLoad().finally(() => {
      inFlight.current = null;
    });
    return inFlight.current;
  }, [doLoad]);

  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    try {
      await fetchPage(false);
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, hasMore, fetchPage]);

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
      like: async (post) => likePost(post, await getClients()),
      repost: async (post) => repostPost(post, await getClients()),
    };
  }, []);

  const renderPost = useCallback(
    (post: ClientPost) => (
      <PostCard key={`${post.platform}-${post.platformPostId}`} post={post} />
    ),
    [],
  );

  return (
    <>
      <PullToRefresh onRefresh={load} />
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

      {!loading && (
        <>
          {personName && (
            <h1 className="section-title" style={{ marginTop: 8 }}>
              {personName}
            </h1>
          )}

          {identities.length > 0 && (
            <section className="section">
              <h2 className="section-title">Accounts</h2>
              <div className="person-identities-list">
                {identities.map((i) => (
                  <div key={i.id} className="person-identity-card">
                    {i.bannerUrl && (
                      <div
                        className="person-identity-banner"
                        style={{ backgroundImage: `url(${i.bannerUrl})` }}
                      />
                    )}
                    <div className="person-identity-row">
                      {i.avatarUrl && (
                        <Avatar
                          identityId={i.id}
                          src={i.avatarUrl}
                          className="person-identity-avatar"
                        />
                      )}
                      <span className={`platform-badge ${i.platform}`}>
                        {i.platform === "bluesky" ? "B" : "M"}
                      </span>
                      <span className="person-identity-handle">{i.handle}</span>
                    </div>
                    {i.bio &&
                      (i.platform === "mastodon" ? (
                        <SafeHtml className="person-identity-bio" html={i.bio} />
                      ) : (
                        <p className="person-identity-bio person-identity-bio-text">{i.bio}</p>
                      ))}
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="section">
            <h2 className="section-title">Posts {posts.length > 0 && `(${posts.length})`}</h2>
            {posts.length === 0 && <p className="text-muted">No posts found for this person.</p>}
            {posts.length > 0 && (
              <ClientActionsContext.Provider value={actions}>
                <ProgressiveFeed
                  items={posts}
                  renderItem={renderPost}
                  footer={
                    hasMore ? (
                      <div className="load-more">
                        <button
                          onClick={loadMore}
                          disabled={loadingMore}
                          className="btn btn-outline load-more-btn"
                        >
                          {loadingMore ? "Loading..." : "Load more"}
                        </button>
                      </div>
                    ) : null
                  }
                />
              </ClientActionsContext.Provider>
            )}
          </section>
        </>
      )}
    </>
  );
}
