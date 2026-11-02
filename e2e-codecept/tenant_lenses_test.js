import { openTenant, typeSequentially } from "./support.js";

/**
 * BOOP-341 custom-lens editor — a port of e2e/40-tenant-lenses.spec.ts.
 *
 * The keystroke-by-keystroke typing is the point: the defect lived in
 * the React binding, so `fillField` (one event) would pass even against
 * the broken editor. `typeSequentially` reproduces the reported failure,
 * because the bug shows up on the intermediate prefixes ("0." parses to 0).
 */

const LENS = "perf-lens";
// CSS locators, not ARIA role: waitForValue/seeInField do not resolve
// role locators, and the inputs carry an explicit aria-label.
const perfLensTemperature = `input[aria-label="temperature for ${LENS}"]`;
const newLensTemperature = 'input[aria-label="temperature for the new lens"]';

async function openLoaded(I) {
  await openTenant(I, { path: "/settings/skills" });
  I.waitForElement("[data-boop-shell]", 30);
  I.waitForValue(perfLensTemperature, "0.25", 20);
}

Feature("Custom lens editor");

Scenario("a fractional temperature survives keystroke-by-keystroke typing", async ({ I }) => {
  await openLoaded(I);
  await typeSequentially(I, perfLensTemperature, "0.7");
  I.seeInField(perfLensTemperature, "0.7");
});

Scenario("a non-numeric temperature is kept, then rejected on save", async ({ I }) => {
  await openLoaded(I);
  await typeSequentially(I, perfLensTemperature, "hot");
  // Pre-fix this box emptied itself on the first non-numeric keystroke.
  I.seeInField(perfLensTemperature, "hot");

  I.seeElement({ role: "button", name: "Save" });
  I.click({ role: "button", name: "Save" });
  I.waitForText("temperature must be a number", 10);
  I.dontSee("Saved");
});

Scenario("the add form's temperature box holds a decimal too", async ({ I }) => {
  await openLoaded(I);
  await typeSequentially(I, newLensTemperature, "0.7");
  I.seeInField(newLensTemperature, "0.7");
});

Scenario("a failed load hides the editor", async ({ I }) => {
  await I.mockRoute("**/api/tenants/acme/config", (route) =>
    route.continue({
      headers: { ...route.request().headers(), "x-boop-fail-config": "1" },
    }),
  );
  await openTenant(I, { path: "/settings/skills" });

  // The screen reports a user-facing message now, not the raw
  // `load failed (500)`. Pin the alert title rather than the prose so a
  // copy tweak to the explanation does not fail the gate.
  I.waitForText("Saved review skills could not be loaded", 15);
  I.see("Editing is disabled");

  // The failed state owns the whole screen now: the form lives under
  // `loadState === "ready"`, so a failed load removes the write controls
  // instead of disabling them. Assert absence — a disabled box could be
  // re-enabled by a future render, an absent one cannot overwrite the
  // stored lenses.
  await I.usePlaywrightTo("the write controls are absent", async ({ page }) => {
    const writeControls = [
      ["the Add button", page.getByRole("button", { name: "Add", exact: true })],
      ["the new-lens name", page.getByRole("textbox", { name: "lens name" })],
      [
        "the new-lens temperature",
        page.locator('input[aria-label="temperature for the new lens"]'),
      ],
    ];
    for (const [label, locator] of writeControls) {
      if ((await locator.count()) !== 0) {
        throw new Error(`${label} is on the page after a failed load`);
      }
    }
  });
});
