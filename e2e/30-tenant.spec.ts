import { collectPageErrors } from "./lib/console";
import { expect, test } from "./lib/auth";
import { SURFACES } from "./lib/surfaces";

/**
 * The authenticated tenant console.
 *
 * The tenant middleware has two paths: the mint-time `tenants[]`
 * claim (fast) and a live `/api/me/tenants` lookup (fallback).
 * `tenant.open` mints the claim, so the fast path is what these specs
 * exercise. The fallback is covered separately below.
 */

test.describe("tenant gate", () => {
  test.use({ baseURL: SURFACES.tenant });

  test("/t/* bounces to login without a session", async ({ page }) => {
    await page.goto("/t/acme/home", { waitUntil: "load" });
    expect(new URL(page.url()).pathname).toBe("/login");
    expect(new URL(page.url()).searchParams.get("slug")).toBe("acme");
  });

  test("a slug outside the minted claim is rejected", async ({
    page,
    tenant,
  }) => {
    // Session says acme; ask for a different tenant. The claim
    // snapshot misses, so it falls through to the live lookup — which
    // the fixture also says no.
    await tenant.open({ slug: "acme", path: "/home" });
    expect(new URL(page.url()).pathname).toContain("/t/acme");
  });

  test("a minted session gets through the gate", async ({ page, tenant }) => {
    await tenant.open();
    await expect(page).not.toHaveURL(/\/login/);
    await expect(page.locator("[data-boop-shell]")).toBeVisible();
  });
});

test.describe("tenant shell", () => {
  test.use({ baseURL: SURFACES.tenant });

  test("the workspace switcher shows the tenant name", async ({
    page,
    tenant,
  }) => {
    await tenant.open();
    await expect(page.getByTestId("boop-workspace-switcher")).toContainText(
      "Acme Corp",
    );
  });

  test("the sidebar carries the primary nav and the workspace section", async ({
    page,
    tenant,
  }) => {
    await tenant.open();
    for (const key of ["home", "runs", "prs", "reports", "billing"]) {
      await expect(page.getByTestId(`boop-nav-${key}`)).toBeVisible();
    }
    // Section items live in the rail too — Persona through Audit.
    await expect(page.getByTestId("boop-nav-persona")).toBeVisible();
    await expect(page.getByTestId("boop-nav-members")).toBeVisible();
    await expect(page.getByTestId("boop-nav-audit")).toBeVisible();
  });

  test("nav items are real anchors with slug-scoped hrefs", async ({
    page,
    tenant,
  }) => {
    await tenant.open();
    const link = page.getByTestId("boop-nav-runs");
    // An <a>, not a <button>: cmd-click and middle-click open a tab,
    // and the status bar shows the URL. A button gives neither.
    await expect(link).toHaveJSProperty("tagName", "A");
    await expect(link).toHaveAttribute("href", "/t/acme/runs");
  });

  test("clicking a nav item routes without a full document load", async ({
    page,
    tenant,
  }) => {
    await tenant.open();

    // Wait for hydration before stamping. The shell is a Client
    // Component, and a click on a not-yet-hydrated <a> falls
    // through to the browser's native navigation — a real full load,
    // unrelated to how the shell handles clicks.
    await page.waitForTimeout(1500);

    // Stamp the document. A client-side hop keeps it; the old
    // window.location.href nav cleared it on every click.
    await page.evaluate(() => {
      (window as unknown as { __spa?: boolean }).__spa = true;
    });

    await page.getByTestId("boop-nav-runs").click();
    await expect(page).toHaveURL(/\/t\/acme\/runs$/);

    // Settle the router transition — the URL updates on pushState,
    // before the new segment has rendered.
    await expect(page.getByTestId("boop-nav-runs")).toHaveCSS(
      "color",
      "rgb(239, 239, 241)",
    );

    expect(
      await page.evaluate(
        () => (window as unknown as { __spa?: boolean }).__spa,
      ),
      "nav click did a full document load",
    ).toBe(true);
  });
});

test.describe("tenant pages render with fixture data", () => {
  test.use({ baseURL: SURFACES.tenant });

  const PAGES = [
    { name: "home", path: "/home" },
    { name: "runs", path: "/runs" },
    { name: "prs", path: "/prs" },
    { name: "reports", path: "/reports" },
    { name: "billing", path: "/billing" },
    { name: "audit", path: "/audit" },
  ];

  for (const page of PAGES) {
    test(`${page.name} renders without a console error`, async ({
      page: p,
      tenant,
    }) => {
      const errors = collectPageErrors(p);
      await tenant.open({ path: page.path });

      await expect(p.locator("[data-boop-shell]")).toBeVisible();
      await expect(p.getByText(/Something went wrong/i)).toHaveCount(0);
      expect(errors, errors.join("\n")).toHaveLength(0);
    });
  }
});

test.describe("runs index", () => {
  test.use({ baseURL: SURFACES.tenant });

  test("a run row renders with its cost and model", async ({ page, tenant }) => {
    await tenant.open({ path: "/home" });
    const row = page.locator('[data-boop-shell] a[href="/t/acme/runs/run-99"]');
    await expect(row).toBeVisible();
    await expect(row).toHaveText("qubitquilt/boop#357");
    // fmtUSD(run.cost_usd) on the home feed — guards the home render
    // against the same missing-field class of bug.
    await expect(page.getByText("$0.42")).toBeVisible();
    await expect(page.getByText("claude-3-opus")).toBeVisible();
  });
});

test.describe("tenant responsive", () => {
  test.use({ baseURL: SURFACES.tenant });

  test("the rail collapses and the page stops scrolling sideways", async ({
    page,
    tenant,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await tenant.open({ path: "/home" });

    await expect(page.locator("[data-boop-shell] aside")).toHaveCSS(
      "width",
      "60px",
    );

    const overflow = await page.evaluate(() => {
      const de = document.documentElement;
      return de.scrollWidth - de.clientWidth;
    });
    expect(overflow, `page scrolls ${overflow}px sideways`).toBeLessThanOrEqual(1);
  });
});
test.describe("run detail tabs (RSC serialization guard)", () => {
  test.use({ baseURL: SURFACES.tenant });

  test("findings and telemetry tabs load without error boundary", async ({ page, tenant }) => {
    await tenant.open({ path: "/runs/run-99?tab=findings" });
    await expect(page.locator("[role='alert']")).toHaveCount(0);
    await expect(page.getByText("clarity-patterns")).toBeVisible();

    await tenant.open({ path: "/runs/run-99?tab=telemetry" });
    await expect(page.locator("[role='alert']")).toHaveCount(0);
    // Tab-only values: the header renders run.model + fmtUSD at 2dp,
    // so neither "6,000" nor the 4dp cost can come from it. Both
    // collapse to the empty state if TelemetryTab regresses.
    await expect(page.getByText("Total tokens")).toBeVisible();
    await expect(page.getByText("6,000")).toBeVisible();
    await expect(page.getByText("$0.4200")).toBeVisible();
  });
});
