import { headers } from "next/headers";
import { createAdminApi } from "@boop/api-client/admin";

// BOOP-279 D4/D8: the server-component execution mode.
// Server-side fetch cannot ride the same-origin proxy
// (rewrites only apply to browser requests), so pages build
// a client pointed straight at the receiver origin and
// forward the incoming request's Cookie header — the
// boop_admin_session cookie authenticates the /api/admin/*
// gate exactly as the proxied browser path would.

export const receiverOrigin =
  process.env.BOOP_API_PROXY_URL ?? "http://localhost:8080";

export async function adminApi() {
  const cookie = (await headers()).get("cookie") ?? "";
  return createAdminApi({ baseUrl: receiverOrigin, cookie });
}
