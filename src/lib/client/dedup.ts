// Client-side dedup + cross-post merge. Uses a fast synchronous 64-bit hash
// (two independent FNV-1a/mix lanes → 16-char hex) instead of async WebCrypto
// SHA-256 IPC, since dedup is 100% client-local and never needs cryptographic
// preimage resistance.

import type { ClientPost, CrossPost } from "./types";

function normalizeForDedup(content: string): string {
  return content
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\b[\w-]+\.[\w-]+\.\w{2,}\/\S*/g, "")
    .replace(/\b[\w-]+\.\w{2,}\/\S*/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 100);
}

// Fast synchronous 64-bit hash (cyrb53-style dual 32-bit state → 16 hex chars).
function hash64Hex(str: string): string {
  let h1 = 0xdeadbeef ^ str.length;
  let h2 = 0x41c6ce57 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return ((h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0"));
}

export function computeDedupeHashSync(content: string): string | null {
  const normalized = normalizeForDedup(content);
  if (normalized.length === 0) return null;
  return hash64Hex(normalized);
}

export async function computeDedupeHash(content: string): Promise<string | null> {
  return computeDedupeHashSync(content);
}

// Computes + assigns dedupe hashes for a batch of freshly-mapped posts.
// Runs synchronously (zero async WebCrypto IPC overhead) and mutates in place.
export function attachDedupeHashes(posts: ClientPost[]): ClientPost[] {
  for (const p of posts) {
    if (!p.dedupeHash) {
      p.dedupeHash = computeDedupeHashSync(p.content || "");
    }
  }
  return posts;
}

// Identifies the author for dedup. Resolved persons collapse across platforms
// via personId; everyone else gets a per-handle key that can't match across
// platforms.
function authorKeyFor(post: ClientPost): string {
  // The viewer's own accounts share one bucket so their cross-posts collapse
  // even before identity resolution links the accounts to a person.
  if (post.author?.isSelf) return "me";
  if (post.person?.id) return `p:${post.person.id}`;
  return `h:${post.author?.handle ?? "?"}`;
}

// Cross-posts only collapse when we're confident it's the same author.
function dedupSeenKey(hash: string, post: ClientPost): string {
  return `${hash}|${authorKeyFor(post)}`;
}

function crossPostOf(post: ClientPost): CrossPost {
  return {
    platform: post.platform,
    postUrl: post.postUrl,
    platformPostId: post.platformPostId,
    platformPostCid: post.platformPostCid,
    threadRootId: post.threadRootId,
    threadRootCid: post.threadRootCid,
  };
}

// Collapses cross-posted content into a single entry carrying `alsoPostedOn`.
// `posts` must be pre-sorted newest-first. Always resets `alsoPostedOn` on
// entries before merging so repeated merges on in-memory posts never duplicate
// mirrors.
export function mergeTimeline(posts: ClientPost[]): ClientPost[] {
  const seen = new Map<string, number>();
  const result: ClientPost[] = [];

  for (const raw of posts) {
    // Shallow-copy with a fresh alsoPostedOn when reusing cached objects so
    // re-merging doesn't mutate prior arrays or duplicate mirrors.
    const post = raw.alsoPostedOn.length > 0 ? { ...raw, alsoPostedOn: [] } : raw;
    const hash = post.dedupeHash;
    const seenKey = hash ? dedupSeenKey(hash, post) : null;

    if (seenKey && seen.has(seenKey)) {
      const idx = seen.get(seenKey)!;
      const existing = result[idx];

      const newHasQuote = !!post.quotedPost;
      const existingHasQuote = !!existing.quotedPost;

      if (newHasQuote && !existingHasQuote) {
        // Promote the quote-carrying side to primary; demote the old one.
        post.alsoPostedOn = [crossPostOf(existing), ...existing.alsoPostedOn];
        result[idx] = post;
      } else if (!existing.alsoPostedOn.some((p) => p.platform === post.platform)) {
        existing.alsoPostedOn.push(crossPostOf(post));
      }
      continue;
    }

    if (seenKey) seen.set(seenKey, result.length);
    result.push(post);
  }

  return result;
}
