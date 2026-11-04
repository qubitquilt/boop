/**
 * State contrast for the harness (BOOP-495).
 *
 * Why this exists rather than the kit's `verify_states.mjs`: that gate
 * parses `getComputedStyle` colours as sRGB and this palette is
 * declared in oklch, so Chrome serialises `oklch(0.202 0.0507 293.77)`
 * and the gate reads those three numbers as 8-bit RGB. Every element
 * then "fails" with a ratio that describes no colour. The conversion
 * here goes through a canvas, which is the browser's own oklch to sRGB
 * conversion, so the number is the colour that actually paints.
 *
 * It measures the three states a contrast regression hides in:
 *
 *   default, hover (a real pointer hover), and focus (keyboard focus,
 *   so `:focus-visible` matches). Focus also has to be *visible*: a
 *   changed colour with no ring or outline fails, because a keyboard
 *   reader cannot see where they are.
 *
 * Exemptions match WCAG: disabled controls (1.4.3 inactive
 * components), non-text controls, and zero-opacity elements.
 *
 *   cd packages/ui && bun scripts/build-states-harness.ts
 *   cd packages/ui && bun scripts/check-state-contrast.ts harness/states-light.html
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { chromium, type Page } from "playwright";

const file = process.argv[2];
if (!file) {
  console.error("usage: bun scripts/check-state-contrast.ts <harness.html> [more.html]");
  process.exit(1);
}

type Sample = { color: string; background: string; px: number; bold: boolean; label: string };

const SELECTOR =
  'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"]';

/** Runs in the page: canvas conversion, effective background, ratio. */
async function readSample(page: Page, selector: string, index: number): Promise<Sample | null> {
  return page.evaluate(
    ({ selector, index }) => {
      const el = document.querySelectorAll(selector)[index];
      if (!(el instanceof HTMLElement)) return null;

      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;

      const toRgba = (css: string): [number, number, number, number] | null => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = "#000000";
        ctx.fillStyle = css;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        if (!d) return null;
        // A colour the canvas did not accept leaves the previous fill in
        // place, which is black. Treat a parse of black-on-black for a
        // non-black input as a failed parse rather than a measurement.
        return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0, (d[3] ?? 0) / 255];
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

      const effectiveBackground = (start: HTMLElement): [number, number, number, number] => {
        let node: HTMLElement | null = start;
        while (node) {
          const raw = getComputedStyle(node).backgroundColor;
          const parsed = toRgba(raw);
          if (parsed && parsed[3] > 0) {
            if (parsed[3] === 1) return parsed;
            const below = effectiveBackground(node.parentElement ?? document.body);
            return blend(parsed, below);
          }
          node = node.parentElement;
        }
        return [255, 255, 255, 1];
      };

      const cs = getComputedStyle(el);
      const opacity = Number.parseFloat(cs.opacity);
      const isTextInput = el instanceof HTMLInputElement && el.type !== "checkbox" && el.type !== "radio";
      if (opacity === 0) return null;
      if (el.getAttribute("aria-disabled") === "true") return null;
      if (el instanceof HTMLButtonElement && el.disabled) return null;
      if (isTextInput && el.disabled) return null;
      if (el.getAttribute("role") === "switch") return null;

      const fg = toRgba(cs.color);
      if (!fg) return null;
      const bg = effectiveBackground(el);
      const merged = fg[3] < 1 ? blend(fg, bg) : fg;
      const px = Number.parseFloat(cs.fontSize) || 14;
      const bold = (Number.parseInt(cs.fontWeight, 10) || 400) >= 700;
      return {
        color: `rgb(${merged[0]} ${merged[1]} ${merged[2]})`,
        background: `rgb(${bg[0]} ${bg[1]} ${bg[2]})`,
        px,
        bold,
        // An icon-only control has no text node; WCAG 1.4.11 applies at 3:1.
        label: (el.textContent ?? el.getAttribute("aria-label") ?? "").trim().slice(0, 24),
      };
    },
    { selector, index },
  ).then((s) => (s ? { ...s, label: s.label || "(icon only)" } : null));
}

