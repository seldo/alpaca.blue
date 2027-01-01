"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

// Progressively renders a large feed in chunks (default: 25 items initially,
// expanding by +25 as the user approaches the bottom). Avoids mounting 300+
// PostCards and all their DOM nodes / effects / observers on initial paint
// while preserving native window scrolling, pull-to-refresh, and Cmd+F.
export function ProgressiveFeed<T>({
  items,
  initialCount = 25,
  batchSize = 25,
  className = "timeline-feed",
  renderItem,
  footer,
}: {
  items: T[];
  initialCount?: number;
  batchSize?: number;
  className?: string;
  renderItem: (item: T, index: number) => ReactNode;
  footer?: ReactNode;
}) {
  const [visibleCount, setVisibleCount] = useState(() =>
    typeof IntersectionObserver === "undefined" ? Number.MAX_SAFE_INTEGER : initialCount,
  );
  const sentinelRef = useRef<HTMLDivElement>(null);
  const hasMoreLocal = visibleCount < items.length;

  useEffect(() => {
    if (!hasMoreLocal) return;
    const el = sentinelRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisibleCount((prev) => Math.min(prev + batchSize, items.length));
        }
      },
      { rootMargin: "900px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasMoreLocal, batchSize, items.length]);

  const slice = hasMoreLocal ? items.slice(0, visibleCount) : items;

  return (
    <div className={className}>
      {slice.map((item, i) => renderItem(item, i))}
      {hasMoreLocal && <div ref={sentinelRef} aria-hidden="true" style={{ height: 1 }} />}
      {!hasMoreLocal && footer}
    </div>
  );
}
