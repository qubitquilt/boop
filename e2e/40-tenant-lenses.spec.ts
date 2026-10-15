import { expect, test, type Fixtures } from "./lib/auth";
import { SURFACES } from "./lib/surfaces";
import type { Page } from "@playwright/test";

/**
 * BOOP-341: the custom-lens settings screen.
 *
 * Review #1 on PR #482 raised the fixture here as blocking: the
 * temperature editor was a controlled input that re-parsed its value
 * on every keystroke, so the value re-rendered from the parsed
 * number. Typing a decimal separator was impossible — "0.7" showed
 * "0" after the separator and the next digit produced "07" — and a
 * non-numeric entry silently became "inherit" while the row still
 * offered to save it.
 *
 * This spec exists because the unit tests could not cover the seam.
 * `lib/lens-draft.ts` is pure and well covered, but the defect lived
 * in the React binding (`value` ← state ← `onChange`), which no
 * function-level test can reach: a regression that put the numeric
 * round-trip back into the component would leave every unit test
 * green. So the assertion is on the rendered input, typed one
 * character at a time.
 *
 * Keystrokes matter. `fill()` sets the value in a single event and
 * would pass even against the broken editor. `pressSequentially` is
 * what actually reproduces the reported failure, because the bug only
 * shows up on the intermediate prefixes ("0." parses to 0).
 */

const LENS = "perf-lens";
/**
 * The perf-lens row's temperature box, addressed by the label the
 * page sets. Named for the row it pins rather than a row-generic
 * `temperature(page)` (its earlier name) — a spec that adds a second
 * lens row must not reach for this and silently address the wrong one.
 */
const perfLensTemperature = (page: Page) =>
  page.getByRole("textbox", { name: `temperature for ${LENS}` });

/**
 * The ADD form's temperature box. It is a different input from the
 * row's, bound through the same raw-text draft shape but rendered by a
 * separate JSX block — so a numeric round-trip reintroduced in one does
 * not fail a test aimed at the other. The add form is also the surface
 * a new tenant meets first.
 */
const newLensTemperature = (page: Page) =>
  page.getByRole("textbox", { name: "temperature for the new lens" });

/**
 * Land on the screen and wait for the SAVED lens to render.
 *
 * Two waits, both load-bearing.
 *
 * 1. The shell appearing proves the route rendered. `/settings/*` is
 *    heavier to first paint than its siblings: the tenant layout does
 *    two server-side reads and the settings layout a third (the live
 *    `/api/me/tenants` role check), all on a route Next compiles on
 *    demand. Asserting the value alone, at the default 10s expect
 *    budget, flaked on CI — the route simply was not up yet. Neighbours
 *    in `30-tenant.spec.ts` wait for the shell for the same reason.
 * 2. The stored value proves the row is bound to the fetched config.
 *    Without it the first keystrokes can land in the add form's empty
 *    box, which is how the first cut of this spec raced.
 */
async function openLoaded(
  page: Page,
  tenant: Fixtures["tenant"],
): Promise<void> {
  await tenant.open({ slug: "acme", path: "/settings/skills" });
  await expect(page.locator("[data-boop-shell]")).toBeVisible({ timeout: 30_000 });
  await expect(perfLensTemperature(page)).toHaveValue("0.25", { timeout: 20_000 });
}

