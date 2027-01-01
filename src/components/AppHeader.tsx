"use client";

import { useState, useEffect, type ReactNode } from "react";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import dynamic from "next/dynamic";
import type { ReplyTarget, QuoteTarget } from "@/components/CreatePost";
import type { BootstrapPayload, BootstrapUser } from "@/lib/server-bootstrap";
import { hydrateFromBootstrap, getCachedUser, fetchCurrentUser } from "@/lib/client/bootstrap";
import { clearLocalData } from "@/lib/client/local-data";

// Lazy-load the composer (plus expandBareDomains + 17KB IANA TLD list) only
// when the user opens Compose/Reply/Quote.
const CreatePost = dynamic(
  () => import("@/components/CreatePost").then((m) => m.CreatePost),
  { ssr: false, loading: () => <div className="spinner-container"><div className="spinner" /></div> },
);

function getScreenTitle(pathname: string): string {
  if (pathname === "/profile") return "Profile";
  if (pathname === "/timeline" || pathname === "/") return "Timeline";
  if (pathname.startsWith("/posts/")) return "Post";
  if (pathname === "/mentions") return "Mentions";
  if (pathname === "/identities") return "Identities";
  if (pathname.startsWith("/identities/")) return "Identity";
  if (pathname.startsWith("/persons/")) return "Person";
  if (pathname === "/settings") return "Settings";
  return "alpaca.blue";
}

function isTimelineRoute(pathname: string): boolean {
  return pathname === "/timeline" || pathname === "/";
}

// Tapping a bottombar tab while already on its route shouldn't be a no-op.
// Mirror the Twitter/Bluesky pattern: scroll to top and trigger a refresh.
// The active page listens for `feed:refresh` and runs its own reload.
function sameRouteTapToRefresh(
  e: React.MouseEvent<HTMLAnchorElement>,
  href: string,
  pathname: string,
) {
  const isSame = href === "/timeline" ? isTimelineRoute(pathname) : pathname === href;
  if (!isSame) return; // let Link navigate normally
  e.preventDefault();
  window.scrollTo({ top: 0, behavior: "smooth" });
  window.dispatchEvent(new CustomEvent("feed:refresh"));
}

