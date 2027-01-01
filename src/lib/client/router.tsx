// Minimal History API router for the Preact SPA (~100 lines, zero deps).
// Supports reactive pathname/search subscriptions, programmatic push/replace/back,
// and <Link> with native Cmd/Ctrl-click new-tab behavior.

import { useSyncExternalStore } from "preact/compat";
import type { ComponentChildren, JSX } from "preact";

const listeners = new Set<() => void>();

function emit() {
  for (const fn of listeners) fn();
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", emit);
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function getLocationSnapshot(): string {
  if (typeof window === "undefined") return "/";
  return window.location.pathname + window.location.search;
}

export function navigate(to: string, opts?: { replace?: boolean }): void {
  if (typeof window === "undefined") return;
  const current = window.location.pathname + window.location.search;
  if (to === current) return;
  if (opts?.replace) {
    window.history.replaceState(null, "", to);
  } else {
    window.history.pushState(null, "", to);
  }
  emit();
}

export function useLocation(): string {
  return useSyncExternalStore(subscribe, getLocationSnapshot);
}

export function usePathname(): string {
  const loc = useLocation();
  const q = loc.indexOf("?");
  return q === -1 ? loc : loc.slice(0, q);
}

export function useSearchParams(): URLSearchParams {
  const loc = useLocation();
  const q = loc.indexOf("?");
  return new URLSearchParams(q === -1 ? "" : loc.slice(q + 1));
}

const routerSingleton = {
  push: (href: string) => navigate(href, { replace: false }),
  replace: (href: string) => navigate(href, { replace: true }),
  back: () => {
    if (typeof window === "undefined") return;
    if (window.history.length > 1) window.history.back();
    else navigate("/timeline", { replace: true });
  },
};

export function useRouter() {
  return routerSingleton;
}

export interface LinkProps extends Omit<JSX.AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  href: string;
  prefetch?: boolean; // accepted for API compat; SPA routes are already local
  children?: ComponentChildren;
}

export function Link({ href, prefetch: _prefetch, onClick, children, ...rest }: LinkProps) {
  function handleClick(e: JSX.TargetedMouseEvent<HTMLAnchorElement>) {
    if (onClick) (onClick as (ev: JSX.TargetedMouseEvent<HTMLAnchorElement>) => void)(e);
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey ||
      rest.target === "_blank"
    ) {
      return;
    }
    if (/^https?:\/\//i.test(href)) return;
    e.preventDefault();
    navigate(href);
  }

  return (
    <a href={href} onClick={handleClick} {...rest}>
      {children}
    </a>
  );
}

export default Link;
