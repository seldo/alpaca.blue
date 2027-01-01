// IndexedDB-backed post store — holds per-feed posts so cold loads paint
// immediately and survive reloads. Raw IndexedDB (no dependency).
//
// Each feed (timeline / mentions / profile) gets its own object store so the
// same post appearing in two feeds can't clobber the other's view.

import type { ClientPost } from "./types";
import { storeKey, feedTime } from "./types";

// One database per user so a second account on the same browser never sees
// the previous account's cached feeds.
const LEGACY_DB_NAME = "alpaca";
const USER_HINT_KEY = "alpaca:last-user-id";
const DB_VERSION = 2;
const MAX_STORED_PER_FEED = 500;

export type Feed = "timeline" | "mentions" | "profile";

// Feed → object-store name. "timeline" keeps the original "posts" name.
const STORE: Record<Feed, string> = {
  timeline: "posts",
  mentions: "mentions",
  profile: "profile",
};

interface PostRecord {
  key: string; // `${platform}:${platformPostId}`
  // Indexed feed position (ISO; sorts lexicographically by time). This is the
  // repost time for a repost, so reposts sort where they happened.
  postedAt: string;
  post: ClientPost;
}

let dbPromise: Promise<IDBDatabase> | null = null;
let openedUserId: number | null = null;
let legacyDropped = false;

let userIdPromise: Promise<number> | null = null;
let knownUserId: number | null = null; // survives logout, for clearLocalPosts

function readUserIdHint(): number | null {
  try {
    const raw = localStorage.getItem(USER_HINT_KEY);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function writeUserIdHint(userId: number): void {
  try {
    localStorage.setItem(USER_HINT_KEY, String(userId));
  } catch {
    /* ignore */
  }
}

function clearUserIdHint(): void {
  try {
    localStorage.removeItem(USER_HINT_KEY);
  } catch {
    /* ignore */
  }
}

// Seeds the authenticated userId from SSR/bootstrap so IndexedDB opens without
// waiting on /api/auth/me. If a different account was hinted in localStorage,
// closes the old DB handle immediately so the right user's DB is opened next.
export function seedStoreUserId(userId: number): void {
  if (!Number.isInteger(userId) || userId <= 0) return;
  if (openedUserId !== null && openedUserId !== userId && dbPromise) {
    const old = dbPromise;
    dbPromise = null;
    openedUserId = null;
    old.then((db) => db.close()).catch(() => {});
  }
  knownUserId = userId;
  userIdPromise = Promise.resolve(userId);
  writeUserIdHint(userId);
}

function currentUserId(): Promise<number> {
  if (knownUserId !== null) return Promise.resolve(knownUserId);
  const hinted = readUserIdHint();
  if (hinted !== null) {
    knownUserId = hinted;
    return Promise.resolve(hinted);
  }
  userIdPromise ??= fetch("/api/auth/me")
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`auth/me ${r.status}`))))
    .then((me: { id?: number }) => {
      if (typeof me.id !== "number") throw new Error("auth/me returned no id");
      knownUserId = me.id;
      writeUserIdHint(me.id);
      return me.id;
    })
    .catch((err) => {
      userIdPromise = null;
      throw err;
    });
  return userIdPromise;
}

function dbNameFor(userId: number): string {
  return `alpaca-user-${userId}`;
}

function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  if (!legacyDropped) {
    legacyDropped = true;
    try { indexedDB.deleteDatabase(LEGACY_DB_NAME); } catch { /* ignore */ }
  }
  dbPromise = currentUserId().then(
    (userId) =>
      new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(dbNameFor(userId), DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          for (const name of Object.values(STORE)) {
            if (!db.objectStoreNames.contains(name)) {
              const os = db.createObjectStore(name, { keyPath: "key" });
              os.createIndex("postedAt", "postedAt");
            }
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          openedUserId = userId;
          // Let another tab's clearLocalPosts() delete the DB instead of
          // being blocked by this open connection.
          db.onversionchange = () => { db.close(); dbPromise = null; openedUserId = null; };
          resolve(db);
        };
        req.onerror = () => reject(req.error);
      }),
  );
  dbPromise.catch(() => { dbPromise = null; openedUserId = null; });
  return dbPromise;
}

// Deletes the signed-in user's cached posts (logout, account disconnect,
// reset). Safe to call when nothing is cached.
export async function clearLocalPosts(): Promise<void> {
  const open = dbPromise;
  dbPromise = null;
  openedUserId = null;
  try {
    const db = await open;
    db?.close();
  } catch { /* ignore */ }
  let userId = knownUserId ?? readUserIdHint();
  if (userId === null) {
    try { userId = await currentUserId(); } catch { /* logged out already */ }
  }
  userIdPromise = null;
  knownUserId = null;
  clearUserIdHint();
  const names = [LEGACY_DB_NAME, ...(userId !== null ? [dbNameFor(userId)] : [])];
  await Promise.all(
    names.map(
      (name) =>
        new Promise<void>((resolve) => {
          try {
            const req = indexedDB.deleteDatabase(name);
            req.onsuccess = req.onerror = req.onblocked = () => resolve();
          } catch {
            resolve();
          }
        }),
    ),
  );
}

