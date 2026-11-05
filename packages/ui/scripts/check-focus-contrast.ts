/**
 * Focus indicator contrast for the BOOP-495 harness.
 *
 * Measures the focus indicator a keyboard reader actually sees: the
 * rendered pixels of the indicator band against the surface the control
 * sits on, in both themes.
 *
 * Method
 *
 *  - The control is focused with the keyboard, so `:focus-visible`
 *    matches. A programmatic focus would not.
 *  - The indicator is found by geometry. The band of pixels just
 *    outside the border box is the registry ring; the band just inside
 *    is the table-cell ring, whose outer band the table's scroll
 *    container clips. The band whose MEDIAN pixel differs from the
 *    surrounding surface is the indicator, so a single glyph or
 *    anti-aliased edge cannot pass for one.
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
 * Run from packages/ui:
 *   bun scripts/build-states-harness.ts
 *   bun scripts/check-focus-contrast.ts harness/states-light.html harness/states-dark.html
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { chromium, type Page } from "playwright";

const THRESHOLD = 3;
const SELECTOR =
  'button, a[href], input:not([type="hidden"]), textarea, th[tabindex], [role="tab"], [role="radio"], [role="checkbox"]';

const targets = process.argv.slice(2);
if (targets.length === 0 || targets.some((target) => !existsSync(target))) {
  console.error("usage: bun scripts/check-focus-contrast.ts <harness.html> [...]");
  process.exit(2);
}

type Rgb = [number, number, number];

/**
 * Which side of the control's border box the indicator band sits on.
 * An outer ring is drawn on the surface behind the control, an inner
 * ring on the control's own background.
 */
type IndicatorBand = "outside" | "inside";

/**
 * What the pixel measurement found. The band and the surface it was
 * measured against travel together, so the two cannot drift apart, and
 * a measurement that could not be taken carries the reason it failed.
 */
type FocusMeasurement =
  | { indicator: { band: Rgb; surface: Rgb; where: IndicatorBand }; verified: boolean; reason: null }
  | { indicator: null; verified: false; reason: string };

const lin = (c: number): number => {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

const luminance = ([r, g, b]: Rgb): number =>
  0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);