test.describe("custom lens editor", () => {
  test.use({ baseURL: SURFACES.tenant });

  test("a fractional temperature survives keystroke-by-keystroke typing", async ({
    page,
    tenant,
  }) => {
    await openLoaded(page, tenant);

    // Clear, then retype "0.7" one character at a time. Against the
    // pre-fix editor this ends as "7": typing "." re-renders from
    // Number("0.") === 0, so the separator is dropped and the next
    // digit lands on "0".
    await perfLensTemperature(page).fill("");
    await perfLensTemperature(page).pressSequentially("0.7");

    await expect(perfLensTemperature(page)).toHaveValue("0.7");
  });

  test("a non-numeric temperature is kept, then rejected on save", async ({
    page,
    tenant,
  }) => {
    await openLoaded(page, tenant);

    await perfLensTemperature(page).fill("");
    await perfLensTemperature(page).pressSequentially("hot");

    // Pre-fix this box emptied itself on the first non-numeric
    // keystroke, silently becoming "inherit". Keeping the text is the
    // fix, and it makes the value correctable rather than lost.
    await expect(perfLensTemperature(page)).toHaveValue("hot");

    // The row is dirty, so the save path is reachable — the error has
    // somewhere to surface. (If dirtiness were derived from the built
    // lens, the Save button would vanish on precisely the input that
    // needs fixing.)
    const save = page.getByRole("button", { name: "Save" });
    await expect(save).toBeVisible();
    await save.click();

    await expect(page.getByText(/temperature must be a number/i)).toBeVisible();
    await expect(page.getByText(/^Saved /)).toHaveCount(0);
  });

  test("the add form's temperature box holds a decimal too", async ({
    page,
    tenant,
  }) => {
    await openLoaded(page, tenant);

    // The add form renders its own copy of the override pair, so the
    // row's test above cannot see a regression here. Same assertion,
    // same reason: pressSequentially is what exposes a numeric
    // round-trip, because the bug lives in the intermediate prefixes.
    await newLensTemperature(page).pressSequentially("0.7");
    await expect(newLensTemperature(page)).toHaveValue("0.7");
  });

  test("a failed load disables the editor instead of allowing an overwrite", async ({
    page,
    tenant,
  }) => {
    // The load gate is the only thing between a transient fetch error
    // and silent data loss: `customs` defaults to [] and the receiver
    // merge-patch REPLACES an array target, so one Add from unloaded
    // state overwrites every authored lens with a one-element array
    // and reports success. The mock fails the config fetch on this
    // request header only.
    await page.setExtraHTTPHeaders({ "x-boop-fail-config": "1" });
    await tenant.open({ slug: "acme", path: "/settings/skills" });

    // Addressed by text, not by role: Next's route announcer is also
    // `role="alert"`, so a bare role locator matches two nodes and
    // strict mode rejects it. The component's own alert keeps its role
    // (that is the a11y contract); the selector is the thing to scope.
    await expect(page.getByText(/load failed \(500\)/i)).toBeVisible();
    await expect(page.getByText(/editing is disabled/i)).toBeVisible();
    await expect(page.getByRole("button", { name: "Add" })).toBeDisabled();
    await expect(newLensTemperature(page)).toBeDisabled();
  });

  // What this test pins, and what it does not.
  //
  // It pins the disabled layer and the copy: a failed load leaves
  // every write control unusable and says why. That layer is derived
  // from the same `loadState` the write guard reads, so a broken load
  // cannot leave the controls enabled.
  //
  // It does NOT pin the guards inside `saveLenses` and `patchSkillSet`
  // — deleting those leaves this spec green, because a disabled
  // control cannot be clicked and so the handler is unreachable. The
  // refusal decision itself is pinned in `lib/lens-draft.test.ts`
  // (`lensWriteRefusal`), which is where the gate's text and the
  // ready-only rule live. Reaching the handler past the disabled layer
  // would mean force-enabling controls from the test, and React 19
  // does not dispatch to a handler whose rendered props say disabled,
  // so that path is not something the suite can drive deterministically.
  test("a failed load disables the editor and says why", async ({
    page,
    tenant,
  }) => {
    await page.setExtraHTTPHeaders({ "x-boop-fail-config": "1" });
    await tenant.open({ slug: "acme", path: "/settings/skills" });

    // Addressed by text, not by role: Next's route announcer is also
    // `role="alert"`, so a bare role locator matches two nodes and
    // strict mode rejects it. The component's own alert keeps its role
    // (that is the a11y contract); the selector is the thing to scope.
    await expect(page.getByText(/load failed \(500\)/i)).toBeVisible();
    await expect(page.getByText(/editing is disabled/i)).toBeVisible();

    await expect(page.getByRole("button", { name: "Add" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Reload" })).toBeEnabled();
    await expect(newLensTemperature(page)).toBeDisabled();
    await expect(page.getByRole("textbox", { name: "lens name" })).toBeDisabled();
  });
});