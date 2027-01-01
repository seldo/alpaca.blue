"use client";

import { memo, useMemo, useSyncExternalStore } from "react";
import { sanitizeHtml } from "@/lib/client/sanitize";

const subscribe = () => () => {};

// Renders untrusted HTML (post bodies, quoted posts, Mastodon bios) after
// sanitizing it. Memoized on `html` (and backed by an LRU cache in sanitize.ts)
// so re-renders never re-invoke DOMPurify's HTML parser.
export const SafeHtml = memo(function SafeHtml({
  html,
  className,
}: {
  html: string | null | undefined;
  className?: string;
}) {
  const isClient = useSyncExternalStore(subscribe, () => true, () => false);
  const clean = useMemo(() => (isClient ? sanitizeHtml(html) : ""), [isClient, html]);
  if (!isClient) return <div className={className} />;
  return <div className={className} dangerouslySetInnerHTML={{ __html: clean }} />;
});
