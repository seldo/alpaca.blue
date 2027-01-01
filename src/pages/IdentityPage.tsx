import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Link, useRouter } from "@/lib/client/router";
import { PostCard } from "@/components/PostCard";
import { ProgressiveFeed } from "@/components/ProgressiveFeed";
import { Avatar } from "@/components/Avatar";
import { PullToRefresh } from "@/components/PullToRefresh";
import type { BlueskyClient } from "@/lib/client/bluesky";
import {
  fetchMastodonAuthorStatuses,
  fetchMastodonAccountById,
  fetchMastodonRelationship,
  lookupMastodonAccount,
  mastodonFollow,
  type MastodonCredentials,
} from "@/lib/client/mastodon";
import { sharedClients } from "@/lib/client/clients";
import { loadBootstrap } from "@/lib/client/bootstrap";
import { getIdentityMap, enrichAuthor } from "@/lib/client/identities";
import { mergeTimeline } from "@/lib/client/dedup";
import { likePost, repostPost } from "@/lib/client/actions";
import { ClientActionsContext, type ClientActions } from "@/lib/client/ClientActionsContext";
import { extractBlueskyFollowUri } from "@/lib/profile-meta";
import type { ClientPost } from "@/lib/client/types";
import { SafeHtml } from "@/components/SafeHtml";
import { byFeedTimeDesc } from "@/lib/client/types";

interface Identity {
  id: number;
  personId: number | null;
  platform: string;
  handle: string;
  did: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  bio: string | null;
  bannerUrl: string | null;
  profileUrl: string | null;
}

interface Stats {
  followers: number | null;
  following: number | null;
  posts: number | null;
}

type Tab = "posts" | "replies" | "media" | "videos";
const TABS: { key: Tab; label: string }[] = [
  { key: "posts", label: "Posts" },
  { key: "replies", label: "Replies" },
  { key: "media", label: "Media" },
  { key: "videos", label: "Videos" },
];

function applyTabFilter(posts: ClientPost[], tab: Tab): ClientPost[] {
  if (tab === "replies") return posts.filter((p) => p.replyToId);
  if (tab === "videos")
    return posts.filter((p) => p.media?.some((m) => m.type === "video" || m.type === "gifv"));
  return posts;
}

