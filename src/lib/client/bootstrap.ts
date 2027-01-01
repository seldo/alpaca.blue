"use client";

// Hydrates all client-side singletons synchronously from the SSR bootstrap
// payload (delivered once by the shared authenticated App Router layout).
// Eliminates the 5-6 cold-boot API calls to Netlify/RDS/Redis.

import type { BootstrapPayload, BootstrapUser } from "@/lib/server-bootstrap";
import type { BlueskyCredentials } from "./bluesky";
import { seedClients } from "./clients";
import { seedIdentityMap } from "./identities";
import { seedSettings } from "./settings";
import { seedStoreUserId } from "./store";

let currentUser: BootstrapUser | null = null;
let userPromise: Promise<BootstrapUser | null> | null = null;

export function hydrateFromBootstrap(payload: BootstrapPayload | null): void {
  if (!payload) return;
  currentUser = payload.user;
  userPromise = Promise.resolve(payload.user);
  seedStoreUserId(payload.user.id);
  seedClients({
    bluesky: payload.bluesky as BlueskyCredentials | null,
    mastodon: payload.mastodon,
  });
  seedIdentityMap(payload.identityData);
  seedSettings(payload.settings);
}

export function getCachedUser(): BootstrapUser | null {
  return currentUser;
}

export function fetchCurrentUser(): Promise<BootstrapUser | null> {
  if (currentUser) return Promise.resolve(currentUser);
  if (!userPromise) {
    const p = fetch("/api/auth/me")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: BootstrapUser | null) => {
        currentUser = data;
        if (data?.id) seedStoreUserId(data.id);
        return data;
      })
      .catch(() => {
        if (userPromise === p) userPromise = null;
        return null;
      });
    userPromise = p;
  }
  return userPromise;
}

export function resetBootstrapUser(): void {
  currentUser = null;
  userPromise = null;
}
