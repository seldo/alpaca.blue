import { memo, useMemo } from "react";
import { sanitizeHtml } from "@/lib/client/sanitize";

// Renders untrusted HTML (post bodies, quoted posts, Mastodon bios) after
// sanitizing it. Memoized on `html` and backed by an 800-entry LRU cache in
// sanitize.ts. Pure client SPA → renders synchronously on frame 1.
export const SafeHtml = memo(function SafeHtml({
  html,
  className,
}: {
  html: string | null | undefined;
  className?: string;
}) {
  const clean = useMemo(() => sanitizeHtml(html), [html]);
  return <div className={className} dangerouslySetInnerHTML={{ __html: clean }} />;
});
