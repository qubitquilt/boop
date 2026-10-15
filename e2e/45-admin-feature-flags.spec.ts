import { collectPageErrors } from "./lib/console";
import { expect, test } from "./lib/auth";
import { SURFACES } from "./lib/surfaces";

/**
 * The admin feature-flags page (BOOP-354).
 *
 * The assignments table must identify every row — tenant, scope,
 * and key. Scope is what makes a repo override distinct from the
 * tenant-wide row for the same key, and the unknown-key marker is
 * the whole point of shipping the runner's `known_keys`. A table
 * whose identity columns were turned into filters (no cells)
 * would render anonymous rows; this spec fails on that.
 */
test.describe("admin feature flags", () => {
  test.use({ baseURL: SURFACES.admin });

  test("the assignments table identifies every row", async ({ page, admin }) => {
    const errors = collectPageErrors(page);
    await admin.open("/settings/feature-flags");

    const table = page.locator("table").first();
    await expect(table).toBeVisible();

    // The identity columns exist as real, rendered columns.
    for (const header of ["Tenant", "Scope", "Flag"]) {
      await expect(
        table.getByRole("columnheader", { name: new RegExp(`^${header}`, "i") }),
      ).toBeVisible();
    }

    // Two tenant-wide rows (code_graph, not_a_runner_flag) plus one
    // repo override (acme/boop) — so Scope carries a distinct,
    // rendered value on every row. A table whose identity columns
    // were filters would show no cells here at all.
    await expect(table.getByRole("cell", { name: "tenant-wide" })).toHaveCount(2);
    await expect(table.getByRole("cell", { name: "acme/boop" })).toBeVisible();
    await expect(table.getByRole("cell", { name: "code_graph" }).first()).toBeVisible();

    // A key the runner does not recognise is marked.
    await expect(table.getByRole("cell", { name: "not_a_runner_flag" })).toBeVisible();
    await expect(table.getByText("unknown").first()).toBeVisible();

    expect(errors, errors.join("\n")).toHaveLength(0);
  });
});
