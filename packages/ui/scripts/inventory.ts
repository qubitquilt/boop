/**
 * The workspace app inventory — the list of the three web apps.
 *
 * This is the single source of truth for the inventory. Both
 * `token-scan.ts` and `check-theme.ts` import it from here; neither
 * keeps a copy, so adding an app means editing this file only.
 */

export interface App {
  name: string;
  dir: string;
}

// The literal `dir` values are load-bearing: `ScanRoot` in
// `token-scan.ts` derives from them and stays a closed union only while
// they are not widened to `string`.
export const APPS = [
  { name: "web-admin", dir: "apps/web-admin" },
  { name: "web-tenant", dir: "apps/web-tenant" },
  { name: "web-site", dir: "apps/web-site" },
] as const satisfies ReadonlyArray<App>;