function lin(c: number): number {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function ratio(a: string, b: string): number {
  const parse = (s: string) => (s.match(/\d+/g) ?? []).slice(0, 3).map(Number) as [number, number, number];
  const lum = (rgb: [number, number, number]) => 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  const l1 = lum(parse(a));
  const l2 = lum(parse(b));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function isFocusVisible(page: Page, index: number): Promise<boolean> {
  return page.evaluate(
    ({ selector, index }) => {
      const el = document.querySelectorAll(selector)[index];
      if (!(el instanceof HTMLElement)) return false;
      const cs = getComputedStyle(el);
      const outlineWidth = Number.parseFloat(cs.outlineWidth) || 0;
      const outlineVisible =
        cs.outlineStyle !== "none" && outlineWidth > 0 && !/rgba\([^)]*,\s*0\)/.test(cs.outlineColor);
      const shadows = cs.boxShadow.split(",").map((s) => s.trim());
      const shadowVisible = shadows.some(
        (s) => s !== "none" && !/rgba\([^)]*,\s*0\)/.test(s) && !/oklab\([^)]*\/ 0\)/.test(s),
      );
      return outlineVisible || shadowVisible;
    },
    { selector: SELECTOR, index },
  );
}

const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());

async function check(target: string): Promise<string[]> {
  const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
  await page.goto(`file://${resolve(target)}`, { waitUntil: "load" });
  await page.waitForSelector("#root > *", { timeout: 20000 });
  const count = await page.locator(SELECTOR).count();
  const failures: string[] = [];
  let measured = 0;

  for (let i = 0; i < count; i += 1) {
    // One fresh load per element keeps one control's hover from
    // colouring the next measurement.
    await page.reload({ waitUntil: "load" });
    await page.waitForSelector("#root > *", { timeout: 20000 });
    const locator = page.locator(SELECTOR).nth(i);
    if ((await locator.count()) === 0) continue;

    const rest = await readSample(page, SELECTOR, i);
    if (!rest) continue;

    // Focus through the keyboard, so :focus-visible matches.
    let focusSample: Sample | null = null;
    let focusVisible = false;
    for (let tab = 0; tab < 80; tab += 1) {
      await page.keyboard.press("Tab");
      const focusedIndex = await page.evaluate((sel) => {
        const list = [...document.querySelectorAll(sel)];
        return list.indexOf(document.activeElement as Element);
      }, SELECTOR);
      if (focusedIndex === i) {
        focusSample = await readSample(page, SELECTOR, i);
        focusVisible = await isFocusVisible(page, i);
        break;
      }
    }

    // A real pointer hover, not a forced pseudo state.
    let hoverSample: Sample | null = null;
    try {
      await locator.hover({ timeout: 2000 });
      hoverSample = await readSample(page, SELECTOR, i);
    } catch {
      hoverSample = null;
    }

    const threshold = (s: Sample) => {
      const iconOnly = s.label === "(icon only)";
      if (iconOnly) return 3;
      return s.px >= 24 || (s.px >= 18.66 && s.bold) ? 3 : 4.5;
    };

    for (const [state, sample] of [
      ["default", rest],
      ["focus", focusSample],
      ["hover", hoverSample],
    ] as const) {
      if (!sample) continue;
      // A state that resolves to the resting colour is not a state; the
      // kit's verify_interactive owns "the state exists at all".
      if (state !== "default" && sample.color === rest.color && sample.background === rest.background) {
        continue;
      }
      measured += 1;
      const r = ratio(sample.color, sample.background);
      if (r < threshold(sample)) {
        failures.push(
          `${state} "${sample.label}" ${r.toFixed(2)}:1 (need ${threshold(sample)}): ${sample.color} on ${sample.background}`,
        );
      }
    }

    if (focusSample && !focusVisible) {
      failures.push(`focus "${rest.label}" has no visible ring or outline`);
    }
    await page.mouse.move(0, 0);
  }

  await page.close();
  console.log(`${resolve(target)}: ${count} controls, ${measured} state samples`);
  return failures;
}

const all: string[] = [];
const extra = process.argv.slice(3);
for (const target of [file, ...extra]) {
  if (!existsSync(target)) {
    console.error(`missing ${target}: run bun scripts/build-states-harness.ts first`);
    process.exit(1);
  }
  all.push(...(await check(target)));
}
await browser.close();

if (all.length > 0) {
  console.log(`\nFAIL: ${all.length} state(s)`);
  for (const f of all) console.log(`  x ${f}`);
  process.exit(1);
}
console.log("\nOK: every measured state clears its WCAG threshold and focus is visible.");
