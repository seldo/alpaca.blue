// Static App Shell Service Worker for alpaca.blue.
// - Precaches the static shell so PWA launches paint in <20ms (even offline).
// - Serves immutable hashed /assets/* cache-first.
// - NEVER caches /api/* or /identities/lookup (network-only, no token leakage).

const CACHE_NAME = "alpaca-shell-__BUILD_HASH__";
const PRECACHE_URLS = [
  "/",
  "/index.html",
  "/manifest.json",
  "/logomark.svg",
  "/logo-horizontal.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  // Only handle same-origin requests; never intercept Bluesky PDS / Mastodon APIs.
  if (url.origin !== self.location.origin) return;

  // Never cache API calls or legacy server redirects.
  if (url.pathname.startsWith("/api/") || url.pathname === "/identities/lookup") {
    return;
  }

  // Navigation requests → serve cached App Shell immediately, revalidate in background.
  if (request.mode === "navigate") {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match("/index.html");
        const networkPromise = fetch("/index.html", { cache: "no-cache" })
          .then((res) => {
            if (res.ok) cache.put("/index.html", res.clone());
            return res;
          })
          .catch(() => null);
        if (cached) {
          event.waitUntil(networkPromise);
          return cached;
        }
        return (await networkPromise) || new Response("Offline", { status: 503 });
      }),
    );
    return;
  }

  // Hashed Vite assets → cache-first (immutable).
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;
        const res = await fetch(request);
        if (res.ok) cache.put(request, res.clone());
        return res;
      }),
    );
    return;
  }

  // Static public icons / manifest → stale-while-revalidate.
  if (
    url.pathname.endsWith(".svg") ||
    url.pathname.endsWith(".png") ||
    url.pathname === "/manifest.json"
  ) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(request);
        const net = fetch(request)
          .then((res) => {
            if (res.ok) cache.put(request, res.clone());
            return res;
          })
          .catch(() => null);
        if (cached) {
          event.waitUntil(net);
          return cached;
        }
        return (await net) || new Response("", { status: 404 });
      }),
    );
  }
});
