"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { PostCard } from "@/components/PostCard";
import { ProgressiveFeed } from "@/components/ProgressiveFeed";
import { PullToRefresh } from "@/components/PullToRefresh";
import type { BlueskyClient } from "@/lib/client/bluesky";
import { fetchMastodonAuthorStatuses, type MastodonCredentials } from "@/lib/client/mastodon";
import { sharedClients } from "@/lib/client/clients";
import { getIdentityMap, peekIdentityMap, enrichAuthor } from "@/lib/client/identities";
import { getCachedUser, fetchCurrentUser } from "@/lib/client/bootstrap";
import { getRecent, putPosts } from "@/lib/client/store";
import { mergeTimeline } from "@/lib/client/dedup";
import { likePost, repostPost } from "@/lib/client/actions";
import { ClientActionsContext, type ClientActions } from "@/lib/client/ClientActionsContext";
import type { ClientPost } from "@/lib/client/types";
import { SafeHtml } from "@/components/SafeHtml";
import { byFeedTimeDesc } from "@/lib/client/types";

interface UserInfo {
  blueskyHandle: string;
  displayName: string | null;
  avatarUrl: string | null;
}

interface Account {
  platform: string;
  handle: string;
  displayName: string | null;
  avatarUrl: string | null;
  bio: string | null;
  bannerUrl: string | null;
  profileUrl: string | null;
}

export default function ProfilePage() {
  const router = useRouter();
  const [user, setUser] = useState<UserInfo | null>(getCachedUser);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [posts, setPosts] = useState<ClientPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetching, setFetching] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);

  const bluesky = useRef<BlueskyClient | null>(null);
  const masto = useRef<MastodonCredentials | null>(null);
  const ready = useRef(false);
  const allPosts = useRef<ClientPost[]>([]);
  const bskyCursor = useRef<string | null | undefined>(undefined);
  const mastoCursor = useRef<string | null | undefined>(undefined);
  const inFlight = useRef<Promise<void> | null>(null);

  const fetchAccounts = useCallback(async () => {
    try {
      const res = await fetch("/api/accounts");
      const data = res.ok ? await res.json() : [];
      setAccounts(Array.isArray(data) ? data : []);
    } catch {
      // ignore — keep whatever we already have
    }
  }, []);

  const fetchPage = useCallback(async (reset: boolean) => {
    if (reset) {
      allPosts.current = [];
      bskyCursor.current = undefined;
      mastoCursor.current = undefined;
    }
    const tasks: Promise<void>[] = [];

    if (bluesky.current && (reset || bskyCursor.current !== null)) {
      const cursor = reset ? undefined : bskyCursor.current ?? undefined;
      tasks.push(
        bluesky.current
          .getAuthorFeed(bluesky.current.did, { cursor })
          .then((r) => {
            bskyCursor.current = r.cursor;
            allPosts.current.push(...r.posts);
          })
          .catch((e) => console.error("[profile] bluesky feed failed:", e)),
      );
    }
    if (masto.current?.accountId && (reset || mastoCursor.current !== null)) {
      const maxId = reset ? undefined : mastoCursor.current ?? undefined;
      const creds = masto.current;
      tasks.push(
        fetchMastodonAuthorStatuses(creds, creds.accountId!, { maxId })
          .then((r) => {
            mastoCursor.current = r.cursor;
            allPosts.current.push(...r.posts);
          })
          .catch((e) => console.error("[profile] mastodon feed failed:", e)),
      );
    }
    const [, map] = await Promise.all([Promise.all(tasks), getIdentityMap()]);

    const all = [...allPosts.current];
    for (const p of all) enrichAuthor(p, map);
    all.sort(byFeedTimeDesc);
    setPosts(mergeTimeline(all));
    setHasMore(
      (!!bluesky.current && bskyCursor.current !== null) ||
        (!!masto.current?.accountId && mastoCursor.current !== null),
    );
    if (reset && all.length > 0) {
      void putPosts(all, "profile").catch(() => {});
    }
  }, []);

  const doRefreshPosts = useCallback(async () => {
    setFetching(true);
    try {
      if (!ready.current) {
        const c = await sharedClients();
        bluesky.current = c.bluesky;
        masto.current = c.mastodon;
        ready.current = true;
      }
      await Promise.all([fetchPage(true), fetchAccounts()]);
    } catch (err) {
      console.error("Profile refresh error:", err);
    } finally {
      setFetching(false);
      setLoading(false);
    }
  }, [fetchPage, fetchAccounts]);

  const refreshPosts = useCallback((): Promise<void> => {
    inFlight.current ??= doRefreshPosts().finally(() => { inFlight.current = null; });
    return inFlight.current;
  }, [doRefreshPosts]);

  useEffect(() => {
    let cancelled = false;
    if (!user) {
      fetchCurrentUser().then((u) => { if (!cancelled && u) setUser(u); });
    }
    // Paint cached profile posts from IndexedDB while network fetches in parallel.
    getRecent(100, null, "profile")
      .then((cached) => {
        if (cancelled || cached.length === 0 || allPosts.current.length > 0) return;
        const map = peekIdentityMap();
        if (map) for (const p of cached) enrichAuthor(p, map);
        setPosts(mergeTimeline(cached));
        setLoading(false);
      })
      .catch(() => {});
    void refreshPosts();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshPosts]);

  useEffect(() => {
    function handler() { setTimeout(refreshPosts, 1000); }
    window.addEventListener("posts:created", handler);
    return () => window.removeEventListener("posts:created", handler);
  }, [refreshPosts]);

  const loadMore = useCallback(async () => {
    if (!hasMore || loadingMore) return;
    setLoadingMore(true);
    try {
      await fetchPage(false);
    } finally {
      setLoadingMore(false);
    }
  }, [hasMore, loadingMore, fetchPage]);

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
      <PullToRefresh onRefresh={refreshPosts} refreshing={fetching} />
      <button className="back-btn" onClick={() => router.back()}>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M19 12H5" />
          <polyline points="12 19 5 12 12 5" />
        </svg>
        Back
      </button>

      <ProfileHeader user={user} accounts={accounts} />
      {accounts.map((a) => a.bio ? (
        <ProfileBioBlock key={`${a.platform}-${a.handle}`} account={a} />
      ) : null)}

      {loading && (
        <div className="spinner-container"><div className="spinner" /></div>
      )}

      {!loading && posts.length === 0 && !fetching && (
        <p className="text-muted" style={{ textAlign: "center", padding: "40px 0" }}>
          No posts yet.
        </p>
      )}

      {!loading && posts.length > 0 && (
        <ClientActionsContext.Provider value={actions}>
          <ProgressiveFeed
            items={posts}
            renderItem={renderPost}
            footer={
              hasMore ? (
                <div className="load-more">
                  <button onClick={loadMore} disabled={loadingMore} className="btn btn-outline load-more-btn">
                    {loadingMore ? "Loading..." : "Load more"}
                  </button>
                </div>
              ) : null
            }
          />
        </ClientActionsContext.Provider>
      )}
    </>
  );
}

