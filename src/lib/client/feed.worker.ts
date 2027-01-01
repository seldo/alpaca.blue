// Dedicated Web Worker for CPU-intensive feed processing:
// author enrichment, newest-first sorting, dedupe hashing, and cross-platform
// timeline merging — keeping the main UI thread completely free for scrolling.

import type { ClientPost } from "./types";
import { byFeedTimeDesc } from "./types";
import { attachDedupeHashes, mergeTimeline } from "./dedup";
import { mapMastodonStatus, type MastodonStatus } from "./transform";

export interface SlimMapTransfer {
  byHandleEntries: Array<[string, { id: number; personId: number | null; personDisplayName: string | null }]>;
  myHandles: string[];
}

export type WorkerRequest =
  | {
      id: number;
      type: "merge";
      posts: ClientPost[];
      map: SlimMapTransfer | null;
      excludeReplies: boolean;
      limit: number;
    }
  | {
      id: number;
      type: "mapMastodon";
      statuses: MastodonStatus[];
      instanceHost: string;
    };

export type WorkerResponse =
  | { id: number; ok: true; posts: ClientPost[] }
  | { id: number; ok: false; error: string };

function normHandle(handle: string): string {
  return handle.trim().toLowerCase().replace(/^@/, "");
}

function enrichAll(posts: ClientPost[], map: SlimMapTransfer): void {
  const byHandle = new Map(map.byHandleEntries);
  const myHandles = new Set(map.myHandles);
  for (const post of posts) {
    if (!post.author) continue;
    if (myHandles.has(normHandle(post.author.handle))) post.author.isSelf = true;
    const info = byHandle.get(post.author.handle);
    if (!info) continue;
    post.author.id = info.id;
    post.person = info.personId
      ? { id: info.personId, displayName: info.personDisplayName }
      : null;
  }
}

self.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  try {
    if (msg.type === "merge") {
      const list = msg.excludeReplies
        ? msg.posts.filter((p) => !p.replyToId)
        : [...msg.posts];
      attachDedupeHashes(list);
      list.sort(byFeedTimeDesc);
      const trimmed = list.slice(0, msg.limit);
      if (msg.map) enrichAll(trimmed, msg.map);
      const merged = mergeTimeline(trimmed);
      self.postMessage({ id: msg.id, ok: true, posts: merged } satisfies WorkerResponse);
      return;
    }
    if (msg.type === "mapMastodon") {
      const mapped = attachDedupeHashes(
        msg.statuses.map((s) => mapMastodonStatus(s, msg.instanceHost)),
      );
      self.postMessage({ id: msg.id, ok: true, posts: mapped } satisfies WorkerResponse);
      return;
    }
  } catch (err) {
    self.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    } satisfies WorkerResponse);
  }
};
