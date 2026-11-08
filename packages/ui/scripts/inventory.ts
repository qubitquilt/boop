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

export const APPS: ReadonlyArray<App> = [
  { name: "web-admin", dir: "apps/web-admin" },
  { name: "web-tenant", dir: "apps/web-tenant" },
  { name: "web-site", dir: "apps/web-site" },
];
