"use client";

import { memo, useState, useCallback } from "react";

interface AvatarProps {
  identityId?: number | null;
  src: string;
  alt?: string;
  className?: string;
  style?: React.CSSProperties;
}

// Renders an identity avatar with lazy loading and async decoding so offscreen
// avatars never compete with above-the-fold content. If the CDN URL 404s, POST
// once to /api/identities/{id}/refresh to pull a fresh URL.
export const Avatar = memo(function Avatar({
  identityId,
  src,
  alt = "",
  className,
  style,
}: AvatarProps) {
  const [currentSrc, setCurrentSrc] = useState(src);
  const [retried, setRetried] = useState(false);
  const [prevSrc, setPrevSrc] = useState(src);

  if (src !== prevSrc) {
    setPrevSrc(src);
    setCurrentSrc(src);
    setRetried(false);
  }

  const handleError = useCallback(async () => {
    if (retried || !identityId) return;
    setRetried(true);
    try {
      const res = await fetch(`/api/identities/${identityId}/refresh`, { method: "POST" });
      if (!res.ok) return;
      const data = (await res.json()) as { avatarUrl: string | null };
      if (data.avatarUrl && data.avatarUrl !== currentSrc) {
        setCurrentSrc(data.avatarUrl);
      }
    } catch {
      // swallow — keep showing the broken icon
    }
  }, [identityId, retried, currentSrc]);

  return (
    <img
      src={currentSrc}
      alt={alt}
      className={className}
      style={style}
      width={48}
      height={48}
      loading="lazy"
      decoding="async"
      onError={handleError}
    />
  );
});
