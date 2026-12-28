/*
 * BoopPr Tenant service worker.
 *
 * Security rule: NEVER cache authenticated HTML, /api/*, /auth/*, or SSE
 * responses. Only immutable static assets (/_next/static/*, /icons/*) and
 * the unauthenticated /offline fallback live in Cache Storage.
 */

const CACHE_PREFIX = "boop-tenant-";
const CACHE_NAME = `${CACHE_PREFIX}static-v1`;
const PRECACHE_URLS = ["/offline", "/icons/icon-192.png", "/icons/icon-512.png"];

const OFFLINE_FALLBACK_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <title>Offline · BoopPr</title>
    <style>
      body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0B0914; color: #F3F0FF; display: grid; min-height: 100dvh; place-items: center; padding: 24px; }
      main { max-width: 420px; text-align: center; }
      h1 { font-size: 20px; margin: 0 0 8px; }
      p { color: #9CA3AF; font-size: 14px; line-height: 1.5; margin: 0 0 16px; }
      a { color: #A78BFA; font-size: 14px; }
    </style>
  </head>
  <body>
    <main>
      <h1>You're offline</h1>
      <p>BoopPr needs a network connection to load your workspace, pull requests, and reviews. Reconnect and try again.</p>
      <a href="/">Try again</a>
    </main>
  </body>
</html>`;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        await Promise.all(
          PRECACHE_URLS.map((url) =>
            cache.add(new Request(url, { cache: "reload" })).catch(() => undefined),
          ),
        );
      })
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
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "BOOP_CLEAR_CACHES") {
    event.waitUntil(
      caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key)))),
    );
  }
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

  const isStaticAsset =
    url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/icons/");
  if (!isStaticAsset) return;

  // Prefer the network on localhost so dev servers and e2e runs never serve stale chunks.
  if (isLocalHost(url.hostname)) {
    event.respondWith(
      fetch(request).catch(() => caches.match(request).then((hit) => hit || Response.error())),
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
