/**
 * Rendered text contrast audit for the BOOP-495 harness.
 *
 * Runs axe-core on the actual rendered DOM in the resting state, after
 * each reachable Tab stop (including sortable table headers), and after
 * hovering each visible control. A keyboard stop must have a visible
 * outline or ring that changes from its resting style. Axe reports
 * gradients and other uncertain backgrounds as incomplete; those are
 * failures here, not passes. Disabled controls are exempt. This does not
 * measure SVG or focus-indicator contrast.
 *
 * Run from packages/ui:
 *   bun scripts/build-states-harness.ts
 *   bun scripts/check-state-contrast.ts harness/states-light.html
 *   bun scripts/check-state-contrast.ts scripts/contrast-negative-control.html
 *
 * The negative control must exit nonzero. Its per-case expectations,
 * including the missing focus indicator on #case-9 and off-selector
 * Tab stop on #case-10, are asserted by e2e-codecept/state-contrast.test.mjs.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import axe from "axe-core";
import { chromium, type Page } from "playwright";

const targets = process.argv.slice(2);
if (!targets.length || targets.some((target) => !existsSync(target))) {
  console.error("usage: bun scripts/check-state-contrast.ts <existing-page.html> [...]");
  process.exit(2);
}
const selector = 'button, a[href], input:not([type="hidden"]), textarea, th[tabindex], [role="button"], [role="tab"], [role="radio"], [role="checkbox"]';
const browser = await chromium.launch();
let failures = 0;

async function audit(page: Page, state: string): Promise<void> {
  const result = await page.evaluate(async () => {
    // Injected by Playwright; axe evaluates actual descendant text nodes.
    const runner = (window as unknown as { axe: typeof axe }).axe;
    const report = await runner.run(document, { runOnly: ["color-contrast"] });
    return {
      violations: report.violations.flatMap((rule) =>
        rule.nodes.map((node) => ({ target: node.target.join(" "), detail: node.failureSummary })),
      ),
      incomplete: report.incomplete.flatMap((rule) =>
        rule.nodes.map((node) => ({ target: node.target.join(" "), detail: node.failureSummary })),
      ),
      passes: report.passes.reduce((count, rule) => count + rule.nodes.length, 0),
    };
  });
  for (const [kind, nodes] of [["FAIL", result.violations], ["INCOMPLETE", result.incomplete]] as const) {
    for (const node of nodes) {
      failures++;
      console.log(`${state} ${kind} ${node.target}: ${node.detail?.replaceAll("\n", " ")}`);
    }
  }
  console.log(`${state}: ${result.passes} text nodes passed, ${result.violations.length} failed, ${result.incomplete.length} incomplete`);
}

try {
  for (const target of targets) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
    await page.goto(pathToFileURL(resolve(target)).href, { waitUntil: "load" });
    if (await page.locator("#root").count()) {
      await page.waitForSelector("#root > *", { timeout: 20000 });
    }
    await page.addStyleTag({ content: "*,*::before,*::after { transition-duration: 0s !important; animation-duration: 0s !important; }" });
    await page.addScriptTag({ content: axe.source });
    const controls = page.locator(selector);
    const count = await controls.count();
    if (!count) throw new Error(`${target}: zero controls; no measurement`);
    const restingStyles = await controls.evaluateAll((elements) =>
      elements.map((element) => {
        const style = getComputedStyle(element);
        return {
          outlineStyle: style.outlineStyle,
          outlineWidth: style.outlineWidth,
          outlineColor: style.outlineColor,
          boxShadow: style.boxShadow,
        };
      }),
    );
    console.log(`PAGE ${target}: ${count} controls; disabled controls exempt; focus indicator visibility checked, SVG and focus indicator contrast not measured`);
    await audit(page, "default");

    // Observe actual Tab focus, not programmatic focus. A roving widget's
    // root can forward the same Tab stop to a child; its items beyond that
    // stop are exercised separately by the keyboard regression.
    const seen = new Set<string>();
    const unmatched = new Set<number>();
    for (let i = 0; i < count * 3 + 20; i++) {
      await page.keyboard.press("Tab");
      const stop = await page.evaluate((sel) => {
        const active = document.activeElement;
        // The document boundary between Tab cycles is not a control.
        if (!active || active === document.body || active === document.documentElement) return null;
        return {
          index: [...document.querySelectorAll(sel)].indexOf(active),
          domIndex: [...document.querySelectorAll("*")].indexOf(active),
          label: `${active.tagName.toLowerCase()}${active.id ? `#${active.id}` : ""}`,
        };
      }, selector);
      if (stop === null) continue;
      if (stop.index < 0) {
        if (!unmatched.has(stop.domIndex)) {
          unmatched.add(stop.domIndex);
          console.log(`focus[unmatched] SKIPPED: ${stop.label} (outside audit selector)`);
        }
        continue;
      }
      const key = `${stop.index}`;
      if (seen.has(key)) break;
      seen.add(key);
      const focusState = await page.evaluate(
        ({ sel, index, resting }) => {
          const element = document.querySelectorAll(sel)[index];
          if (!(element instanceof HTMLElement)) return { visible: false, focusVisible: false };
          const style = getComputedStyle(element);
          const before = resting[index];
          const canvas = document.createElement("canvas");
          const context = canvas.getContext("2d");
          const colorVisible = (color: string): boolean => {
            if (!context) return false;
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
            return context.getImageData(0, 0, 1, 1).data[3] > 0;
          };
          const shadowLayers = (shadow: string): string[] => {
            const layers: string[] = [];
            let depth = 0;
            let start = 0;
            for (let i = 0; i < shadow.length; i++) {
              if (shadow[i] === "(") depth++;
              else if (shadow[i] === ")") depth--;
              else if (shadow[i] === "," && depth === 0) {
                layers.push(shadow.slice(start, i).trim());
                start = i + 1;
              }
            }
            layers.push(shadow.slice(start).trim());
            return layers;
          };
          const previousLayers = shadowLayers(before?.boxShadow ?? "none");
          const shadowChanged = shadowLayers(style.boxShadow).some((layer) => {
            if (previousLayers.includes(layer)) return false;
            const color = layer.match(/(?:rgba?|oklab|oklch|color)\([^)]*\)/i)?.[0];
            if (!color || !colorVisible(color)) return false;
            const lengths = layer.replace(color, "").match(/-?[\d.]+px/g) ?? [];
            return lengths.some((length) => Number.parseFloat(length) !== 0);
          });
          const outlineChanged =
            style.outlineStyle !== "none" &&
            Number.parseFloat(style.outlineWidth) > 0 &&
            colorVisible(style.outlineColor) &&
            (style.outlineStyle !== before?.outlineStyle ||
              style.outlineWidth !== before?.outlineWidth ||
              style.outlineColor !== before?.outlineColor);
          return {
            visible: outlineChanged || shadowChanged,
            focusVisible: element.matches(":focus-visible"),
            outline: `${style.outlineStyle} ${style.outlineWidth} ${style.outlineColor}`,
            boxShadow: style.boxShadow,
          };
        },
        { sel: selector, index: Number(key), resting: restingStyles },

      );
      if (!focusState.focusVisible || !focusState.visible) {
        failures++;
        console.log(`focus[${key}] FAIL ${stop.label}: no visible focus style changed from rest (${JSON.stringify(focusState)})`);
      } else {
        console.log(`focus[${key}] indicator visible ${stop.label}: ${focusState.outline}; ${focusState.boxShadow}`);
      }
      await audit(page, `focus[${key}]`);
    }
    if (seen.size === 0) throw new Error(`${target}: no keyboard focus states measured`);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    for (let i = 0; i < count; i++) {
      const control = controls.nth(i);
      if (!(await control.isVisible()) || !(await control.isEnabled())) continue;
      // Reset the pointer so focus and hover states are not combined.
      await page.mouse.move(0, 0);
      try {
        await control.hover({ timeout: 1000 });
      } catch {
        failures++;
        console.log(`hover[${i}] INCOMPLETE: could not hover visible enabled control`);
        continue;
      }
      await audit(page, `hover[${i}]`);
    }
    console.log(`PAGE SUMMARY ${target}: ${seen.size} distinct keyboard stops, ${count} controls, ${unmatched.size} off-selector keyboard stops skipped`);
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(`RESULT: ${failures} failures or incomplete measurements`);
if (failures) process.exit(1);
