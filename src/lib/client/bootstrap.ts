// Client bootstrap coordinator for the Static App Shell SPA.
// - Injects <link rel="preconnect"> hints immediately at boot using last-known
//   Bluesky PDS + Mastodon instance origins stored in localStorage.
// - Fetches GET /api/bootstrap ONCE on boot (served by Netlify Edge Function +
//   Upstash Redis MGET in ~15-30ms) and seeds all client singletons.

import type { BootstrapPayload, BootstrapUser } from "@/lib/server-bootstrap";
import type { BlueskyCredentials } from "./bluesky";
import { seedClients } from "./clients";
import { seedIdentityMap } from "./identities";
import { seedSettings } from "./settings";
import { seedStoreUserId } from "./store";

const PRECONNECT_KEY = "alpaca:preconnect-origins";

let currentUser: BootstrapUser | null = null;
let bootstrapPromise: Promise<BootstrapPayload | null> | null = null;
let authFailed = false;
const userListeners = new Set<() => void>();

function notifyUser() {
  for (const fn of userListeners) fn();
}

export function subscribeUser(fn: () => void): () => void {
  userListeners.add(fn);
  return () => userListeners.delete(fn);
}

// Adds <link rel="preconnect" href="..." crossorigin> once per origin so the
// browser opens DNS/TCP/TLS to the user's PDS and Mastodon instance in parallel
// with /api/bootstrap.
const preconnected = new Set<string>();
function addPreconnect(url: string | null | undefined): void {
  if (!url || typeof document === "undefined") return;
  try {
    const origin = new URL(url).origin;
    if (preconnected.has(origin)) return;
    preconnected.add(origin);
    const link = document.createElement("link");
    link.rel = "preconnect";
    link.href = origin;
    link.crossOrigin = "anonymous";
    document.head.appendChild(link);
  } catch {
    /* ignore malformed url */
  }
}

export function injectStoredPreconnects(): void {
  try {
    const raw = localStorage.getItem(PRECONNECT_KEY);
    if (!raw) return;
    const origins = JSON.parse(raw) as string[];
    if (Array.isArray(origins)) {
      for (const o of origins) addPreconnect(o);
    }
  } catch {
    /* ignore */
  }
}

function savePreconnects(urls: Array<string | null | undefined>): void {
  const origins: string[] = [];
  for (const u of urls) {
    if (!u) continue;
    try {
      const origin = new URL(u).origin;
      addPreconnect(origin);
      if (!origins.includes(origin)) origins.push(origin);
    } catch { /* ignore */ }
  }
  try {
    localStorage.setItem(PRECONNECT_KEY, JSON.stringify(origins));
  } catch { /* ignore */ }
}

export function hydrateFromBootstrap(payload: BootstrapPayload | null): void {
  if (!payload) return;
  currentUser = payload.user;
  authFailed = false;
  seedStoreUserId(payload.user.id);
  seedClients({
    bluesky: payload.bluesky as BlueskyCredentials | null,
    mastodon: payload.mastodon,
  });
  seedIdentityMap(payload.identityData);
  seedSettings(payload.settings);
  savePreconnects([payload.bluesky?.pdsUrl, payload.mastodon?.instanceUrl]);
  notifyUser();
}

// Single-flight GET /api/bootstrap. Returns null on 401 (not signed in).
export function loadBootstrap(force = false): Promise<BootstrapPayload | null> {
  if (!bootstrapPromise || force) {
    const p = fetch("/api/bootstrap", { credentials: "same-origin" })
      .then(async (res) => {
        if (res.status === 401) {
          authFailed = true;
          currentUser = null;
          notifyUser();
          return null;
        }
        if (!res.ok) throw new Error(`bootstrap ${res.status}`);
        const payload = (await res.json()) as BootstrapPayload;
        hydrateFromBootstrap(payload);
        return payload;
      })
      .catch((err) => {
        console.error("[bootstrap] failed:", err);
        if (bootstrapPromise === p) bootstrapPromise = null;
        return null;
      });
    bootstrapPromise = p;
  }
  return bootstrapPromise;
}

export function isAuthFailed(): boolean {
  return authFailed;
}

export function getCachedUser(): BootstrapUser | null {
  return currentUser;
}

export async function fetchCurrentUser(): Promise<BootstrapUser | null> {
  if (currentUser) return currentUser;
  const payload = await loadBootstrap();
  return payload?.user ?? null;
}

export function resetBootstrapUser(): void {
  currentUser = null;
  bootstrapPromise = null;
  authFailed = false;
  try {
    localStorage.removeItem(PRECONNECT_KEY);
  } catch { /* ignore */ }
  notifyUser();
}