function ProfileHeader({ user, accounts }: { user: UserInfo | null; accounts: Account[] }) {
  const banner =
    accounts.find((a) => a.platform === "bluesky")?.bannerUrl ??
    accounts.find((a) => a.platform === "mastodon")?.bannerUrl ??
    null;

  return (
    <div className="profile-header-container">
      {banner ? (
        <div className="profile-banner" style={{ backgroundImage: `url(${banner})` }} />
      ) : (
        <div className="profile-banner profile-banner-empty" />
      )}
      <div className="profile-header">
        {user?.avatarUrl && (
          <img src={user.avatarUrl} alt="" className="profile-avatar" decoding="async" />
        )}
        <div className="profile-info">
          <h1 className="profile-displayname">{user?.displayName || user?.blueskyHandle}</h1>
          <div className="profile-accounts">
            {accounts.map((a) => (
              <span key={`${a.platform}-${a.handle}`} className="profile-account-chip">
                <span className={`platform-badge ${a.platform}`}>
                  {a.platform === "bluesky" ? "B" : "M"}
                </span>
                <span className="profile-account-handle">{a.handle}</span>
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function ProfileBioBlock({ account }: { account: Account }) {
  if (!account.bio) return null;
  return (
    <section className="profile-bio">
      <div className="profile-bio-header">
        <span className={`platform-badge ${account.platform}`}>
          {account.platform === "bluesky" ? "B" : "M"}
        </span>
        <span className="profile-bio-handle">{account.handle}</span>
      </div>
      {account.platform === "mastodon" ? (
        <SafeHtml className="profile-bio-content" html={account.bio} />
      ) : (
        <p className="profile-bio-content profile-bio-content-text">{account.bio}</p>
      )}
    </section>
  );
}