export default function IdentityPage({ rawId }: { rawId: string }) {
  const router = useRouter();
  const identityId = (() => {
    try {
      return decodeURIComponent(rawId);
    } catch {
      return rawId;
    }
  })();

  const [identity, setIdentity] = useState<Identity | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [isFollowing, setIsFollowing] = useState(false);
  const [followBusy, setFollowBusy] = useState(false);
  const [tab, setTab] = useState<Tab>("posts");
  const [posts, setPosts] = useState<ClientPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);

  const bluesky = useRef<BlueskyClient | null>(null);
  const masto = useRef<MastodonCredentials | null>(null);
  const ready = useRef(false);
  const identityRef = useRef<Identity | null>(null);
  const followUriRef = useRef<string | null>(null);
  const accPosts = useRef<ClientPost[]>([]);
  const cursor = useRef<string | null>(null);
  const tabRef = useRef<Tab>("posts");
  const generation = useRef(0);
  const inFlight = useRef<Promise<void> | null>(null);

  const ensureClients = useCallback(async () => {
    if (ready.current) return;
    await loadBootstrap();
    const c = await sharedClients();
    bluesky.current = c.bluesky;
    masto.current = c.mastodon;
    ready.current = true;
  }, []);

  const resolveActor = useCallback(
    async (platform: string, actor: string): Promise<Identity | null> => {
      const map = await getIdentityMap();
      if (platform === "bluesky" && bluesky.current) {
        const p = await bluesky.current.getProfile(actor);
        const handle = (p.handle as string) || actor;
        setStats({
          followers: (p.followersCount as number) ?? null,
          following: (p.followsCount as number) ?? null,
          posts: (p.postsCount as number) ?? null,
        });
        followUriRef.current = extractBlueskyFollowUri(p);
        setIsFollowing(!!followUriRef.current);
        return {
          id: 0,
          personId: map.byHandle.get(handle)?.personId ?? null,
          platform: "bluesky",
          handle,
          did: (p.did as string) ?? null,
          displayName: (p.displayName as string) ?? null,
          avatarUrl: (p.avatar as string) ?? null,
          bio: (p.description as string) ?? null,
          bannerUrl: (p.banner as string) ?? null,
          profileUrl: `https://bsky.app/profile/${handle}`,
        };
      }
      if (platform === "mastodon" && masto.current) {
        const acct = await lookupMastodonAccount(masto.current, actor);
        if (!acct) return null;
        const instanceHost = new URL(masto.current.instanceUrl).hostname;
        const handle = acct.acct.includes("@") ? `@${acct.acct}` : `@${acct.acct}@${instanceHost}`;
        setStats({
          followers: acct.followers_count,
          following: acct.following_count,
          posts: acct.statuses_count,
        });
        setIsFollowing(!!(await fetchMastodonRelationship(masto.current, acct.id)));
        const banner = acct.header && !acct.header.includes("missing") ? acct.header : null;
        return {
          id: 0,
          personId: map.byHandle.get(handle)?.personId ?? null,
          platform: "mastodon",
          handle,
          did: acct.id,
          displayName: acct.display_name || null,
          avatarUrl: acct.avatar || null,
          bio: acct.note || null,
          bannerUrl: banner,
          profileUrl: acct.url || null,
        };
      }
      return null;
    },
    [],
  );

  const loadProfile = useCallback(async (ident: Identity) => {
    if (ident.platform === "bluesky" && bluesky.current && ident.did) {
      const p = await bluesky.current.getProfile(ident.did);
      setStats({
        followers: (p.followersCount as number) ?? null,
        following: (p.followsCount as number) ?? null,
        posts: (p.postsCount as number) ?? null,
      });
      const followUri = extractBlueskyFollowUri(p);
      followUriRef.current = followUri;
      setIsFollowing(!!followUri);
    } else if (ident.platform === "mastodon" && masto.current && ident.did) {
      const [acct, following] = await Promise.all([
        fetchMastodonAccountById(masto.current, ident.did),
        fetchMastodonRelationship(masto.current, ident.did),
      ]);
      if (acct) {
        setStats({
          followers: (acct.followers_count as number) ?? null,
          following: (acct.following_count as number) ?? null,
          posts: (acct.statuses_count as number) ?? null,
        });
      }
      setIsFollowing(!!following);
    }
  }, []);

  const fetchTabPage = useCallback(async (ident: Identity, t: Tab, reset: boolean) => {
    if (reset) {
      generation.current++;
      accPosts.current = [];
      cursor.current = null;
    } else if (cursor.current === null) {
      return;
    }
    const gen = generation.current;

    const mapPromise = getIdentityMap();
    let page: { posts: ClientPost[]; cursor: string | null } = { posts: [], cursor: null };
    if (ident.platform === "bluesky" && bluesky.current) {
      const filter =
        t === "posts"
          ? "posts_no_replies"
          : t === "replies"
            ? "posts_with_replies"
            : "posts_with_media";
      page = await bluesky.current.getAuthorFeed(ident.did || ident.handle, {
        filter,
        cursor: cursor.current ?? undefined,
      });
    } else if (ident.platform === "mastodon" && masto.current && ident.did) {
      page = await fetchMastodonAuthorStatuses(masto.current, ident.did, {
        maxId: cursor.current ?? undefined,
        excludeReplies: t === "posts",
        onlyMedia: t === "media" || t === "videos",
      });
    }

    if (gen !== generation.current) return;
    cursor.current = page.cursor;
    accPosts.current.push(...applyTabFilter(page.posts, t));
    const map = await mapPromise;
    if (gen !== generation.current) return;
    const all = [...accPosts.current];
    for (const p of all) enrichAuthor(p, map);
    all.sort(byFeedTimeDesc);
    setPosts(mergeTimeline(all));
    setHasMore(page.cursor !== null);
  }, []);

  const doLoad = useCallback(async () => {
    try {
      let ident: Identity | null;
      let profileLoad: Promise<unknown>;
      if (/^\d+$/.test(identityId)) {
        const [, identRes] = await Promise.all([
          ensureClients(),
          fetch(`/api/graph/identities?identityId=${encodeURIComponent(identityId)}`),
        ]);
        const data = identRes.ok ? await identRes.json() : { identity: null };
        ident = data.identity ?? null;
        profileLoad = ident ? loadProfile(ident) : Promise.resolve();
      } else {
        await ensureClients();
        const sep = identityId.indexOf(":");
        ident = await resolveActor(identityId.slice(0, sep), identityId.slice(sep + 1));
        profileLoad = Promise.resolve();
      }
      setIdentity(ident);
      identityRef.current = ident;
      if (!ident) return;
      await Promise.all([profileLoad, fetchTabPage(ident, tabRef.current, true)]);
    } catch (err) {
      console.error("Failed to load identity:", err);
    } finally {
      setLoading(false);
    }
  }, [identityId, ensureClients, loadProfile, resolveActor, fetchTabPage]);

  const load = useCallback((): Promise<void> => {
    inFlight.current ??= doLoad().finally(() => {
      inFlight.current = null;
    });
    return inFlight.current;
  }, [doLoad]);

  useEffect(() => {
    void load();
  }, [load]);

  async function switchTab(t: Tab) {
    if (t === tab || !identityRef.current) return;
    tabRef.current = t;
    setTab(t);
    setPosts([]);
    await fetchTabPage(identityRef.current, t, true);
  }

  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore || !identityRef.current) return;
    setLoadingMore(true);
    try {
      await fetchTabPage(identityRef.current, tab, false);
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, hasMore, fetchTabPage, tab]);

  async function toggleFollow() {
    const ident = identityRef.current;
    if (!ident || followBusy) return;
    const next = !isFollowing;
    setFollowBusy(true);
    setIsFollowing(next);
    try {
      if (ident.platform === "bluesky" && bluesky.current && ident.did) {
        if (next) {
          followUriRef.current = (await bluesky.current.follow(ident.did)).uri;
        } else if (followUriRef.current) {
          await bluesky.current.deleteRecord(followUriRef.current);
          followUriRef.current = null;
        }
      } else if (ident.platform === "mastodon" && masto.current && ident.did) {
        await mastodonFollow(masto.current, ident.did, !next);
      }
    } catch (err) {
      console.error("Follow toggle failed:", err);
      setIsFollowing(!next);
      alert(err instanceof Error ? err.message : "Follow failed");
    } finally {
      setFollowBusy(false);
    }
  }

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

      {!loading && !identity && <p className="text-muted">Identity not found.</p>}

      {!loading && identity && (
        <>
          <section className="section">
            <div className="person-identity-card">
              {identity.bannerUrl && (
                <div
                  className="person-identity-banner"
                  style={{ backgroundImage: `url(${identity.bannerUrl})` }}
                />
              )}
              <div className="person-identity-row">
                {identity.avatarUrl && (
                  <Avatar
                    identityId={identity.id}
                    src={identity.avatarUrl}
                    className="person-identity-avatar"
                  />
                )}
                <span className={`platform-badge ${identity.platform}`}>
                  {identity.platform === "bluesky" ? "B" : "M"}
                </span>
                <span className="person-identity-handle">
                  {identity.profileUrl ? (
                    <a href={identity.profileUrl} target="_blank" rel="noopener noreferrer">
                      {identity.handle}
                    </a>
                  ) : (
                    identity.handle
                  )}
                </span>
                <button
                  className={`btn ${isFollowing ? "btn-outline" : "btn-primary"}`}
                  onClick={toggleFollow}
                  disabled={followBusy}
                  style={{ marginLeft: "auto" }}
                >
                  {isFollowing ? "Following" : "Follow"}
                </button>
              </div>

              {stats && (
                <div
                  className="text-muted"
                  style={{ display: "flex", gap: 16, fontSize: "0.85em", padding: "4px 0" }}
                >
                  {stats.posts != null && (
                    <span>
                      <strong>{stats.posts}</strong> posts
                    </span>
                  )}
                  {stats.following != null && (
                    <span>
                      <strong>{stats.following}</strong> following
                    </span>
                  )}
                  {stats.followers != null && (
                    <span>
                      <strong>{stats.followers}</strong> followers
                    </span>
                  )}
                </div>
              )}

              {identity.bio &&
                (identity.platform === "mastodon" ? (
                  <SafeHtml className="person-identity-bio" html={identity.bio} />
                ) : (
                  <p className="person-identity-bio person-identity-bio-text">{identity.bio}</p>
                ))}

              {identity.personId && (
                <Link href={`/persons/${identity.personId}`} className="post-person-link">
                  View person
                </Link>
              )}
            </div>
          </section>

          <div className="identity-tabs" style={{ display: "flex", gap: 8, padding: "0 0 8px" }}>
            {TABS.map((t) => (
              <button
                key={t.key}
                className={`btn ${tab === t.key ? "btn-primary" : "btn-outline"}`}
                onClick={() => switchTab(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <section className="section">
            {posts.length === 0 && <p className="text-muted">No posts found.</p>}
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
