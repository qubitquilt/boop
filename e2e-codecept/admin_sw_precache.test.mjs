import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sw = readFileSync(new URL("../apps/web-admin/public/sw.js", import.meta.url), "utf8");
const registrar = readFileSync(new URL("../packages/ui/src/pwa/index.tsx", import.meta.url), "utf8");
const banner = readFileSync(
  new URL("../apps/web-admin/src/app/sw-precache-warning.tsx", import.meta.url),
  "utf8",
);

test("admin service worker refreshes precached assets and broadcasts after claiming", () => {
  assert.match(sw, /cache: "reload"/, "precache must bypass the HTTP cache");
  assert.doesNotMatch(sw, /onlyMissing/, "onlyMissing leaves stale precached assets forever");

  const activate = sw.slice(sw.indexOf('self.addEventListener("activate"'));
  const claimAt = activate.indexOf("self.clients.claim()");
  const matchAt = activate.indexOf('.matchAll({ type: "window", includeUncontrolled: true })');
  assert.ok(claimAt > 0 && matchAt > claimAt, "claim() must run before matchAll()");
  assert.match(
    activate,
    /return self\.clients\s*\.matchAll\(\{ type: "window", includeUncontrolled: true \}\)/,
    "broadcast must reach uncontrolled windows and be returned into waitUntil",
  );
  assert.match(activate, /type: "PRECACHE_FAILED", failures/);
});

test("PRECACHE_FAILED has a page-side consumer that warns the operator", () => {
  assert.match(registrar, /addEventListener\("message", onMessage\)/);
  assert.match(registrar, /data\.type !== "PRECACHE_FAILED"/);
  assert.match(registrar, /CustomEvent\("boop:sw-precache-failed"/);
  assert.match(banner, /addEventListener\("boop:sw-precache-failed"/);
  assert.match(banner, /role="alert"/);
});
