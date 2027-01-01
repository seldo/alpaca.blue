import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "@/lib/client/router";
import { AppLayout } from "@/components/AppHeader";
import TimelinePage from "@/pages/TimelinePage";
import { isAuthFailed, loadBootstrap, subscribeUser } from "@/lib/client/bootstrap";

// Code-split secondary routes so cold load downloads only the shell + Timeline.
const LoginPage = lazy(() => import("@/pages/LoginPage"));
const MentionsPage = lazy(() => import("@/pages/MentionsPage"));
const ProfilePage = lazy(() => import("@/pages/ProfilePage"));
const SettingsPage = lazy(() => import("@/pages/SettingsPage"));
const IdentitiesPage = lazy(() => import("@/pages/IdentitiesPage"));
const IdentityPage = lazy(() => import("@/pages/IdentityPage"));
const PersonPage = lazy(() => import("@/pages/PersonPage"));
const PostDetailPage = lazy(() => import("@/pages/PostDetailPage"));

const Spinner = (
  <div className="spinner-container">
    <div className="spinner" />
  </div>
);

type KeepAliveKey = "timeline" | "mentions";

function routeKeyOf(pathname: string): string {
  if (pathname === "/" || pathname === "/timeline") return "timeline";
  if (pathname === "/mentions") return "mentions";
  return pathname;
}

export function App() {
  const pathname = usePathname();
  const router = useRouter();
  const isLogin = pathname === "/login";

  // Keep Timeline and Mentions mounted once visited so navigating to a post
  // or switching tabs preserves DOM, ProgressiveFeed count, and exact scrollY.
  const isTimeline = pathname === "/" || pathname === "/timeline";
  const isMentions = pathname === "/mentions";
  const [mountedTabs, setMountedTabs] = useState<Record<KeepAliveKey, boolean>>(() => ({
    timeline: isTimeline,
    mentions: isMentions,
  }));

  if (isTimeline && !mountedTabs.timeline) {
    setMountedTabs((prev) => ({ ...prev, timeline: true }));
  }
  if (isMentions && !mountedTabs.mentions) {
    setMountedTabs((prev) => ({ ...prev, mentions: true }));
  }

  // Save/restore per-route scrollY across navigations.
  const scrollByRoute = useRef<Map<string, number>>(new Map());
  const prevRouteRef = useRef<string>(routeKeyOf(pathname));

  useEffect(() => {
    const onScroll = () => {
      scrollByRoute.current.set(prevRouteRef.current, window.scrollY);
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useLayoutEffect(() => {
    const nextKey = routeKeyOf(pathname);
    if (prevRouteRef.current !== nextKey) {
      prevRouteRef.current = nextKey;
      const saved = scrollByRoute.current.get(nextKey) ?? 0;
      window.scrollTo(0, saved);
    }
  }, [pathname]);

  // Auth guard: kick off /api/bootstrap immediately on authenticated routes;
  // redirect to /login if the server returns 401.
  useEffect(() => {
    if (isLogin) return;
    const check = () => {
      if (isAuthFailed()) router.replace("/login");
    };
    const unsub = subscribeUser(check);
    void loadBootstrap().then(() => check());
    return unsub;
  }, [isLogin, router]);

  if (isLogin) {
    return (
      <Suspense fallback={Spinner}>
        <LoginPage />
      </Suspense>
    );
  }

  // Render any active non-keep-alive route.
  let activePage: preact.ComponentChild = null;
  if (!isTimeline && !isMentions) {
    if (pathname === "/profile") {
      activePage = <ProfilePage />;
    } else if (pathname === "/settings") {
      activePage = <SettingsPage />;
    } else if (pathname === "/identities") {
      activePage = <IdentitiesPage />;
    } else if (pathname.startsWith("/posts/")) {
      const rawId = pathname.slice("/posts/".length);
      activePage = <PostDetailPage key={rawId} rawId={rawId} />;
    } else if (pathname.startsWith("/persons/")) {
      const personId = pathname.slice("/persons/".length);
      activePage = <PersonPage key={personId} personId={personId} />;
    } else if (pathname.startsWith("/identities/")) {
      const rawId = pathname.slice("/identities/".length);
      activePage = <IdentityPage key={rawId} rawId={rawId} />;
    }
  }

  return (
    <AppLayout>
      {mountedTabs.timeline && (
        <div style={{ display: isTimeline ? undefined : "none" }}>
          <TimelinePage active={isTimeline} />
        </div>
      )}
      {mountedTabs.mentions && (
        <div style={{ display: isMentions ? undefined : "none" }}>
          <Suspense fallback={Spinner}>
            <MentionsPage active={isMentions} />
          </Suspense>
        </div>
      )}
      {activePage && <Suspense fallback={Spinner}>{activePage}</Suspense>}
    </AppLayout>
  );
}
