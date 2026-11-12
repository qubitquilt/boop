import { headers } from "next/headers";
import { createAdminApi } from "@boop/api-client/admin";

// BOOP-36 D4/D8: the server-component execution mode.
// Server-side fetch cannot ride the same-origin proxy
// (rewrites only apply to browser requests), so pages build
// a client pointed straight at the receiver origin and
// forward the incoming request's Cookie header — the
// boop_admin_session cookie authenticates the /api/admin/*
// gate exactly as the proxied browser path would.

// receiverOrigin MUST agree with the default in
// next.config.mjs: the browser rewrites and this server-side
// client are the same contract read in two module systems.
// They disagreed once — next.config.mjs fell back to
// http://boop-receiver:8080 while this fell back to
// http://localhost:8080 — and in the cluster the Deployment
// set neither, so every server-rendered fetch hit the Next.js
// pod's own port and died with `fetch failed`. Login kept
// working because the middleware verifies the JWT locally and
// never fetches, which hid the break on the way in.
// Keep the value in apps/k8s/base/web-admin.yaml (it mirrors
// web-tenant's BOOP_RECEIVER_URL) and override it to
// http://localhost:8080 for local dev — see
// docs/development.md.
export const receiverOrigin =
  process.env.BOOP_API_PROXY_URL ?? "http://boop-receiver:8080"; // NOSONAR: in-cluster plain HTTP behind Traefik

export async function adminApi() {
  const cookie = (await headers()).get("cookie") ?? "";
  return createAdminApi({ baseUrl: receiverOrigin, cookie });
}
