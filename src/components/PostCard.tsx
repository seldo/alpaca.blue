"use client";

import { memo, useState, useCallback, useEffect, useMemo, useRef } from "react";
import { Link, useRouter } from "@/lib/client/router";
import { Avatar } from "@/components/Avatar";
import { useClientActions } from "@/lib/client/ClientActionsContext";
import type { ClientPost } from "@/lib/client/types";
import { detectMirror, resolveMirrorQuote } from "@/lib/client/mirrors";
import { SafeHtml } from "@/components/SafeHtml";

function ImageModal({
  images,
  index,
  onClose,
  onNavigate,
}: {
  images: Array<{ url: string; alt: string }>;
  index: number;
  onClose: () => void;
  onNavigate: (newIndex: number) => void;
}) {
  const hasPrev = index > 0;
  const hasNext = index < images.length - 1;
  const showArrows = images.length > 1;

  useEffect(() => {
    function handleKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft" && hasPrev) onNavigate(index - 1);
      if (e.key === "ArrowRight" && hasNext) onNavigate(index + 1);
    }
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [onClose, onNavigate, index, hasPrev, hasNext]);

  const current = images[index];

  return (
    <div className="image-modal-overlay" onClick={(e) => { e.stopPropagation(); onClose(); }}>
      <button className="image-modal-close" onClick={onClose}>
        &times;
      </button>
      {showArrows && hasPrev && (
        <button
          className="image-modal-arrow image-modal-prev"
          onClick={(e) => { e.stopPropagation(); onNavigate(index - 1); }}
        >
          &#8249;
        </button>
      )}
      <img
        src={current.url}
        alt={current.alt}
        className="image-modal-img"
        onClick={(e) => e.stopPropagation()}
      />
      {showArrows && hasNext && (
        <button
          className="image-modal-arrow image-modal-next"
          onClick={(e) => { e.stopPropagation(); onNavigate(index + 1); }}
        >
          &#8250;
        </button>
      )}
      {current.alt && (
        <div className="image-modal-alt" onClick={(e) => e.stopPropagation()}>
          {current.alt}
        </div>
      )}
      {showArrows && (
        <div className="image-modal-counter">
          {index + 1} / {images.length}
        </div>
      )}
    </div>
  );
}

interface MediaItem {
  type: string;
  url: string;
  alt: string;
  thumbnailUrl?: string;
  width?: number;
  height?: number;
}

const VideoPlayer = memo(function VideoPlayer({
  src,
  poster,
  alt,
  width,
  height,
}: {
  src: string;
  poster?: string;
  alt?: string;
  width?: number;
  height?: number;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const isHls = /\.m3u8(\?|$)/i.test(src);
  // Defer HLS import + media metadata loading until near the viewport so
  // offscreen videos never download hls.js or manifests on initial paint.
  const [activated, setActivated] = useState(
    () => typeof IntersectionObserver === "undefined",
  );

  useEffect(() => {
    if (activated) return;
    const el = videoRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setActivated(true);
          observer.disconnect();
        }
      },
      { rootMargin: "350px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [activated]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !isHls || !activated) return;
    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = src;
      return;
    }
    let hls: import("hls.js").default | null = null;
    let cancelled = false;
    import("hls.js").then(({ default: Hls }) => {
      if (cancelled || !Hls.isSupported()) return;
      hls = new Hls({ autoStartLoad: false });
      hls.loadSource(src);
      hls.attachMedia(video);
      const startLoad = () => hls?.startLoad();
      video.addEventListener("play", startLoad, { once: true });
    });
    return () => {
      cancelled = true;
      hls?.destroy();
    };
  }, [src, isHls, activated]);

  const aspectStyle =
    width && height ? { aspectRatio: `${width} / ${height}` } : undefined;

  return (
    <video
      ref={videoRef}
      className="post-media-video"
      style={aspectStyle}
      controls
      playsInline
      preload={activated ? "metadata" : "none"}
      poster={poster}
      src={isHls || !activated ? undefined : src}
      aria-label={alt || undefined}
      onClick={(e) => {
        e.stopPropagation();
        if (!activated) setActivated(true);
      }}
    />
  );
});