// `incoming` wins for content/counts/viewer state; the repost fields come from
// whichever copy has the newer feed position.
function keepNewestPosition(incoming: ClientPost, other: ClientPost): ClientPost {
  if (feedTime(other) <= feedTime(incoming)) return incoming;
  return {
    ...incoming,
    repostOfId: other.repostOfId,
    repostedBy: other.repostedBy ?? null,
    repostedAt: other.repostedAt ?? null,
  };
}

// Trims a feed store to MAX_STORED_PER_FEED newest entries so IndexedDB doesn't
// grow unboundedly over months of use. Runs in the background (best-effort).
async function pruneFeed(db: IDBDatabase, feed: Feed): Promise<void> {
  const storeName = STORE[feed];
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(storeName, "readwrite");
      const os = tx.objectStore(storeName);
      const countReq = os.count();
      countReq.onsuccess = () => {
        const excess = countReq.result - MAX_STORED_PER_FEED;
        if (excess <= 0) return;
        let deleted = 0;
        // Ascending cursor on postedAt visits oldest entries first.
        const cursorReq = os.index("postedAt").openKeyCursor(undefined, "next");
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor || deleted >= excess) return;
          os.delete(cursor.primaryKey);
          deleted++;
          cursor.continue();
        };
      };
      tx.oncomplete = tx.onerror = tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

// Upserts posts by their stable `${platform}:${platformPostId}` key.
export async function putPosts(posts: ClientPost[], feed: Feed = "timeline"): Promise<void> {
  if (posts.length === 0) return;
  const byKey = new Map<string, ClientPost>();
  for (const post of posts) {
    const key = storeKey(post.platform, post.platformPostId);
    const prev = byKey.get(key);
    byKey.set(key, prev ? keepNewestPosition(post, prev) : post);
  }
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE[feed], "readwrite");
    const os = transaction.objectStore(STORE[feed]);
    for (const [key, post] of byKey) {
      const getReq = os.get(key);
      getReq.onsuccess = () => {
        const existing = (getReq.result as PostRecord | undefined)?.post;
        const merged = existing ? keepNewestPosition(post, existing) : post;
        const record: PostRecord = { key, postedAt: feedTime(merged), post: merged };
        os.put(record);
      };
    }
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  // Fire-and-forget pruning so we don't add latency to the render path.
  void pruneFeed(db, feed);
}

// Merges `partial` into a stored post (e.g. viewerLiked / likeCount after a
// reaction) so the optimistic UI survives a reload.
export async function patchPost(
  key: string,
  partial: Partial<ClientPost>,
  feed: Feed = "timeline",
): Promise<void> {
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(STORE[feed], "readwrite");
    const os = transaction.objectStore(STORE[feed]);
    const getReq = os.get(key);
    getReq.onsuccess = () => {
      const rec = getReq.result as PostRecord | undefined;
      if (rec) os.put({ ...rec, post: { ...rec.post, ...partial } });
    };
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}

// Looks up a single cached post across feed stores (used by /posts/[id] to
// paint the focal post immediately while the thread loads from the platform).
export async function getPostByKey(key: string): Promise<ClientPost | null> {
  try {
    const db = await openDB();
    const storeNames = Object.values(STORE);
    return await new Promise<ClientPost | null>((resolve) => {
      const tx = db.transaction(storeNames, "readonly");
      let found: ClientPost | null = null;
      for (const name of storeNames) {
        const req = tx.objectStore(name).get(key);
        req.onsuccess = () => {
          if (!found && req.result) {
            found = (req.result as PostRecord).post;
          }
        };
      }
      tx.oncomplete = () => resolve(found);
      tx.onerror = tx.onabort = () => resolve(null);
    });
  } catch {
    return null;
  }
}

// Returns the most recent `limit` posts in a feed, newest first. Optional
// `before` cursor (ISO timestamp) returns posts strictly older than it.
export async function getRecent(
  limit: number,
  before?: string | null,
  feed: Feed = "timeline",
): Promise<ClientPost[]> {
  const db = await openDB();
  return new Promise<ClientPost[]>((resolve, reject) => {
    const index = db.transaction(STORE[feed], "readonly").objectStore(STORE[feed]).index("postedAt");
    const range = before ? IDBKeyRange.upperBound(before, true) : undefined;
    const out: ClientPost[] = [];
    const cursorReq = index.openCursor(range, "prev"); // descending by postedAt
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor || out.length >= limit) {
        resolve(out);
        return;
      }
      out.push((cursor.value as PostRecord).post);
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });
}
