// Main-thread RPC bridge to feed.worker.ts, with automatic synchronous fallback
// when Web Workers are unavailable.

import type { ClientPost } from "./types";
import { byFeedTimeDesc } from "./types";
import type { IdentityMap } from "./identities";
import { enrichAuthor } from "./identities";
import { attachDedupeHashes, mergeTimeline } from "./dedup";
import type { SlimMapTransfer, WorkerRequest, WorkerResponse } from "./feed.worker";

let worker: Worker | null = null;
let workerFailed = false;
let nextId = 1;
const pending = new Map<number, { resolve: (p: ClientPost[]) => void; reject: (e: Error) => void }>();

function getWorker(): Worker | null {
  if (workerFailed || typeof Worker === "undefined") return null;
  if (!worker) {
    try {
      worker = new Worker(new URL("./feed.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
        const msg = ev.data;
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg.posts);
        else entry.reject(new Error(msg.error));
      };
      worker.onerror = () => {
        workerFailed = true;
        worker?.terminate();
        worker = null;
        for (const [, entry] of pending) entry.reject(new Error("Worker crashed"));
        pending.clear();
      };
    } catch {
      workerFailed = true;
      return null;
    }
  }
  return worker;
}

// Cache serialized slim-map transfer payload by IdentityMap reference so we
// don't re-convert the Map on every merge call.
let cachedMapRef: IdentityMap | null = null;
let cachedTransfer: SlimMapTransfer | null = null;

function serializeMap(map: IdentityMap | null): SlimMapTransfer | null {
  if (!map) return null;
  if (map === cachedMapRef && cachedTransfer) return cachedTransfer;
  cachedMapRef = map;
  cachedTransfer = {
    byHandleEntries: Array.from(map.byHandle.entries()),
    myHandles: Array.from(map.myHandles),
  };
  return cachedTransfer;
}

function mergeSync(
  posts: ClientPost[],
  map: IdentityMap | null,
  excludeReplies: boolean,
  limit: number,
): ClientPost[] {
  const list = excludeReplies ? posts.filter((p) => !p.replyToId) : [...posts];
  attachDedupeHashes(list);
  list.sort(byFeedTimeDesc);
  const trimmed = list.slice(0, limit);
  if (map) {
    for (const p of trimmed) enrichAuthor(p, map);
  }
  return mergeTimeline(trimmed);
}

// Runs enrich + sort + dedup + cross-post merge off the main thread when the
// batch is large enough to benefit (small batches run in <1ms inline).
export async function mergePostsOffThread(
  posts: ClientPost[],
  map: IdentityMap | null,
  opts: { excludeReplies?: boolean; limit?: number } = {},
): Promise<ClientPost[]> {
  const excludeReplies = opts.excludeReplies ?? false;
  const limit = opts.limit ?? 300;
  if (posts.length < 30) {
    return mergeSync(posts, map, excludeReplies, limit);
  }
  const w = getWorker();
  if (!w) return mergeSync(posts, map, excludeReplies, limit);

  const id = nextId++;
  return new Promise<ClientPost[]>((resolve) => {
    pending.set(id, {
      resolve,
      reject: () => resolve(mergeSync(posts, map, excludeReplies, limit)),
    });
    const req: WorkerRequest = {
      id,
      type: "merge",
      posts,
      map: serializeMap(map),
      excludeReplies,
      limit,
    };
    w.postMessage(req);
  });
}
