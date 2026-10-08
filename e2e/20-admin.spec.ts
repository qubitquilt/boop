import { collectPageErrors } from "./lib/console";
import { expect, test } from "./lib/auth";
import { SURFACES } from "./lib/surfaces";

/**
 * The authenticated admin console.
 *
 * These pages sit behind the middleware gate (`/tenants`, `/metrics`,
 * `/audit`, `/billing`, `/settings` need a valid `boop_admin_session`
 * with `platform_admin: true`). `admin.open` mints one, and the API
 * mocks stand in for the receiver, so the suite covers the real
 * chrome, navigation, and empty states with no cluster involved.
 */

test.describe("admin gate", () => {
  test.use({ baseURL: SURFACES.admin });

  test("gated routes bounce to login without a session", async ({ page }) => {
    for (const path of ["/tenants", "/metrics", "/audit", "/billing", "/settings"]) {
      await page.goto(path, { waitUntil: "load" });
      // The middleware percent-encodes the return path, so compare
      // the decoded value rather than the raw query string.
      const url = new URL(page.url());
      expect(url.pathname).toBe("/login");
      expect(decodeURIComponent(url.searchParams.get("return") ?? "")).toBe(
        path,
      );
    }
  });

  test("a minted session gets through the gate", async ({ page, admin }) => {
    await admin.open("/tenants");
    await expect(page).not.toHaveURL(/\/login/);
    await expect(page.locator("[data-boop-shell]")).toBeVisible();
  });

  test("the workspace chrome mounts", async ({ page, admin }) => {
    await admin.open("/tenants");
    const shell = page.locator("[data-boop-shell]");
    await expect(shell).toBeVisible();
    await expect(
      page.getByTestId("boop-workspace-switcher"),
    ).toBeVisible();
    await expect(page.getByTestId("boop-user-row")).toBeVisible();
  });
});

test.describe("admin navigation", () => {
  test.use({ baseURL: SURFACES.admin });

  const NAV = [
    { key: "tenants", label: "Tenants", path: "/tenants" },
    { key: "metrics", label: "Metrics", path: "/metrics" },
    { key: "audit", label: "Audit", path: "/audit" },
    { key: "billing", label: "Billing", path: "/billing" },
  ];

  for (const item of NAV) {
    test(`${item.label} nav item routes and marks itself active`, async ({
      page,
      admin,
    }) => {
      await admin.open("/");

      const link = page.getByTestId(`boop-nav-${item.key}`);
      await expect(link).toBeVisible();
      await link.click();
      await expect(page).toHaveURL(new RegExp(`${item.path}$`));

      // The active key is derived from the path, so the sidebar has
      // to stay in sync with the URL without per-page wiring.
      await expect(link).toHaveCSS("color", "rgb(239, 239, 241)");
    });
  }

  test("nav items are real anchors, so cmd-click opens a tab", async ({
    page,
    admin,
  }) => {
    await admin.open("/");
    const link = page.getByTestId("boop-nav-metrics");
    await expect(link).toHaveJSProperty("tagName", "A");
    await expect(link).toHaveAttribute("href", "/metrics");
  });
});

test.describe("admin pages render with fixture data", () => {
  test.use({ baseURL: SURFACES.admin });

  for (const path of ["/", "/tenants", "/metrics", "/audit", "/billing", "/settings"]) {
    test(`${path} renders without a console error`, async ({
      page,
      admin,
    }) => {
      const errors = collectPageErrors(page);
      await admin.open(path);

      await expect(page.locator("body")).not.toBeEmpty();
      // A page that mounts and bails into the error boundary still
      // has a body — check we did not land on the error state.
      await expect(page.getByText(/Something went wrong/i)).toHaveCount(0);
      expect(errors, errors.join("\n")).toHaveLength(0);
    });
  }
});

test.describe("admin responsive", () => {
  test.use({ baseURL: SURFACES.admin });

  test("the sidebar collapses to an icon rail on a phone", async ({
    page,
    admin,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await admin.open("/");

    const rail = page.locator("[data-boop-shell] aside");
    await expect(rail).toHaveCSS("width", "60px");
    // The nav labels carry data-boop-rail-hide; in rail mode they are
    // display:none. A visible label inside a 60px column is the bug.
    await expect(
      page.locator("[data-boop-shell] [data-boop-rail-hide]").first(),
    ).toBeHidden();
  });
});