interface PostData {
  id: number;
  platform: string;
  platformPostId: string;
  platformPostCid?: string | null;
  postUrl: string | null;
  content: string | null;
  contentHtml: string | null;
  media: MediaItem[] | null;
  replyToId: string | null;
  threadRootId?: string | null;
  threadRootCid?: string | null;
  repostOfId: string | null;
  quotedPost: {
    uri: string;
    platform?: string;
    postUrl?: string | null;
    authorHandle: string;
    authorDisplayName?: string;
    authorAvatar?: string;
    text: string;
    contentHtml?: string;
    media?: MediaItem[];
    postedAt?: string;
  } | null;
  likeCount: number | null;
  repostCount: number | null;
  replyCount: number | null;
  viewerLiked?: boolean;
  viewerReposted?: boolean;
  postedAt: string;
  author: {
    id: number;
    handle: string;
    displayName: string | null;
    avatarUrl: string | null;
    platform: string;
    profileUrl: string | null;
  } | null;
  person: {
    id: number;
    displayName: string | null;
  } | null;
  alsoPostedOn?: Array<{ platform: string; postUrl: string | null; platformPostId: string; platformPostCid: string | null; threadRootId: string | null; threadRootCid: string | null }>;
  replyToAuthor?: { handle: string; dbPostId: number; postUrl: string | null } | null;
  replyToMe?: boolean;
  linkCard?: { url: string; title: string; description?: string; thumb?: string } | null;
  // Mastodon visibility ("public" | "unlisted" | "private" | "direct").
  visibility?: string | null;
  repostedBy?: { handle: string; displayName: string | null; platform: string } | null;
  repostedAt?: string | null;
}


function getPostUrl(post: PostData): string | null {
  // Use canonical URL from the platform when available
  if (post.postUrl) return post.postUrl;

  if (post.platform === "bluesky" && post.author) {
    // AT URI: at://did:plc:xxx/app.bsky.feed.post/rkey
    const rkey = post.platformPostId.split("/").pop();
    if (rkey) {
      return `https://bsky.app/profile/${post.author.handle}/post/${rkey}`;
    }
  }
  return null;
}

