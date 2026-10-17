import type { Page } from "@playwright/test";
import { collectPageErrors } from "./lib/console";
import { expect, test } from "./lib/auth";
import { SURFACES } from "./lib/surfaces";

// The run detail page is tabbed. `openTab` selects a tab and waits for
// it to become the active one, retrying through the hydration race —
// the SSR tab button is a no-op until React attaches its onClick.
async function openTab(page: Page, key: string) {
  const tab = page.getByTestId(`boop-tab-${key}`);
  await expect(async () => {
    await tab.click();
    await expect(tab).toHaveAttribute("aria-selected", "true", { timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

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
    for (const path of ["/tenants", "/runs", "/metrics", "/audit", "/billing", "/settings"]) {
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
    { key: "runs", label: "Runs", path: "/runs" },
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
      // The cold-compile race `navigate()` retries on, but for a
      // client-side hop: Next can drop the router.push while the dev
      // server compiles the target route, leaving the URL on "/". Re-
      // click until the hop lands; the URL check guards against a
      // re-click after a slow navigation, and the short inner expect
      // gives toPass several real attempts.
      const target = new RegExp(`${item.path}$`);
      await expect(async () => {
        if (!target.test(page.url())) {
          await link.click({ timeout: 5_000 });
        }
        await expect(page).toHaveURL(target, { timeout: 2_000 });
      }).toPass({ timeout: 30_000 });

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

  for (const path of ["/", "/tenants", "/runs", "/metrics", "/audit", "/billing", "/settings"]) {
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

test.describe("admin runs surface (BOOP-133)", () => {
  test.use({ baseURL: SURFACES.admin });

  test("the global list renders rows from two tenants plus a legacy run", async ({
    page,
    admin,
  }) => {
    const errors = collectPageErrors(page);
    await admin.open("/runs");

    await expect(page.getByTestId("runs-filters")).toBeVisible();
    await expect(page.getByText("qubitquilt/boop#357")).toBeVisible();
    await expect(page.getByText("higharc/product#23929")).toBeVisible();
    // The legacy run (no tenant_id) renders as "legacy", not a link.
    await expect(page.getByText("legacy")).toBeVisible();
    expect(errors, errors.join("\n")).toHaveLength(0);
  });

  test("the status filter narrows server-side through the URL", async ({
    page,
    admin,
  }) => {
    await admin.open("/runs?status=failed");
    await expect(page.getByText("higharc/product#23929")).toBeVisible();
    await expect(page.getByText("qubitquilt/boop#357")).toHaveCount(0);
  });

  test("row click opens run detail with the stage waterfall", async ({
    page,
    admin,
  }) => {
    await admin.open("/runs");
    const row = page.getByRole("row", { name: /#357/ });
    // Click a plain cell — the PR and tenant cells are links. Two
    // races stack here: the SSR row has no onClick until React
    // hydrates (the first click is a no-op), and the client
    // navigation can be dropped while the dev server compiles
    // /runs/[id]. Re-click until the URL lands, guarding against a
    // re-click once it has. The inner expect is short so toPass gets
    // several real attempts, not one 10s one.
    const detailURL = /\/runs\/run-staged-1$/;
    await expect(async () => {
      if (!detailURL.test(page.url())) {
        await row.locator("td").nth(3).click({ timeout: 5_000 });
      }
      await expect(page).toHaveURL(detailURL, { timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    // The detail is tabbed; the waterfall lives behind the Stages tab
    // and the per-skill table behind Telemetry. Re-click through the
    // hydration race (the SSR tab is a no-op until React attaches).
    await openTab(page, "stages");
    await expect(page.getByTestId("stage-bar-clone")).toBeVisible();
    await expect(page.getByTestId("stage-bar-deep")).toBeVisible();
    await openTab(page, "telemetry");
    await expect(page.getByText("Per-skill spend")).toBeVisible();
  });

  test("the legacy run detail degrades to empty sections", async ({
    page,
    admin,
  }) => {
    const errors = collectPageErrors(page);
    await admin.open("/runs/run-legacy-1");
    await openTab(page, "stages");
    await expect(
      page.getByText("No stage rows recorded for this run."),
    ).toBeVisible();
    await openTab(page, "artifacts");
    await expect(
      page.getByText("This run recorded no artifacts."),
    ).toBeVisible();
    await expect(page.getByTestId("stale-heartbeat")).toHaveCount(0);
    // The Log tab is not opened, so nothing fetches this run's missing
    // log artifact and the page makes no request that 404s. Assert zero
    // console errors like the sibling tests; the by-design missing-log
    // 404 is exercised (and tolerated) by the log-tab test below, so a
    // real regression cannot hide behind a blanket filter here.
    expect(errors, errors.join("\n")).toHaveLength(0);
  });

  test("the artifacts tab loads the selected file's bytes", async ({
    page,
    admin,
  }) => {
    const errors = collectPageErrors(page);
    await admin.open("/runs/run-staged-1");
    await openTab(page, "artifacts");
    // The first artifact is selected by default, and its bytes come
    // from the same-origin /artifacts/{id}/raw route (a presigned URL
    // is cross-origin and never loads in the browser).
    await expect(page.getByTestId("artifact-viewer")).toContainText("--- a/src/x.ts");
    // Selecting the other file must change the bytes shown. This fails
    // if the tree's click stops driving the fetch — the diff would stay
    // on screen.
    await page.getByRole("button", { name: "review.json" }).click();
    await expect(page.getByTestId("artifact-viewer")).toContainText('"verdict": "approve"');
    // Switching back proves the fetch follows selection both ways.
    await page.getByRole("button", { name: "diff.txt" }).click();
    await expect(page.getByTestId("artifact-viewer")).toContainText("--- a/src/x.ts");
    expect(errors, errors.join("\n")).toHaveLength(0);
  });

  test("an uploaded artifact missing from storage shows the fetch error", async ({
    page,
    admin,
  }) => {
    await admin.open("/runs/run-staged-1");
    await openTab(page, "artifacts");
    // The fixture lists runner.log as uploaded but RAW_ARTIFACTS holds
    // null for it. Wait on the exact request and assert the miss
    // branch's body: the generic 404 tail serves the same status at the
    // same path, so the status alone would not pin the branch.
    const [miss] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.status() === 404 &&
          new URL(res.url()).pathname === "/api/admin/runs/run-staged-1/artifacts/3/raw",
      ),
      page.getByRole("button", { name: "runner.log" }).click(),
    ]);
    // The receiver answers a miss with http.Error (text/plain), so
    // assert the media type and text — they still separate this branch
    // from the JSON-speaking generic 404 tail.
    expect(miss.headers()["content-type"]).toMatch(/^text\/plain/);
    expect((await miss.text()).trim()).toBe("artifact not found");
    await expect(page.getByText("boop api 404")).toBeVisible({ timeout: 15_000 });
  });
});

test.describe("admin log viewer + live tail (BOOP-139)", () => {
  test.use({ baseURL: SURFACES.admin });

  test("a terminal run renders parsed artifact lines with filters", async ({
    page,
    admin,
  }) => {
    const errors = collectPageErrors(page);
    await admin.open("/runs/run-staged-1");
    await openTab(page, "log");
    const logBox = page.getByTestId("log-lines");
    await expect(logBox).toBeVisible();
    await expect(logBox).toContainText("minted installation token");
    await expect(logBox).toContainText("expert deep failed");
    // Non-JSON lines render verbatim in the distinct style.
    await expect(logBox).toContainText("panic: goroutine stack overflow");
    // The stage filter narrows to the matching rows.
    await page.getByTestId("log-stage-filter").selectOption("auth");
    await expect(logBox).toContainText("minted installation token");
    await expect(logBox).not.toContainText("expert deep failed");
    expect(errors, errors.join("\n")).toHaveLength(0);
  });

  test("a running run streams live and flips to the artifact after end", async ({
    page,
    admin,
  }) => {
    const errors = collectPageErrors(page);
    await admin.open("/runs/run-live-1");
    await openTab(page, "log");
    // The stream's `end` event flips to the artifact path
    // without a manual reload; the poll-fallback mode would
    // mean the SSE path failed.
    await expect(
      page.getByTestId("log-lines").getByText("artifact log line after end"),
    ).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("log-fallback")).toHaveCount(0);
    expect(errors, errors.join("\n")).toHaveLength(0);
  });

  test("a stale heartbeat renders the stalled badge linking to /system", async ({
    page,
    admin,
  }) => {
    await admin.open("/runs/run-fallback-1");
    await expect(page.getByTestId("stale-heartbeat")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("stale-heartbeat")).toHaveAttribute("href", "/system");
  });

  test("a broken SSE stream falls back to run-detail polling", async ({
    page,
    admin,
  }) => {
    // The 500 the mock serves on the stream endpoint surfaces
    // as a console error (the browser logs the failed fetch);
    // the assert is the fallback UI, not console silence.
    await admin.open("/runs/run-fallback-1");
    await openTab(page, "log");
    await expect(page.getByTestId("log-fallback")).toBeVisible({ timeout: 15_000 });
  });

  test("a run with no log artifact shows the error and Retry control", async ({
    page,
    admin,
  }) => {
    const errors = collectPageErrors(page);
    // The console collector records message text only (no URL), so it
    // cannot say WHICH request 404'd. Track responses too: the one
    // by-design 404 must be this run's log fetch, not any other route.
    const notFound = new Map<string, string>();
    page.on("response", async (res) => {
      if (res.status() !== 404) return;
      const path = new URL(res.url()).pathname;
      if (!notFound.has(path)) notFound.set(path, await res.text().catch(() => ""));
    });
    await admin.open("/runs/run-legacy-1");
    await openTab(page, "log");
    // This run has no persisted log artifact, so the same-origin
    // /logs/raw route 404s by design (BOOP-137). The viewer surfaces an
    // error + Retry rather than a silent blank.
    await expect(page.getByText("boop api 404")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
    // React's dev double-mount can issue the fetch twice, so compare the
    // set of 404 paths rather than a count. The body pins the mirrored
    // http.Error contract: the JSON-speaking generic tail would not
    // match.
    await expect.poll(() => notFound.size).toBeGreaterThan(0);
    expect([...notFound.keys()]).toEqual(["/api/admin/runs/run-legacy-1/logs/raw"]);
    expect(notFound.get("/api/admin/runs/run-legacy-1/logs/raw")?.trim()).toBe(
      "no logs artifact for run run-legacy-1",
    );
    // Every console error is that 404; a failure from any other endpoint
    // is a different path (caught above) or a different message (caught
    // here).
    expect(errors.filter((e) => !/Failed to load resource.*404/.test(e))).toHaveLength(0);
  });
});

test.describe("admin operator controls (BOOP-142/BOOP-143) + system page (BOOP-141)", () => {
  test.use({ baseURL: SURFACES.admin });

  test("a terminal run shows the rerun control with the confirm + reason flow", async ({
    page,
    admin,
  }) => {
    const errors = collectPageErrors(page);
    await admin.open("/runs/run-staged-1");
    // Hydration race: the SSR HTML has the button before React
    // attaches onClick, so the first click can be a no-op. The
    // expect() below auto-retries the click until the confirm
    // stage renders — that IS the hydration signal.
    await expect(async () => {
      if (await page.getByTestId("rerun-confirm").count() === 0) {
        await page.getByRole("button", { name: "Re-run" }).click();
      }
      await expect(page.getByTestId("rerun-confirm")).toBeVisible();
    }).toPass({ timeout: 15_000 });
    await expect(page.getByTestId("rerun-confirm")).toBeDisabled();
    await page.locator("#run-reason-input").fill("fixture requeue");
    await expect(page.getByTestId("rerun-confirm")).toBeEnabled();
    await page.getByTestId("rerun-confirm").click();
    await expect(page.getByText(/Re-run minted: run-staged-1-r\d+/)).toBeVisible();
    expect(errors, errors.join("\n")).toHaveLength(0);
  });

  test("a running run shows the cancel control and records the cancel", async ({
    page,
    admin,
  }) => {
    const errors = collectPageErrors(page);
    await admin.open("/runs/run-fallback-1");
    // Same hydration race as the rerun flow above.
    await expect(async () => {
      if (await page.getByTestId("cancel-confirm").count() === 0) {
        await page.getByRole("button", { name: "Cancel run" }).click();
      }
      await expect(page.getByTestId("cancel-confirm")).toBeVisible();
    }).toPass({ timeout: 15_000 });
    await expect(page.getByTestId("cancel-confirm")).toBeDisabled();
    await page.locator("#run-reason-input").fill("runaway repo");
    await page.getByTestId("cancel-confirm").click();
    await expect(
      page.getByText("Cancel recorded — the run transitions on the reconciler's next tick."),
    ).toBeVisible();
    // The run-fallback fixture's SSE stream 500s by design (the
    // fallback trigger), which the browser logs as a console
    // error; the assert here is the fallback UI + the cancel
    // write, not console silence.
  });

  test("/system renders all five sections against the fixture", async ({
    page,
    admin,
  }) => {
    const errors = collectPageErrors(page);
    await admin.open("/system");
    // The stuck panel's heading is unique via its subtitle.
    await expect(
      page.getByText("Running with no heartbeat past the reconciler's 1h orphan grace"),
    ).toBeVisible();
    // The stuck rows link through to run detail.
    await expect(page.getByRole("link", { name: "boop-acme-stuck-1-aaaaaaa" })).toBeVisible();
    await expect(page.getByText("Performance")).toBeVisible();
    await expect(page.getByText("Analysis conditions (30d)")).toBeVisible();
    await expect(page.getByText("Fleet (24h)")).toBeVisible();
    // Percentiles render, not "insufficient data" (12 samples).
    // The p50/p95 row reads "6.5s / 11.5s" — assert the numbers
    // individually; Playwright's text matching over the row is
    // whitespace-sensitive.
    await expect(page.getByText("6.5s").first()).toBeVisible();
    await expect(page.getByText("11.4s").first()).toBeVisible();
    expect(errors, errors.join("\n")).toHaveLength(0);
  });

  test("/metrics/series renders the explorer's chart", async ({ page, admin }) => {
    const errors = collectPageErrors(page);
    await admin.open("/metrics/series");
    // The orphaned SeriesExplorer is finally mounted: the picker
    // + the chart canvas render.
    await expect(page.getByText(/buckets ·/)).toBeVisible({ timeout: 15_000 });
    expect(errors, errors.join("\n")).toHaveLength(0);
  });

  test("/metrics/errors renders the overlay + failure classes", async ({
    page,
    admin,
  }) => {
    const errors = collectPageErrors(page);
    await admin.open("/metrics/errors");
    await expect(page.getByText("json_parse_fail")).toBeVisible({ timeout: 15_000 });
    expect(errors, errors.join("\n")).toHaveLength(0);
  });

  test("the home page shows real numbers instead of dashes", async ({
    page,
    admin,
  }) => {
    const errors = collectPageErrors(page);
    await admin.open("/");
    // The runs-today card links to /runs and carries the
    // fixture's KPI value.
    await expect(page.getByText("Runs today")).toBeVisible();
    await expect(page.getByText("lands in")).toHaveCount(0);
    expect(errors, errors.join("\n")).toHaveLength(0);
  });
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