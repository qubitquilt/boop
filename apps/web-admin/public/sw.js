/*
 * BoopPr Admin service worker.
 *
 * Security rule: NEVER cache authenticated HTML, /api/*, /auth/*, or SSE
 * responses. Only static assets (/_next/static/*, /icons/*) and the
 * unauthenticated /offline fallback live in Cache Storage.
 */

const CACHE_PREFIX = "boop-admin-";
const CACHE_NAME = `${CACHE_PREFIX}static-v1`;
const PRECACHE_URLS = ["/offline", "/icons/icon-192.png", "/icons/icon-512.png"];

// Minimal last-resort notice when /offline is not yet cached.
// The full offline screen lives in src/app/offline/page.tsx.
const OFFLINE_FALLBACK_HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Offline</title></head><body><h1>You\'re offline</h1><p><a href="/">Try again</a></p></body></html>';

/**
 * Precache all PRECACHE_URLS into the given cache.
 *
 * Errors are collected and returned so the activate handler can post them
 * to all clients — a precache failure is observable, not silently swallowed.
 *
 * @returns {Promise<string[]>} list of URLs that failed to precache
 */
async function precacheAssets(cache) {
  const failures = [];
  await Promise.all(
    PRECACHE_URLS.map(async (url) => {
      try {
        // cache: reload bypasses the cache on the way in, giving us a fresh
        // copy every time this handler runs — no more stale precached assets.
        await cache.add(new Request(url, { cache: "reload" }));
      } catch (err) {
        failures.push(url);
        console.warn(`[sw] failed to precache ${url}:`, err);
      }
    }),
  );
  return failures;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => precacheAssets(cache))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => caches.open(CACHE_NAME))
      .then((cache) => precacheAssets(cache))
      .then((failures) => self.clients.claim().then(() => failures))
      .then((failures) => {
        if (failures.length === 0) return;
        // claim() ran first, and includeUncontrolled reaches windows from
        // a first install too. Return the broadcast into the waitUntil
        // chain so the lifecycle does not resolve before delivery.
        return self.clients
          .matchAll({ type: "window", includeUncontrolled: true })
          .then((clients) =>
            Promise.all(
              clients.map((client) =>
                client.postMessage({ type: "PRECACHE_FAILED", failures }),
              ),
            ),
          );
      }),
  );
});

function isLocalHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function shouldBypass(request, url) {
  if (request.method !== "GET") return true;
  if (url.origin !== self.location.origin) return true;
  if (request.headers.has("range")) return true;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/")) return true;
  const accept = request.headers.get("accept") || "";
  if (accept.includes("text/event-stream")) return true;
  return false;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (shouldBypass(request, url)) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(async () => {
        const cachedOffline = await caches.match("/offline");
        if (cachedOffline) return cachedOffline;
        return new Response(OFFLINE_FALLBACK_HTML, {
          status: 503,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }),
    );
    return;
  }

  const isImmutableAsset = url.pathname.startsWith("/_next/static/");
  const isIconAsset = url.pathname.startsWith("/icons/");
  if (!isImmutableAsset && !isIconAsset) return;

  // Prefer the network on localhost so dev servers and e2e runs never serve stale chunks.
  if (isLocalHost(url.hostname)) {
    event.respondWith(
      fetch(request).catch(() => caches.match(request).then((hit) => hit || Response.error())),
    );
    return;
  }

  // Icons use stable filenames, so serve cached copy immediately and refresh in the background.
  if (isIconAsset) {
    event.respondWith(
      caches.match(request).then((cached) => {
        const networkUpdate = fetch(request).then((response) => {
          if (response.ok && response.type === "basic") {
            const copy = response.clone();
            event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)));
          }
          return response;
        });
        if (cached) {
          event.waitUntil(networkUpdate.catch(() => undefined));
          return cached;
        }
        return networkUpdate;
      }),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response.ok && response.type === "basic") {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)));
        }
        return response;
      });
    }),
  );
});