function getQuotedPostUrl(quotedPost: NonNullable<PostData["quotedPost"]>): string | null {
  // Mastodon (and recently-stored Bluesky) rows carry a canonical postUrl.
  if (quotedPost.postUrl) return quotedPost.postUrl;
  if (!quotedPost.uri) return null;
  // Older Bluesky rows: parse the AT URI to construct a bsky.app URL.
  const parts = quotedPost.uri.match(/^at:\/\/(did:[^/]+)\/app\.bsky\.feed\.post\/(.+)$/);
  if (parts) {
    return `https://bsky.app/profile/${quotedPost.authorHandle}/post/${parts[2]}`;
  }
  // Mastodon rows use a status URL — uri is already a usable URL.
  if (/^https?:\/\//.test(quotedPost.uri)) return quotedPost.uri;
  return null;
}

// Heuristic for older Bluesky rows where `platform` wasn't stored: AT URIs
// always start with at://. Mastodon quoted posts use https://… URIs.
function getQuotedPostPlatform(quotedPost: NonNullable<PostData["quotedPost"]>): string {
  if (quotedPost.platform) return quotedPost.platform;
  return quotedPost.uri.startsWith("at://") ? "bluesky" : "mastodon";
}


function linkifyText(text: string): string {
  // Escape HTML, then linkify URLs
  // Quotes are escaped and the URL match stops at `&`, so URL text can't
  // break out of the href attribute. Output still goes through sanitizeHtml.
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
  return escaped.replace(
    /(https?:\/\/[^\s<&]+)/g,
    '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>'
  );
}

function relativeTime(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  const diff = Math.floor((now - then) / 1000);

  if (diff < 60) return "now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d`;
  return new Date(dateStr).toLocaleDateString();
}

function formatCount(n: number | null): string {
  if (!n) return "";
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export const PostCard = memo(function PostCard({ post }: { post: PostData }) {
  const author = post.author;
  const mediaItems: MediaItem[] = Array.isArray(post.media)
    ? post.media
    : [];

  const postUrl = getPostUrl(post);
  const router = useRouter();
  const cardRef = useRef<HTMLElement>(null);
  const clientActions = useClientActions();
  const [modalState, setModalState] = useState<{
    images: Array<{ url: string; alt: string }>;
    index: number;
  } | null>(null);
  const [favorited, setFavorited] = useState(!!post.viewerLiked);
  const [localLikeCount, setLocalLikeCount] = useState(post.likeCount || 0);
  const [favoriting, setFavoriting] = useState(false);
  const [localReplyCount] = useState(post.replyCount || 0);
  const [reposted, setReposted] = useState(!!post.viewerReposted);
  const [localRepostCount, setLocalRepostCount] = useState(post.repostCount || 0);
  const [reposting, setReposting] = useState(false);
  const [repostMenuOpen, setRepostMenuOpen] = useState(false);
  // Cross-platform mirror: a post whose body is *only* a link to a post on the
  // other platform is reconciled into a quote of that post (see mirrors.ts).
  const [mirrorQuote, setMirrorQuote] = useState<NonNullable<PostData["quotedPost"]> | null>(null);
  const mirror = useMemo(
    () =>
      post.quotedPost
        ? null
        : detectMirror({
            quotedPost: null,
            platform: post.platform,
            content: post.content,
          } as ClientPost),
    [post.quotedPost, post.platform, post.content],
  );
  const isMirror = mirror !== null;

  const openImageModal = useCallback(
    (images: Array<{ url: string; alt: string }>, index: number, e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setModalState({ images, index });
    },
    []
  );

  function handleFavorite(e: React.MouseEvent<HTMLElement>) {
    e.stopPropagation();
    if (favoriting || !clientActions) return;
    if (post.platform === "bluesky" && favorited) return; // no un-like (no stored like URI)

    const nextFavorited = post.platform === "mastodon" ? !favorited : true;
    const prevFavorited = favorited;
    const prevCount = localLikeCount;
    setFavorited(nextFavorited);
    setLocalLikeCount((c) => c + (nextFavorited === prevFavorited ? 0 : nextFavorited ? 1 : -1));
    setFavoriting(true);
    // Hand the action this card's *current* state. `post` is the props as
    // first rendered and never changes after a toggle, so passing it made a
    // second click repeat the first action (re-like instead of unlike).
    clientActions
      .like({ ...post, viewerLiked: prevFavorited, likeCount: prevCount } as unknown as ClientPost)
      .then((r) => { setFavorited(r.viewerLiked); setLocalLikeCount(r.likeCount); })
      .catch((err) => {
        console.error("Favorite error:", err);
        setFavorited(prevFavorited);
        setLocalLikeCount(prevCount);
      })
      .finally(() => setFavoriting(false));
  }

  function handleReplyToggle(e: React.MouseEvent<HTMLElement>) {
    e.stopPropagation();
    window.dispatchEvent(
      new CustomEvent("compose:open", {
        detail: {
          replyTo: {
            id: post.id,
            platform: post.platform,
            platformPostId: post.platformPostId,
            platformPostCid: post.platformPostCid ?? null,
            postUrl: post.postUrl ?? null,
            threadRootId: post.threadRootId ?? null,
            threadRootCid: post.threadRootCid ?? null,
            content: post.content,
            authorHandle: post.author?.handle ?? null,
            authorDisplayName: post.author?.displayName ?? null,
            authorAvatar: post.author?.avatarUrl ?? null,
            visibility: post.visibility ?? null,
            alsoPostedOn: (post.alsoPostedOn || []).map((cp) => ({
              platform: cp.platform,
              postUrl: cp.postUrl,
              platformPostId: cp.platformPostId,
              platformPostCid: cp.platformPostCid,
              threadRootId: cp.threadRootId,
              threadRootCid: cp.threadRootCid,
            })),
          },
        },
      })
    );
  }

  function handleRepostMenuToggle(e: React.MouseEvent<HTMLElement>) {
    e.stopPropagation();
    setRepostMenuOpen(!repostMenuOpen);
  }

  function handleRepost(e: React.MouseEvent<HTMLElement>) {
    e.stopPropagation();
    setRepostMenuOpen(false);
    if (reposting || !clientActions) return;

    const isUndo = reposted;
    if (post.platform === "bluesky") {
      if (!post.platformPostCid) {
        alert("Can't repost: this post is missing data needed to repost it.");
        return;
      }
      if (isUndo) return; // can't undo Bluesky reposts
    }
    const prevReposted = reposted;
    const prevCount = localRepostCount;
    setReposting(true);
    setReposted(!isUndo);
    setLocalRepostCount((c) => c + (isUndo ? -1 : 1));
    // Current state, not the original props: otherwise "Undo repost" right
    // after reposting reblogs again and re-runs the cross-platform fanout.
    clientActions
      .repost({ ...post, viewerReposted: prevReposted, repostCount: prevCount } as unknown as ClientPost)
      .then((r) => { setReposted(r.viewerReposted); setLocalRepostCount(r.repostCount); })
      .catch((err) => {
        console.error("Repost error:", err);
        setReposted(prevReposted);
        setLocalRepostCount(prevCount);
        alert(err instanceof Error ? err.message : "Repost failed");
      })
      .finally(() => setReposting(false));
  }

  function handleQuoteOpen(e: React.MouseEvent<HTMLElement>) {
    e.stopPropagation();
    setRepostMenuOpen(false);
    window.dispatchEvent(
      new CustomEvent("compose:open", {
        detail: {
          quoteOf: {
            id: post.id,
            platform: post.platform,
            platformPostId: post.platformPostId,
            platformPostCid: post.platformPostCid ?? null,
            postUrl: post.postUrl ?? null,
            threadRootId: post.threadRootId ?? null,
            threadRootCid: post.threadRootCid ?? null,
            content: post.content,
            authorHandle: post.author?.handle ?? null,
            authorDisplayName: post.author?.displayName ?? null,
            authorAvatar: post.author?.avatarUrl ?? null,
            visibility: post.visibility ?? null,
            alsoPostedOn: (post.alsoPostedOn || []).map((cp) => ({
              platform: cp.platform,
              postUrl: cp.postUrl,
              platformPostId: cp.platformPostId,
              platformPostCid: cp.platformPostCid,
              threadRootId: cp.threadRootId,
              threadRootCid: cp.threadRootCid,
            })),
          },
        },
      })
    );
  }

  // Resolve a cross-platform mirror (bare link to the other platform) only once
  // the card approaches the viewport, avoiding remote fetches for offscreen posts.
  const mirrorUrl = mirror?.url ?? null;
  useEffect(() => {
    if (!mirrorUrl) return;
    let cancelled = false;
    const run = () => {
      resolveMirrorQuote(post as unknown as ClientPost)
        .then((q) => {
          if (!cancelled && q) setMirrorQuote(q as NonNullable<PostData["quotedPost"]>);
        })
        .catch(() => {});
    };
    const el = cardRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      run();
      return () => { cancelled = true; };
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          observer.disconnect();
          run();
        }
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(el);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
    // mirrorUrl captures everything detectMirror/resolveMirrorQuote depend on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mirrorUrl]);

  // Close repost menu when clicking outside
  useEffect(() => {
    if (!repostMenuOpen) return;
    function handleClick() { setRepostMenuOpen(false); }
    document.addEventListener("click", handleClick);
    return () => document.removeEventListener("click", handleClick);
  }, [repostMenuOpen]);

  function handleCardClick(e: React.MouseEvent<HTMLElement>) {
    // Don't navigate if clicking a link, button, image, or anything in the media area
    const target = e.target as HTMLElement;
    if (
      target.closest("a") ||
      target.closest("button") ||
      target.tagName === "IMG" ||
      target.tagName === "VIDEO" ||
      target.closest(".post-media") ||
      target.closest(".post-reply-composer") ||
      target.closest(".post-quote-composer") ||
      target.closest(".post-repost-menu") ||
      target.closest("textarea") ||
      target.closest("form")
    ) return;
    if (post.id > 0) {
      router.push(`/posts/${post.id}`);
    } else if (post.platformPostId) {
      // Client pipeline post (no DB id): open the in-app detail keyed by
      // "<platform>:<platformPostId>".
      router.push(`/posts/${encodeURIComponent(`${post.platform}:${post.platformPostId}`)}`);
    } else if (post.postUrl) {
      window.open(post.postUrl, "_blank", "noopener,noreferrer");
    }
  }

  // Avatar always links to an in-app profile: a resolved person, a known
  // identity row, or — for anyone else (not followed / not matched) — the
  // identity page in "actor" mode keyed by "<platform>:<handle>", which fetches
  // their profile + feed live.
  const avatarLink = post.person
    ? `/persons/${post.person.id}`
    : author && author.id > 0
    ? `/identities/${author.id}`
    : author
    ? `/identities/${encodeURIComponent(`${author.platform}:${author.handle}`)}`
    : null;

  return (
    <article ref={cardRef} className="post-card post-card-clickable" onClick={handleCardClick}>
      {post.repostedBy && (
        <div className="post-reposted-by">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="17 1 21 5 17 9" />
            <path d="M3 11V9a4 4 0 0 1 4-4h14" />
            <polyline points="7 23 3 19 7 15" />
            <path d="M21 13v2a4 4 0 0 1-4 4H3" />
          </svg>
          <Link
            href={`/identities/${encodeURIComponent(`${post.repostedBy.platform}:${post.repostedBy.handle}`)}`}
            className="post-reposted-by-link"
            onClick={(e) => e.stopPropagation()}
          >
            {post.repostedBy.displayName || post.repostedBy.handle}
          </Link>{" "}
          reposted
        </div>
      )}
      <div className="post-author">
        {author?.avatarUrl && (
          avatarLink ? (
            <Link href={avatarLink} onClick={(e) => e.stopPropagation()}>
              <Avatar identityId={author.id} src={author.avatarUrl} className="post-avatar" />
            </Link>
          ) : (
            <Avatar identityId={author.id} src={author.avatarUrl} className="post-avatar" />
          )
        )}
        <div className="post-author-info">
          <span className="post-author-name">
            {avatarLink ? (
              <Link href={avatarLink} className="post-person-link" onClick={(e) => e.stopPropagation()}>
                {post.person?.displayName || author?.displayName || author?.handle}
              </Link>
            ) : (
              post.person?.displayName || author?.displayName || author?.handle
            )}
          </span>
          <span className="post-author-handle">
            <span className={`platform-badge ${post.platform}`}>
              {post.platform === "bluesky" ? "B" : "M"}
            </span>
            {avatarLink ? (
              <Link href={avatarLink} className="post-handle-link" onClick={(e) => e.stopPropagation()}>
                {author?.handle}
              </Link>
            ) : (
              author?.handle
            )}
            {(post.visibility === "private" || post.visibility === "direct") && (
              <span
                className="post-visibility-badge"
                title={post.visibility === "direct" ? "Only visible to the people mentioned" : "Only visible to followers"}
              >
                {post.visibility === "direct" ? "Private mention" : "Followers only"}
              </span>
            )}
          </span>
        </div>
        {postUrl ? (
          <a href={postUrl} target="_blank" rel="noopener noreferrer" className="post-timestamp">
            {relativeTime(post.postedAt)}
          </a>
        ) : (
          <span className="post-timestamp">{relativeTime(post.postedAt)}</span>
        )}
      </div>

      {post.replyToMe && (
        <div className="post-reply-to">Replied to you</div>
      )}

      {post.replyToAuthor && (() => {
        // Mastodon handles are stored with a leading @ ("@user@instance");
        // Bluesky handles aren't. Strip so the rendered "@" prefix doesn't
        // double up on Mastodon parents.
        const replyToHandle = post.replyToAuthor.handle.replace(/^@/, "");
        return (
          <div className="post-reply-to">
            In reply to{" "}
            {post.replyToAuthor.dbPostId > 0 ? (
              <Link href={`/posts/${post.replyToAuthor.dbPostId}`} className="post-reply-to-link">
                @{replyToHandle}
              </Link>
            ) : post.replyToAuthor.postUrl ? (
              <a href={post.replyToAuthor.postUrl} target="_blank" rel="noopener noreferrer" className="post-reply-to-link">
                @{replyToHandle}
              </a>
            ) : (
              <span>@{replyToHandle}</span>
            )}
          </div>
        );
      })()}

      {post.alsoPostedOn && post.alsoPostedOn.length > 0 && (
        <div className="post-crosspost">
          Also on{" "}
          {post.alsoPostedOn.map((p, i) => {
            const name = p.platform === "bluesky" ? "Bluesky" : "Mastodon";
            return (
              <span key={p.platform}>
                {i > 0 && ", "}
                {p.postUrl ? (
                  <a href={p.postUrl} target="_blank" rel="noopener noreferrer" className="post-crosspost-link">
                    {name}
                  </a>
                ) : (
                  name
                )}
              </span>
            );
          })}
        </div>
      )}

      {/* When the post is just a bare cross-platform link, hide the raw URL — the
          quote card below stands in for it. */}
      {!isMirror && (
        <div className="post-content">
          {post.contentHtml ? (
            <SafeHtml html={post.contentHtml} />
          ) : post.content ? (
            <SafeHtml html={linkifyText(post.content)} />
          ) : null}
        </div>
      )}

      {mediaItems.length > 0 && (() => {
        const imageItems = mediaItems
          .map((m, idx) => ({ m, idx }))
          .filter(({ m }) => m.type !== "video" && m.type !== "gifv");
        const imageList = imageItems.map(({ m }) => ({ url: m.url, alt: m.alt || "" }));
        return (
          <div className={`post-media ${mediaItems.length === 1 ? "single" : "grid"}`}>
            {mediaItems.map((m, i) => {
              if (m.type === "video" || m.type === "gifv") {
                return (
                  <VideoPlayer
                    key={i}
                    src={m.url}
                    poster={m.thumbnailUrl}
                    alt={m.alt}
                    width={m.width}
                    height={m.height}
                  />
                );
              }
              const imgIndex = imageItems.findIndex((it) => it.idx === i);
              const singleAspect =
                mediaItems.length === 1 && m.width && m.height
                  ? { aspectRatio: `${m.width} / ${m.height}` }
                  : undefined;
              return (
                <img
                  key={i}
                  src={m.thumbnailUrl || m.url}
                  alt={m.alt || ""}
                  className="post-media-img post-media-img-clickable"
                  style={singleAspect}
                  loading="lazy"
                  decoding="async"
                  onClick={(e) => openImageModal(imageList, imgIndex, e)}
                />
              );
            })}
          </div>
        );
      })()}

      {post.linkCard && !isMirror && (
        /\.gif(\?|$)/i.test(post.linkCard.url) ? (
          <a
            href={post.linkCard.url}
            target="_blank"
            rel="noopener noreferrer"
            className="post-gif"
            onClick={(e) => e.stopPropagation()}
          >
            <img
              src={post.linkCard.url}
              alt={post.linkCard.title || ""}
              className="post-gif-img"
              loading="lazy"
              decoding="async"
            />
          </a>
        ) : (
        <a
          href={post.linkCard.url}
          target="_blank"
          rel="noopener noreferrer"
          className="post-link-card"
          onClick={(e) => e.stopPropagation()}
        >
          {post.linkCard.thumb && (
            <img
              src={post.linkCard.thumb}
              alt=""
              className="post-link-card-thumb"
              loading="lazy"
              decoding="async"
            />
          )}
          <div className="post-link-card-text">
            <span className="post-link-card-title">{post.linkCard.title}</span>
            {post.linkCard.description && (
              <span className="post-link-card-description">{post.linkCard.description}</span>
            )}
            <span className="post-link-card-url">{safeHostname(post.linkCard.url)}</span>
          </div>
        </a>
        )
      )}

      {(post.quotedPost || mirrorQuote) && (post.quotedPost || mirrorQuote)!.authorHandle && (() => {
        const qp = (post.quotedPost || mirrorQuote)!;
        const qpUrl = getQuotedPostUrl(qp);
        const qpPlatform = getQuotedPostPlatform(qp);
        // Mastodon handles are stored as "@user@instance" — strip the leading
        // @ so the rendered "@" prefix doesn't double up.
        const qpHandleDisplay = qp.authorHandle.replace(/^@/, "");

        function handleQuotedPostClick(e: React.MouseEvent<HTMLElement>) {
          e.stopPropagation();
          const target = e.target as HTMLElement;
          if (target.closest("a") || target.closest("button") || target.tagName === "IMG") return;
          if (!qp.uri) return;

          // Bluesky quotes have an AT URI → open the in-app thread. Mastodon
          // quotes carry only a URL (no status id we can key on) → open on the
          // platform.
          if (qpPlatform === "bluesky" && qp.uri.startsWith("at://")) {
            router.push(`/posts/${encodeURIComponent(`bluesky:${qp.uri}`)}`);
          } else if (qpUrl) {
            window.open(qpUrl, "_blank", "noopener,noreferrer");
          }
        }

        return (
          <div className="quoted-post quoted-post-clickable" onClick={handleQuotedPostClick}>
            <div className="quoted-post-author">
              {qp.authorAvatar && (
                <img
                  src={qp.authorAvatar}
                  alt=""
                  className="quoted-post-avatar"
                  width={20}
                  height={20}
                  loading="lazy"
                  decoding="async"
                />
              )}
              <span className="quoted-post-name">
                {qp.authorDisplayName || qpHandleDisplay}
              </span>
              <span className="quoted-post-handle">@{qpHandleDisplay}</span>
            </div>
            {qp.contentHtml ? (
              <SafeHtml
                className="quoted-post-content"
                html={qp.contentHtml}
              />
            ) : qp.text ? (
              <div className="quoted-post-content">
                <SafeHtml html={linkifyText(qp.text)} />
              </div>
            ) : null}
            {qp.media && qp.media.length > 0 && (() => {
              const qpMedia = qp.media;
              const imageItems = qpMedia
                .map((m, idx) => ({ m, idx }))
                .filter(({ m }) => m.type !== "video" && m.type !== "gifv");
              const imageList = imageItems.map(({ m }) => ({ url: m.url, alt: m.alt || "" }));
              return (
                <div className={`post-media ${qpMedia.length === 1 ? "single" : "grid"}`}>
                  {qpMedia.map((m, i) => {
                    if (m.type === "video" || m.type === "gifv") {
                      return (
                        <VideoPlayer
                          key={i}
                          src={m.url}
                          poster={m.thumbnailUrl}
                          alt={m.alt}
                          width={m.width}
                          height={m.height}
                        />
                      );
                    }
                    const imgIndex = imageItems.findIndex((it) => it.idx === i);
                    const singleAspect =
                      qpMedia.length === 1 && m.width && m.height
                        ? { aspectRatio: `${m.width} / ${m.height}` }
                        : undefined;
                    return (
                      <img
                        key={i}
                        src={m.thumbnailUrl || m.url}
                        alt={m.alt || ""}
                        className="post-media-img post-media-img-clickable"
                        style={singleAspect}
                        loading="lazy"
                        decoding="async"
                        onClick={(e) => openImageModal(imageList, imgIndex, e)}
                      />
                    );
                  })}
                </div>
              );
            })()}
          </div>
        );
      })()}

      <div className="post-engagement">
        <button
          className="post-reply-btn"
          onClick={handleReplyToggle}
          title="Reply"
        >
          <svg className="post-stat-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
          </svg>
          {localReplyCount > 0 && <span>{formatCount(localReplyCount)}</span>}
        </button>
        <div className="post-repost-wrapper">
          <button
            className={`post-repost-btn${reposted ? " post-reposted" : ""}`}
            onClick={handleRepostMenuToggle}
            disabled={reposting}
            title="Repost"
          >
            <svg className="post-stat-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17 1l4 4-4 4" /><path d="M3 11V9a4 4 0 0 1 4-4h14" />
              <path d="M7 23l-4-4 4-4" /><path d="M21 13v2a4 4 0 0 1-4 4H3" />
            </svg>
            {localRepostCount > 0 && <span>{formatCount(localRepostCount)}</span>}
          </button>
          {repostMenuOpen && (
            <div className="post-repost-menu" onClick={(e) => e.stopPropagation()}>
              <button className="post-repost-menu-item" onClick={handleRepost}>
                {reposted ? "Undo repost" : "Repost"}
              </button>
              <button className="post-repost-menu-item" onClick={handleQuoteOpen}>
                Quote post
              </button>
            </div>
          )}
        </div>
        <button
          className={`post-favorite-btn${favorited ? " post-favorited" : ""}`}
          onClick={handleFavorite}
          title={favorited ? "Unfavorite" : "Favorite"}
        >
          <svg className="post-stat-icon" width="16" height="16" viewBox="0 0 24 24" fill={favorited ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z" />
          </svg>
          {localLikeCount > 0 && <span>{formatCount(localLikeCount)}</span>}
        </button>
      </div>



      {modalState && (
        <ImageModal
          images={modalState.images}
          index={modalState.index}
          onClose={() => setModalState(null)}
          onNavigate={(newIndex) => setModalState({ ...modalState, index: newIndex })}
        />
      )}
    </article>
  );
});