export function AppLayout({
  children,
  bootstrap = null,
}: {
  children: ReactNode;
  bootstrap?: BootstrapPayload | null;
}) {
  // Seed client singletons (IndexedDB userId, Bluesky/Mastodon credentials,
  // slim identity map, settings) synchronously inside the lazy useState
  // initializer so child feed hooks immediately read them on first mount
  // without firing duplicate boot API calls.
  const [user, setUser] = useState<BootstrapUser | null>(() => {
    if (bootstrap) hydrateFromBootstrap(bootstrap);
    return bootstrap?.user ?? getCachedUser();
  });
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeReplyTo, setComposeReplyTo] = useState<ReplyTarget | undefined>(undefined);
  const [composeQuoteOf, setComposeQuoteOf] = useState<QuoteTarget | undefined>(undefined);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const router = useRouter();
  const pathname = usePathname();
  const screenTitle = getScreenTitle(pathname);

  useEffect(() => {
    if (user) return;
    fetchCurrentUser().then((data) => {
      if (data) setUser(data);
    });
  }, [user]);

  // Listen for compose:open events fired by other components (e.g. PostCard
  // reply / quote buttons). detail.replyTo or detail.quoteOf is optional —
  // when one is present, the compose view opens in that mode with the
  // referenced post shown at the top.
  useEffect(() => {
    function handler(e: Event) {
      const detail = (e as CustomEvent<{ replyTo?: ReplyTarget; quoteOf?: QuoteTarget }>).detail;
      setComposeReplyTo(detail?.replyTo);
      setComposeQuoteOf(detail?.quoteOf);
      setComposeOpen(true);
    }
    window.addEventListener("compose:open", handler);
    return () => window.removeEventListener("compose:open", handler);
  }, []);

  function closeCompose() {
    setComposeOpen(false);
    setComposeReplyTo(undefined);
    setComposeQuoteOf(undefined);
  }

  // Freeze the background page while the compose modal is open. On iOS, focusing
  // the textarea makes Safari scroll the (long) timeline to reveal the input and
  // shove the layout viewport around — that displacement is what was leaving a
  // gap and drifting the sheet. Pinning the body removes anything for iOS to
  // scroll, so visualViewport.offsetTop collapses to ~0 and the geometry below
  // becomes reliable. We restore the scroll position on close.
  useEffect(() => {
    if (!composeOpen) return;
    const body = document.body;
    const scrollY = window.scrollY;
    const prev = {
      position: body.style.position,
      top: body.style.top,
      left: body.style.left,
      right: body.style.right,
      width: body.style.width,
      overflow: body.style.overflow,
    };
    body.style.position = "fixed";
    body.style.top = `-${scrollY}px`;
    body.style.left = "0";
    body.style.right = "0";
    body.style.width = "100%";
    body.style.overflow = "hidden";
    return () => {
      body.style.position = prev.position;
      body.style.top = prev.top;
      body.style.left = prev.left;
      body.style.right = prev.right;
      body.style.width = prev.width;
      body.style.overflow = prev.overflow;
      window.scrollTo(0, scrollY);
    };
  }, [composeOpen]);

  // Pin the compose modal to the visual viewport while it's open. With the
  // background frozen (above), the soft keyboard simply shrinks the visual
  // viewport. We mirror its size/offset into CSS vars; the overlay is sized to
  // the visual viewport and counter-translated by its offset so it covers
  // exactly the visible area above the keyboard, with no undimmed strip below
  // the sheet. Re-applied on every resize/scroll for safety.
  useEffect(() => {
    if (!composeOpen) return;
    const vv = window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    function update() {
      // Everything below the visual viewport — on iOS 26 that's not just the
      // keys but the hostname bubble, the accessory bar, and the suggestion
      // strip, all translucent. The backdrop + sheet must fill this so the
      // page doesn't show through behind them.
      const keyboardHeight = Math.max(
        0,
        window.innerHeight - vv!.height - vv!.offsetTop,
      );
      root.style.setProperty("--vv-width", `${vv!.width}px`);
      root.style.setProperty("--vv-height", `${vv!.height}px`);
      root.style.setProperty("--vv-left", `${vv!.offsetLeft}px`);
      root.style.setProperty("--vv-top", `${vv!.offsetTop}px`);
      root.style.setProperty("--keyboard-height", `${keyboardHeight}px`);
    }
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    window.addEventListener("scroll", update, true);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      window.removeEventListener("scroll", update, true);
      root.style.removeProperty("--vv-width");
      root.style.removeProperty("--vv-height");
      root.style.removeProperty("--vv-left");
      root.style.removeProperty("--vv-top");
      root.style.removeProperty("--keyboard-height");
    };
  }, [composeOpen]);

  // Close drawer on route change.
  const [prevPathname, setPrevPathname] = useState(pathname);
  if (prevPathname !== pathname) {
    setPrevPathname(pathname);
    if (drawerOpen) setDrawerOpen(false);
  }

  async function handleLogout() {
    // Clear local data first: it needs the session to know which user's
    // cache to delete.
    await clearLocalData();
    await fetch("/api/auth/logout", { method: "POST" });
    setUser(null);
    router.push("/login");
  }

  return (
    <div className="app-layout">
      {user?.needsReauth && (
        <div className="reauth-banner">
          Bluesky needs to be reconnected.{" "}
          <button className="reauth-banner-btn" onClick={handleLogout}>Log out and back in</button>
          {" "}to fix this.
        </div>
      )}
      <div className="app-layout-body">
      <aside className="app-sidebar">
        <div className="app-sidebar-top">
          <Link href="/timeline" className="app-sidebar-logo">
            <img src="/logomark.svg" alt="" className="app-sidebar-logo-icon" />
            <img src="/logo-horizontal.svg" alt="alpaca.blue" className="app-sidebar-logo-full" />
          </Link>

          {user?.avatarUrl && (
            <Link
              href="/profile"
              className={`app-sidebar-profile${pathname === "/profile" ? " app-sidebar-profile-active" : ""}`}
              title="Profile"
            >
              <img src={user.avatarUrl} alt="" className="app-sidebar-avatar" />
              <div className="app-sidebar-userinfo">
                <span className="app-sidebar-displayname">{user.displayName || user.blueskyHandle}</span>
                <span className="app-sidebar-handle">@{user.blueskyHandle}</span>
              </div>
            </Link>
          )}

          <nav className="app-sidebar-nav">
            <Link
              href="/timeline"
              className={`app-sidebar-item${isTimelineRoute(pathname) || pathname.startsWith("/posts/") ? " app-sidebar-active" : ""}`}
              title="Timeline"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="17" y1="10" x2="3" y2="10" />
                <line x1="21" y1="6" x2="3" y2="6" />
                <line x1="21" y1="14" x2="3" y2="14" />
                <line x1="17" y1="18" x2="3" y2="18" />
              </svg>
              <span className="app-sidebar-label">Timeline</span>
            </Link>
            <Link
              href="/mentions"
              className={`app-sidebar-item${pathname === "/mentions" ? " app-sidebar-active" : ""}`}
              title="Mentions"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="4" />
                <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94" />
              </svg>
              <span className="app-sidebar-label">Mentions</span>
            </Link>
            <Link
              href="/identities"
              className={`app-sidebar-item${pathname === "/identities" || pathname.startsWith("/persons/") ? " app-sidebar-active" : ""}`}
              title="Identities"
            >
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                <circle cx="9" cy="7" r="4" />
                <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                <path d="M16 3.13a4 4 0 0 1 0 7.75" />
              </svg>
              <span className="app-sidebar-label">Identities</span>
            </Link>
          </nav>

          <button
            className="btn btn-primary app-sidebar-compose"
            onClick={() => setComposeOpen(true)}
            aria-label="New post"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            <span className="app-sidebar-label">New Post</span>
          </button>
        </div>

        <div className="app-sidebar-bottom">
          <Link
            href="/settings"
            className={`app-sidebar-item${pathname === "/settings" ? " app-sidebar-active" : ""}`}
            title="Settings"
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
            <span className="app-sidebar-label">Settings</span>
          </Link>
          <button onClick={handleLogout} className="app-sidebar-item app-sidebar-logout" title="Log out">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <polyline points="16 17 21 12 16 7" />
              <line x1="21" y1="12" x2="9" y2="12" />
            </svg>
            <span className="app-sidebar-label">Log out</span>
          </button>
        </div>
      </aside>
      <header className="app-topbar">
        <button
          className="app-topbar-btn"
          onClick={() => setDrawerOpen(true)}
          aria-label="Open menu"
        >
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="3" y1="6" x2="21" y2="6" />
            <line x1="3" y1="12" x2="21" y2="12" />
            <line x1="3" y1="18" x2="21" y2="18" />
          </svg>
        </button>
        <h1 className="app-topbar-title">{screenTitle}</h1>
        <Link href="/settings" className="app-topbar-btn" aria-label="Settings">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </Link>
      </header>

      {drawerOpen && (
        <div className="app-drawer-backdrop" onClick={() => setDrawerOpen(false)}>
          <nav className="app-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="app-drawer-header">
              <Link href="/timeline" className="app-drawer-logo">
                <img src="/logo-horizontal.svg" alt="alpaca.blue" />
              </Link>
              <button
                className="app-drawer-close"
                onClick={() => setDrawerOpen(false)}
                aria-label="Close menu"
              >
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>
            {user?.avatarUrl && (
              <div className="app-drawer-profile">
                <img src={user.avatarUrl} alt="" className="app-drawer-avatar" />
                <div className="app-drawer-userinfo">
                  <span className="app-drawer-displayname">{user.displayName || user.blueskyHandle}</span>
                  <span className="app-drawer-handle">@{user.blueskyHandle}</span>
                </div>
              </div>
            )}
            <div className="app-drawer-items">
              <Link href="/profile" className={`app-drawer-item${pathname === "/profile" ? " app-drawer-active" : ""}`}>Profile</Link>
              <Link href="/timeline" className={`app-drawer-item${isTimelineRoute(pathname) || pathname.startsWith("/posts/") ? " app-drawer-active" : ""}`}>Timeline</Link>
              <Link href="/mentions" className={`app-drawer-item${pathname === "/mentions" ? " app-drawer-active" : ""}`}>Mentions</Link>
              <Link href="/identities" className={`app-drawer-item${pathname === "/identities" || pathname.startsWith("/persons/") || pathname.startsWith("/identities/") ? " app-drawer-active" : ""}`}>Identities</Link>
              <Link href="/settings" className={`app-drawer-item${pathname === "/settings" ? " app-drawer-active" : ""}`}>Settings</Link>
              <button onClick={handleLogout} className="app-drawer-item app-drawer-logout">Log out</button>
            </div>
          </nav>
        </div>
      )}

      <div className="app-content">
        {children}
      </div>

      {composeOpen && (
        <div className="create-post-modal-backdrop" onClick={closeCompose}>
          <div className="create-post-modal" onClick={(e) => e.stopPropagation()}>
            <p className="create-post-modal-title">
              {composeReplyTo ? "Reply" : composeQuoteOf ? "Quote post" : "New Post"}
            </p>
            <CreatePost
              replyTo={composeReplyTo}
              quoteOf={composeQuoteOf}
              onClose={closeCompose}
              onPosted={() => {
                closeCompose();
                window.dispatchEvent(new CustomEvent("posts:created"));
              }}
            />
          </div>
        </div>
      )}

      <nav className="app-bottombar">
        <Link
          href="/timeline"
          prefetch
          className={`app-bottombar-item${isTimelineRoute(pathname) || pathname.startsWith("/posts/") ? " app-bottombar-active" : ""}`}
          aria-label="Timeline"
          onClick={(e) => sameRouteTapToRefresh(e, "/timeline", pathname)}
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="17" y1="10" x2="3" y2="10" />
            <line x1="21" y1="6" x2="3" y2="6" />
            <line x1="21" y1="14" x2="3" y2="14" />
            <line x1="17" y1="18" x2="3" y2="18" />
          </svg>
        </Link>
        <Link
          href="/mentions"
          prefetch
          className={`app-bottombar-item${pathname === "/mentions" ? " app-bottombar-active" : ""}`}
          aria-label="Mentions"
          onClick={(e) => sameRouteTapToRefresh(e, "/mentions", pathname)}
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="4" />
            <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94" />
          </svg>
        </Link>
        <Link href="/profile" prefetch className={`app-bottombar-item${pathname === "/profile" ? " app-bottombar-active" : ""}`} aria-label="Profile">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="8" r="4" />
            <path d="M4 20c0-4 3.6-7 8-7s8 3 8 7" />
          </svg>
        </Link>
        <button
          type="button"
          className="app-bottombar-compose"
          onClick={() => setComposeOpen(true)}
          aria-label="New post"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
          </svg>
        </button>
      </nav>
      </div>
    </div>
  );
}
