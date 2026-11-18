/**
 * Focus indicator contrast for the BOOP-495 harness.
 *
 * Measures the focus indicator a keyboard reader actually sees: the
 * rendered pixels of the indicator band against the surface the control
 * sits on, in both themes.
 *
 * Method
 *
 *  - The control is focused programmatically, and the self-check
 *    proves that :focus-visible matches that way. A keyboard event is
 *    not involved.
 *  - The indicator is found by geometry. The band of pixels just
 *    outside the border box is the registry ring; the band just inside
 *    is the table-cell ring, whose outer band the table's scroll
 *    container clips. The band whose MEDIAN pixel differs from the
 *    surrounding surface is the indicator, so a single glyph or
 *    anti-aliased edge cannot pass for one. The band is as wide as the
 *    ring the control paints, so a change in the CSS cannot make the
 *    checker read the wrong pixels.
 *  - The surface is the nearest ancestor with an opaque background,
 *    resolved through the browser's own alpha compositing, and
 *    cross-checked against a rendered pixel: if no painted pixel
 *    matches that surface, the measurement is reported as unverified
 *    rather than as a pass.
 *  - The threshold is 3:1 (WCAG 1.4.11 for a non-text indicator).
 *
 * The script proves its own measurement first. The control fixture has
 * a black ring on white (about 21:1), a near-white ring on white
 * (about 1.2:1) and the ring token at half alpha over white (about
 * 1.9:1, which is what the old focus ring painted). The
 * first must pass and the other two must fail; if the self-check does
 * not reproduce those, the script exits nonzero and measures nothing.
 *
 * The RESULT line is the same in all three checkers: a failure is
 * something the run measured and found wrong, an unverified case is
 * one it could not measure at all. Either one fails the run, and the
 * exit code says which: 1 for a failure, 3 for an unverified case
 * alone, 2 for a usage error.
 *
 * Run from packages/ui:
 *   bun scripts/build-states-harness.ts
 *   bun scripts/check-focus-contrast.ts harness/states-light.html harness/states-dark.html
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { chromium, type Locator, type Page } from "playwright";

import { AA_INDICATOR, installMath, math, type Rgb } from "./contrast-math.ts";
import { pixelLengths } from "./pixel-lengths.ts";

const THRESHOLD = AA_INDICATOR;
const SELECTOR =
  'button, a[href], input:not([type="hidden"]), textarea, th[tabindex], [role="tab"], [role="radio"], [role="checkbox"]';

/**
 * The width of the focus ring the components paint: ring-3, the 3px
 * the styleguide documents. It is the fallback when the control's own
 * shadow cannot be read; the band is sized from the ring the control
 * actually paints, so a change in the CSS cannot make the checker read
 * the wrong pixels.
 */
const RING_WIDTH = 3;

/** Where the reference pixel sits beyond the ring, on each side. */
const OUTER_REFERENCE_GAP = 4;
const INNER_REFERENCE_GAP = 3;

const targets = process.argv.slice(2);
if (targets.length === 0 || targets.some((target) => !existsSync(target))) {
  console.error("usage: bun scripts/check-focus-contrast.ts <harness.html> [...]");
  process.exit(2);
}

/**
 * Which side of the control's border box the indicator sits on. An
 * outer ring is drawn on the surface behind the control, an inner ring
 * on the control's own background.
 */
type IndicatorSide = "outside" | "inside";

/**
 * A surface the indicator can be measured against, and whether it had
 * to be assumed white because no ancestor painted one.
 */
type Surface = { color: Rgb; defaulted: boolean };

/**
 * What the pixel measurement found. The indicator and the surface it
 * was measured against travel together, so the two cannot drift apart,
 * and a measurement that could not be taken carries the reason it
 * failed.
 */
type FocusMeasurement =
  | {
      indicator: { color: Rgb; surface: Rgb; side: IndicatorSide };
      /** Whether the surface colour was found in the rendered pixels. */
      surfaceFound: boolean;
      /** Whether the surface had to be assumed white. */
      surfaceDefaulted: boolean;
      reason: null;
    }
  | { indicator: null; surfaceFound: false; surfaceDefaulted: boolean; reason: string };