const contrast = (a: Rgb, b: Rgb): number => {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

/**
 * The control fixture: three rings with ratios that can be checked by
 * hand. It is a page of its own so the same measurement code reads it.
 */
const CONTROL_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>focus contrast controls</title>
<style>
  body { background: #ffffff; margin: 0; padding: 24px; display: flex; gap: 24px; }
  .ring { width: 80px; height: 32px; border-radius: 4px; background: #ffffff; box-shadow: 0 0 0 3px var(--ring); }
  #positive { --ring: #000000; }
  #negative { --ring: #eeeeee; }
  #translucent { --ring: rgba(139, 92, 246, 0.5); }
</style></head>
<body>
  <div id="positive" class="ring"></div>
  <div id="negative" class="ring"></div>
  <div id="translucent" class="ring"></div>
</body></html>`;

async function measure(
  page: Page,
  box: { x: number; y: number; width: number; height: number },
  controlIndex: number,
): Promise<FocusMeasurement> {
  const surfaces = await page.evaluate(
    async ({ controlIndex, selector }): Promise<{ behind: Rgb; own: Rgb }> => {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const toRgb = (css: string): [number, number, number, number] | null => {
        if (!ctx) return null;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = "#000000";
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, 1, 1);
        const data = ctx.getImageData(0, 0, 1, 1).data;
        return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, (data[3] ?? 0) / 255];
      };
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
      const surfaceChain = (start: Element | null): [number, number, number] => {
        const chain: [number, number, number, number][] = [];
        let node: Element | null = start;
        while (node) {
          const parsed = toRgb(getComputedStyle(node).backgroundColor);
          if (parsed && parsed[3] > 0) {
            chain.push(parsed);
            if (parsed[3] === 1) break;
          }
          node = node.parentElement;
        }
        if (chain.length === 0) return [255, 255, 255];
        let result = chain[chain.length - 1] as [number, number, number, number];
        for (let i = chain.length - 2; i >= 0; i -= 1) {
          result = blend(chain[i] as [number, number, number, number], result);
        }
        return [result[0], result[1], result[2]];
      };

      const control = document.querySelectorAll(selector)[controlIndex];
      if (!control) return { behind: [255, 255, 255], own: [255, 255, 255] };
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
  const { behind, own } = surfaces;
  const shot = await page.screenshot();
  const pixels = await page.evaluate(
    async ({ data, box, behind, own }) => {
      const img = new Image();
      img.src = "data:image/png;base64," + data;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      if (!ctx) return { ok: false as const, reason: "the screenshot could not be decoded" };
      ctx.drawImage(img, 0, 0);
      const pixels = ctx.getImageData(0, 0, c.width, c.height).data;
      const at = (x: number, y: number): [number, number, number] | null => {
        const px = Math.round(x);
        const py = Math.round(y);
        // A pixel outside the screenshot was never painted. It is not
        // a black pixel, and it is not a measurement either.
        if (px < 0 || py < 0 || px >= c.width || py >= c.height) return null;
        const i = (py * c.width + px) * 4;
        return [pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0];
      };
      const lum = (rgb: [number, number, number]) =>
        0.2126 * (rgb[0] / 255 <= 0.03928 ? rgb[0] / 255 / 12.92 : ((rgb[0] / 255 + 0.055) / 1.055) ** 2.4) +
        0.7152 * (rgb[1] / 255 <= 0.03928 ? rgb[1] / 255 / 12.92 : ((rgb[1] / 255 + 0.055) / 1.055) ** 2.4) +
        0.0722 * (rgb[2] / 255 <= 0.03928 ? rgb[2] / 255 / 12.92 : ((rgb[2] / 255 + 0.055) / 1.055) ** 2.4);
      const median = (colors: [number, number, number][]) => {
        const sorted = [...colors].sort((a, b) => lum(a) - lum(b));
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
      const outer = band(-3, -1);
      const inner = band(1, 3);
      const outerRef = at(edge - 7, cy);
      const innerRef = at(edge + 6, cy);
      if (!outer || !inner || !outerRef || !innerRef) {
        return { ok: false as const, reason: "the control sits too close to the edge of the screenshot to read its band" };
      }
      const outerMedian = median(outer);
      const innerMedian = median(inner);
      const outerDiffers = !near(outerMedian, outerRef, 8);
      const innerDiffers = !near(innerMedian, innerRef, 8);

      // One decision, so the band and the side it sits on cannot drift
      // apart: the surface travels with the band it was measured on.
      const indicator = outerDiffers
        ? { band: outerMedian, surface: behind, where: "outside" as const }
        : innerDiffers
          ? { band: innerMedian, surface: own, where: "inside" as const }
          : null;
      if (!indicator) return { ok: false as const, reason: "no visible indicator band was found around the control" };
      const surface = indicator.surface;
      // The surface must be painted somewhere near the control, or the
      // measurement is unverified rather than a pass.
      let painted = false;
      for (let x = edge - 40; x <= edge + 40; x += 1) {
        const color = at(x, cy);
        if (!color) continue;
        if (near(color, surface as [number, number, number], 4)) {
          painted = true;
          break;
        }
      }
      return { ok: true as const, band: indicator.band, surface, where: indicator.where, painted };
    },
    { data: shot.toString("base64"), box, behind, own },
  );
  if (!pixels.ok) return { indicator: null, verified: false, reason: pixels.reason };
  return {
    indicator: { band: pixels.band, surface: pixels.surface, where: pixels.where },
    verified: pixels.painted,
    reason: null,
  };
}

const browser = await chromium.launch();
let failures = 0;
let measured = 0;
let unverified = 0;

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
    const expected: Record<string, { pass: boolean; range: [number, number] }> = {
      "#positive": { pass: true, range: [15, 25] },
      "#negative": { pass: false, range: [1, 1.5] },
      "#translucent": { pass: false, range: [1.5, 2.5] },
    };
    let selfCheckOk = true;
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
      const ratio = contrast(result.indicator.band, result.indicator.surface);
      const inRange = ratio >= want.range[0] && ratio <= want.range[1];
      const passes = ratio >= THRESHOLD;
      const ok = inRange && passes === want.pass;
      if (!ok) selfCheckOk = false;
      console.log(
        `SELF CHECK ${ok ? "OK" : "FAIL"} ${selector}: ${ratio.toFixed(2)}:1 (expected ${want.range[0]}-${want.range[1]}, ${want.pass ? "pass" : "fail"})`,
      );
    }
    await page.close();
    if (!selfCheckOk) {
      failures += 1;
      console.log("\nFAIL: the self-check did not reproduce the control ratios. Nothing below is measured.");
    } else {
      console.log("self-check passed: the measurement can tell a visible ring from an invisible one");
    }
  }

  for (const target of targets) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
    await page.goto(pathToFileURL(resolve(target)).href, { waitUntil: "load" });
    if (await page.locator("#root").count()) await page.waitForSelector("#root > *", { timeout: 20000 });
    await page.addStyleTag({ content: "*,*::before,*::after{transition-duration:0s!important;animation-duration:0s!important}" });
    const controls = page.locator(SELECTOR);
    const count = await controls.count();
    if (!count) throw new Error(`${target}: zero controls`);
    for (let i = 0; i < count; i += 1) {
      const control = controls.nth(i);
      if (!(await control.isVisible()) || !(await control.isEnabled())) continue;
      const label = await control.evaluate(
        (el) =>
          `${el.tagName.toLowerCase()}[${el.getAttribute("data-testid") ?? el.getAttribute("data-slot") ?? ""}] ${(el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 18)}`,
      );
      // The screenshot only covers the viewport, so the control has to
      // be in it before its pixels are read. A scroll that fails is a
      // failure, not something to swallow: the band would be read from
      // outside the screenshot.
      try {
        await control.scrollIntoViewIfNeeded();
      } catch {
        failures += 1;
        console.log(`FAIL ${target} ${label}: the control could not be scrolled into the screenshot`);
        continue;
      }
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.());
      await control.focus();
      if (!(await control.evaluate((el) => el.matches(":focus-visible")))) continue;
      const box = await control.boundingBox();
      if (!box || box.width < 4 || box.height < 4) continue;
      const result = await measure(page, box, i);
      if (!result.indicator) {
        failures += 1;
        console.log(`FAIL ${target} ${label}: ${result.reason}`);
        continue;
      }
      if (!result.verified) {
        unverified += 1;
        failures += 1;
        console.log(`FAIL ${target} ${label}: the adjacent surface could not be confirmed in the rendered pixels`);
        continue;
      }
      measured += 1;
      const ratio = contrast(result.indicator.band, result.indicator.surface);
      const ok = ratio >= THRESHOLD;
      if (!ok) failures += 1;
      console.log(
        `${ok ? "PASS" : "FAIL"} ${target} ${label}: indicator rgb(${result.indicator.band}) on surface rgb(${result.indicator.surface}) = ${ratio.toFixed(2)}:1 (need ${THRESHOLD}) [${result.indicator.where}]`,
      );
    }
    console.log(`PAGE ${target}: ${count} controls, ${measured} measured so far`);
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(`\nRESULT: ${measured} focus indicators measured, ${failures} failures, ${unverified} unverified`);
if (failures) process.exit(1);
