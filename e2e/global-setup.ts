import type { FullConfig } from "@playwright/test";

import { SURFACES } from "./lib/surfaces";

/**
 * Warm the dev server before any spec runs.
 *
 * The suite runs against `pnpm dev`, so the first request for a route
 * triggers an on-demand compile. That compile can take several
 * seconds and the navigation gets aborted mid-flight
 * (net::ERR_ABORTED, "frame was detached") — which reads as a flaky
 * test rather than a cold cache.
 *
 * Hit every route once up front so the suites assert on rendering,
 * which is what they are actually for.
 */
const ROUTES = [
  SURFACES.site + "/",
  SURFACES.admin + "/login",
  SURFACES.admin + "/",
  SURFACES.tenant + "/login"
];

export default async function globalSetup(_config: FullConfig) {
  for (const url of ROUTES) {
    try {
      await fetch(url);
    } catch {
      // A warm-up miss is not fatal on its own. The suite reports the
      // real failure with a better message than this would.
    }
  }
}