/**
 * The control fixture: three rings with ratios that can be checked by
 * hand, and one focusable control that proves the focus method. It is
 * a page of its own so the same measurement code reads it.
 */
const CONTROL_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>focus contrast controls</title>
<style>
  body { background: #ffffff; margin: 0; padding: 24px; display: flex; gap: 24px; }
  .ring { width: 80px; height: 32px; border-radius: 4px; background: #ffffff; box-shadow: 0 0 0 ${RING_WIDTH}px var(--ring); }
  #positive { --ring: #000000; }
  #negative { --ring: #eeeeee; }
  #translucent { --ring: rgba(139, 92, 246, 0.5); }
  #probe { font: 14px system-ui, sans-serif; padding: 8px 12px; }
</style></head>
<body>
  <div id="positive" class="ring"></div>
  <div id="negative" class="ring"></div>
  <div id="translucent" class="ring"></div>
  <button id="probe">Probe</button>
</body></html>`;

/**
 * The surface half of the measurement: the background behind the
 * control and the control's own background, read from the DOM.
 *
 * The chain is walked outwards from the control and blended through
 * the browser's own alpha compositing. A chain that paints nothing
 * opaque falls back to white, and says so.
 */
async function resolveSurfaces(
  page: Page,
  controlIndex: number,
): Promise<{ behind: Surface; own: Surface }> {
  return page.evaluate(
    async ({ controlIndex, selector }): Promise<{ behind: Surface; own: Surface }> => {
      const math = window.__boopContrastMath;
      if (!math) throw new Error("the contrast helper was not installed in the page");
      const blend = (
        top: [number, number, number, number],
        bottom: [number, number, number, number],
      ): [number, number, number, number] => [
        Math.round(top[0] * top[3] + bottom[0] * (1 - top[3])),
        Math.round(top[1] * top[3] + bottom[1] * (1 - top[3])),
        Math.round(top[2] * top[3] + bottom[2] * (1 - top[3])),
        1,
      ];

      // The nearest ancestor with an opaque background, blended through
      // the browser's own alpha compositing.
      const surfaceChain = (start: Element | null): Surface => {
        const chain: [number, number, number, number][] = [];
        let node: Element | null = start;
        while (node) {
          const parsed = math.toRgb(getComputedStyle(node).backgroundColor);
          if (parsed && parsed[3] > 0) {
            chain.push(parsed);
            if (parsed[3] === 1) break;
          }
          node = node.parentElement;
        }
        // Nothing painted an opaque background: the page canvas shows
        // through, and it is white.
        if (chain.length === 0) return { color: [255, 255, 255], defaulted: true };
        let result = chain[chain.length - 1] as [number, number, number, number];
        for (let i = chain.length - 2; i >= 0; i -= 1) {
          result = blend(chain[i] as [number, number, number, number], result);
        }
        return { color: [result[0], result[1], result[2]], defaulted: false };
      };

      const control = document.querySelectorAll(selector)[controlIndex];
      if (!control) {
        const assumed: Surface = { color: [255, 255, 255], defaulted: true };
        return { behind: assumed, own: assumed };
      }
      return {
        // What an outer ring is drawn against: the surface behind the
        // control.
        behind: surfaceChain(control.parentElement),
        // What an inner ring is drawn against: the control's own
        // background.
        own: surfaceChain(control),
      };
    },
    { controlIndex, selector: SELECTOR },
  );
}

/**
 * The width of the ring the control paints, read from its computed
 * shadow: the widest spread among its layers. Null when the control
 * paints no shadow at all.
 *
 * The shadow string is read in the page and parsed here. A closure
 * that reaches for `pixelLengths` inside `page.evaluate` cannot see
 * it: the function body runs in the browser, where the Node-side
 * import does not exist, and the evaluation fails with a
 * ReferenceError instead of a measurement.
 */
async function paintedRingWidth(control: Locator): Promise<number | null> {
  const shadow = await control.evaluate((el) => getComputedStyle(el).boxShadow);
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
  let width = 0;
  for (const layer of layers) {
    const lengths = pixelLengths(
      layer.replace(/(?:rgba?|oklab|oklch|color)\([^)]*\)/gi, ""),
    );
    if (lengths.length < 4) continue;
    const spread = Number.parseFloat(lengths[3] ?? "0");
    if (spread > width) width = spread;
  }
  return width > 0 ? width : null;
}

/**
 * The pixel half of the measurement: which band the indicator paints,
 * and whether the surface it is measured against is painted near the
 * control.
 */
async function readIndicator(
  page: Page,
  shot: Buffer,
  box: { x: number; y: number; width: number; height: number },
  surfaces: { behind: Surface; own: Surface },
  ringWidth: number,
): Promise<
  | { ok: true; color: Rgb; surface: Rgb; side: IndicatorSide; surfaceFound: boolean }
  | { ok: false; reason: string }
> {
  return page.evaluate(
    async ({ data, box, behind, own, ringWidth, outerGap, innerGap }) => {
      const math = window.__boopContrastMath;
      if (!math) return { ok: false as const, reason: "the contrast helper was not installed in the page" };
      const pixels = await math.loadPixels(data);
      if (!pixels) return { ok: false as const, reason: "the screenshot could not be decoded" };
      const at = (x: number, y: number): [number, number, number] | null => {
        const px = Math.round(x);
        const py = Math.round(y);
        // A pixel outside the screenshot was never painted. It is not
        // a black pixel, and it is not a measurement either.
        if (px < 0 || py < 0 || px >= pixels.width || py >= pixels.height) return null;
        const i = (py * pixels.width + px) * 4;
        return [pixels.data[i] ?? 0, pixels.data[i + 1] ?? 0, pixels.data[i + 2] ?? 0];
      };
      const median = (colors: [number, number, number][]) => {
        const sorted = [...colors].sort((a, b) => math.luminance(a) - math.luminance(b));
        return sorted[Math.floor(sorted.length / 2)] as [number, number, number];
      };
      const near = (a: [number, number, number], b: [number, number, number], tolerance: number) =>
        a.every((v, i) => Math.abs(v - b[i]) <= tolerance);

      const cy = Math.round(box.y + box.height / 2);
      const edge = Math.round(box.x);
      const band = (from: number, to: number): [number, number, number][] | null => {
        const colors: [number, number, number][] = [];
        for (let d = from; d <= to; d += 1) {
          const color = at(edge + d, cy);
          if (!color) return null;
          colors.push(color);
        }
        return colors;
      };
      const outer = band(-ringWidth, -1);
      const inner = band(1, ringWidth);
      const outerRef = at(edge - ringWidth - outerGap, cy);
      const innerRef = at(edge + ringWidth + innerGap, cy);
      if (!outer || !inner || !outerRef || !innerRef) {
        return { ok: false as const, reason: "the control sits too close to the edge of the screenshot to read its band" };
      }
      const outerMedian = median(outer);
      const innerMedian = median(inner);
      const outerDiffers = !near(outerMedian, outerRef, 8);
      const innerDiffers = !near(innerMedian, innerRef, 8);

      // One decision, so the indicator and the side it sits on cannot
      // drift apart: the surface travels with the band it was measured
      // on.
      const indicator = outerDiffers
        ? { color: outerMedian, surface: behind, side: "outside" as const }
        : innerDiffers
          ? { color: innerMedian, surface: own, side: "inside" as const }
          : null;
      if (!indicator) return { ok: false as const, reason: "no visible indicator band was found around the control" };
      const surface = indicator.surface;
      // The surface must be painted somewhere near the control, or the
      // measurement is unverified rather than a pass.
      let surfaceFound = false;
      for (let x = edge - 40; x <= edge + 40; x += 1) {
        const color = at(x, cy);
        if (!color) continue;
        if (near(color, surface as [number, number, number], 4)) {
          surfaceFound = true;
          break;
        }
      }
      return { ok: true as const, color: indicator.color, surface, side: indicator.side, surfaceFound };
    },
    {
      data: shot.toString("base64"),
      box,
      behind: surfaces.behind.color,
      own: surfaces.own.color,
      ringWidth,
      outerGap: OUTER_REFERENCE_GAP,
      innerGap: INNER_REFERENCE_GAP,
    },
  );
}

/**
 * The whole measurement: the surfaces from the DOM, the indicator from
 * the rendered pixels, and the ratio between them.
 */
async function measure(
  page: Page,
  box: { x: number; y: number; width: number; height: number },
  controlIndex: number,
  ringWidth: number = RING_WIDTH,
): Promise<FocusMeasurement> {
  const surfaces = await resolveSurfaces(page, controlIndex);
  const shot = await page.screenshot();
  const reading = await readIndicator(page, shot, box, surfaces, ringWidth);
  if (!reading.ok) {
    return {
      indicator: null,
      surfaceFound: false,
      surfaceDefaulted: surfaces.behind.defaulted || surfaces.own.defaulted,
      reason: reading.reason,
    };
  }
  return {
    indicator: { color: reading.color, surface: reading.surface, side: reading.side },
    surfaceFound: reading.surfaceFound,
    surfaceDefaulted: reading.side === "inside" ? surfaces.own.defaulted : surfaces.behind.defaulted,
    reason: null,
  };
}

const browser = await chromium.launch();
let failures = 0;
let unverified = 0;
let selfCheckOk = true;

try {
  /**
   * The self-check. The measurement code reads these three rings with the
   * same code path it uses for the harness. If it cannot tell a black
   * ring from a near-white one, nothing it reports about the harness
   * means anything.
   */
  {
    const page = await browser.newPage({ viewport: { width: 400, height: 200 } });
    await page.setContent(CONTROL_PAGE);
    await installMath(page);
    const expected: Record<string, { pass: boolean; range: [number, number] }> = {
      "#positive": { pass: true, range: [15, 25] },
      "#negative": { pass: false, range: [1, 1.5] },
      "#translucent": { pass: false, range: [1.5, 2.5] },
    };
    for (const [selector, want] of Object.entries(expected)) {
      const locator = page.locator(selector);
      const box = await locator.boundingBox();
      if (!box) {
        console.log(`SELF CHECK FAIL ${selector}: no box`);
        selfCheckOk = false;
        continue;
      }
      const result = await measure(page, box, 0);
      if (!result.indicator) {
        console.log(`SELF CHECK FAIL ${selector}: ${result.reason}`);
        selfCheckOk = false;
        continue;
      }
      const ratio = math.contrast(result.indicator.color, result.indicator.surface);
      const inRange = ratio >= want.range[0] && ratio <= want.range[1];
      const passes = ratio >= THRESHOLD;
      const ok = inRange && passes === want.pass;
      if (!ok) selfCheckOk = false;
      console.log(
        `SELF CHECK ${ok ? "OK" : "FAIL"} ${selector}: ${ratio.toFixed(2)}:1 (expected ${want.range[0]}-${want.range[1]}, ${want.pass ? "pass" : "fail"})`,
      );
    }
    // The focus method: the harness focuses a control programmatically,
    // and the fixture proves that :focus-visible matches that way. A
    // keyboard event is not involved.
    const probe = page.locator("#probe");
    await probe.focus();
    const focusVisible = await probe.evaluate((el) => el.matches(":focus-visible"));
    if (!focusVisible) {
      console.log("SELF CHECK FAIL #probe: :focus-visible does not match a programmatic focus");
      selfCheckOk = false;
    } else {
      console.log("SELF CHECK OK #probe: :focus-visible matches a programmatic focus");
    }
    await page.close();
    if (!selfCheckOk) {
      failures += 1;
      console.log("\nFAIL: the self-check did not reproduce the control ratios. Nothing below is measured.");
    } else {
      console.log("self-check passed: the measurement can tell a visible ring from an invisible one");
    }
  }

  // A self-check that failed declared the measurement unreliable, so
  // no target is measured with it.
  if (!selfCheckOk) {
    console.log("no target was measured");
  } else {
    for (const target of targets) {
      const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
      await page.goto(pathToFileURL(resolve(target)).href, { waitUntil: "load" });
      if (await page.locator("#root").count()) await page.waitForSelector("#root > *", { timeout: 20000 });
      await page.addStyleTag({ content: "*,*::before,*::after{transition-duration:0s!important;animation-duration:0s!important}" });
      await installMath(page);
      const controls = page.locator(SELECTOR);
      const count = await controls.count();
      if (!count) throw new Error(`${target}: zero controls`);
      let measuredHere = 0;
      let skipped = 0;
      for (let i = 0; i < count; i += 1) {
        const control = controls.nth(i);
        // A control that is hidden or disabled has no focus indicator
        // to measure. The count is reported, so a target where every
        // control takes a skip path cannot pass as a clean run.
        if (!(await control.isVisible()) || !(await control.isEnabled())) {
          skipped += 1;
          continue;
        }
        const label = await control.evaluate(
          (el) =>
            `${el.tagName.toLowerCase()}[${el.getAttribute("data-testid") ?? el.getAttribute("data-slot") ?? ""}] ${(el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 18)}`,
        );
        // The screenshot only covers the viewport, so the control has to
        // be in it before its pixels are read. A scroll that fails is
        // not something to swallow: the band would be read from outside
        // the screenshot.
        try {
          await control.scrollIntoViewIfNeeded();
        } catch {
          unverified += 1;
          console.log(`UNVERIFIED ${target} ${label}: the control could not be scrolled into the screenshot`);
          continue;
        }
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
        await control.focus();
        // A control that does not match :focus-visible paints no focus
        // indicator, so there is nothing to measure.
        if (!(await control.evaluate((el) => el.matches(":focus-visible")))) {
          skipped += 1;
          continue;
        }
        const box = await control.boundingBox();
        if (!box || box.width < 4 || box.height < 4) {
          skipped += 1;
          continue;
        }
        // The band is sized from the ring the control actually paints,
        // so a change in the CSS cannot make the checker read the
        // wrong pixels.
        const painted = await paintedRingWidth(control);
        const ringWidth = painted ?? RING_WIDTH;
        if (painted && painted !== RING_WIDTH) {
          console.log(`NOTE ${target} ${label}: the indicator paints ${painted}px wide, the documented ring is ${RING_WIDTH}px`);
        }
        const result = await measure(page, box, i, ringWidth);
        if (!result.indicator) {
          failures += 1;
          console.log(`FAIL ${target} ${label}: ${result.reason}`);
          continue;
        }
        if (!result.surfaceFound) {
          unverified += 1;
          console.log(`UNVERIFIED ${target} ${label}: the adjacent surface could not be confirmed in the rendered pixels`);
          continue;
        }
        if (result.surfaceDefaulted) {
          console.log(
            `NOTE ${target} ${label}: no ancestor paints an opaque background, so the surface was taken as white`,
          );
        }
        measuredHere += 1;
        const ratio = math.contrast(result.indicator.color, result.indicator.surface);
        const ok = ratio >= THRESHOLD;
        if (!ok) failures += 1;
        console.log(
          `${ok ? "PASS" : "FAIL"} ${target} ${label}: indicator rgb(${result.indicator.color}) on surface rgb(${result.indicator.surface}) = ${ratio.toFixed(2)}:1 (need ${THRESHOLD}) [${result.indicator.side}]`,
        );
      }
      // An empty result is never a success: a target where no control
      // was measured is a target that was not audited.
      if (!measuredHere) {
        unverified += 1;
        console.log(`UNVERIFIED ${target}: no control was measured (${skipped} skipped)`);
      }
      console.log(`PAGE ${target}: ${count} controls, ${measuredHere} measured, ${skipped} skipped`);
      await page.close();
    }
  }
} finally {
  await browser.close();
}
console.log(`\nRESULT: ${failures} failures, ${unverified} unverified`);
// 1 is a contrast failure, 3 is a case that could not be measured. A
// CI consumer can tell a regression from a blind spot without reading
// the log.
if (failures) process.exit(1);
if (unverified) process.exit(3);
