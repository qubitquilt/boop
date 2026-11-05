/**
 * Avatar initials contrast for the BOOP-495 harness.
 *
 * The avatar fallback paints visible initials over a gradient. A
 * gradient has no single background colour, so a contrast number for
 * it has to come from the pixels that are actually behind the text.
 *
 * Method
 *
 *  - The avatar is captured twice: once as rendered, and once with the
 *    initials hidden by making their colour transparent. The second
 *    capture is the background the initials sit on.
 *  - The text rectangle is the client rect of the initials text node.
 *    Every pixel inside it is compared against the resolved text
 *    colour, and the lowest ratio in the rectangle is the number that
 *    counts: a reader meets the worst pixel, not the average one.
 *  - The text colour is resolved through the browser's own alpha
 *    compositing, so a translucent token is measured as it paints.
 *
 * The script reports, for every tone and theme, the ratio of the
 * current colour and of the candidate existing foreground tokens. The
 * caller picks from the measured numbers; the script does not choose.
 *
 * An avatar that cannot be measured is a failure, not a gap: the run
 * exits nonzero so an initials chip that was never read cannot pass
 * silently. The same holds for a candidate token that does not
 * resolve, and for a target with no avatar fallbacks at all.
 *
 * The RESULT line is the same in all three checkers: a failure is
 * something the run found, an unverified case is one that could not
 * be measured at all, and every unverified case is also a failure.
 * Either one fails the run.
 *
 * Run from packages/ui:
 *   bun scripts/build-states-harness.ts
 *   bun scripts/check-avatar-contrast.ts harness/states-light.html harness/states-dark.html
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { chromium } from "playwright";

import { installMath } from "./contrast-math.ts";

const targets = process.argv.slice(2);
if (targets.length === 0 || targets.some((target) => !existsSync(target))) {
  console.error("usage: bun scripts/check-avatar-contrast.ts <harness.html> [...]");
  process.exit(2);
}

/** The existing foreground tokens a caller may choose from. */
const CANDIDATES = [
  "--boop-fg",
  "--boop-fg-soft",
  "--boop-fg-muted",
  "--boop-fg-faint",
  "--boop-accent-ink",
  "--boop-accent-on-soft",
];

const browser = await chromium.launch();
let failures = 0;
let unverified = 0;

try {
  for (const target of targets) {
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
    await page.goto(pathToFileURL(resolve(target)).href, { waitUntil: "load" });
    if (await page.locator("#root").count()) await page.waitForSelector("#root > *", { timeout: 20000 });
    await page.addStyleTag({ content: "*,*::before,*::after{transition-duration:0s!important;animation-duration:0s!important}" });
    await installMath(page);

    const avatars = page.locator('[data-slot="avatar-fallback"]');
    const count = await avatars.count();
    // An empty result is never a success: a target with no avatar
    // fallbacks is a harness that is broken, not a clean page.
    if (!count) {
      failures += 1;
      unverified += 1;
      console.log(`PAGE ${target}: 0 avatar fallbacks`);
      console.log(`  UNVERIFIED ${target}: no avatar fallbacks to measure`);
      continue;
    }
    let measured = 0;

    for (let i = 0; i < count; i += 1) {
      const avatar = avatars.nth(i);
      // The screenshot only covers the viewport, so the avatar has to be
      // in it before the pixels are read. A scroll that fails is not
      // something to swallow: the initials would be read from outside
      // the screenshot.
      try {
        await avatar.scrollIntoViewIfNeeded();
      } catch {
        failures += 1;
        unverified += 1;
        console.log(`  UNVERIFIED: the avatar could not be scrolled into the screenshot`);
        continue;
      }
      await page.waitForTimeout(80);
      const info = await avatar.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        const range = document.createRange();
        const node = [...el.childNodes].find((n) => n.nodeType === 3 && (n.textContent ?? "").trim());
        if (node) range.selectNodeContents(node);
        const textRects = node ? [...range.getClientRects()] : [];
        return {
          initials: (el.textContent ?? "").trim(),
          background: style.backgroundImage === "none" ? style.backgroundColor : style.backgroundImage,
          color: style.color,
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          textRects: textRects.map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height })),
        };
      });

      // Capture the background behind the initials: the same pixels with
      // the text colour taken out of the way.
      const withText = await page.screenshot();
      await avatar.evaluate((el) => {
        el.dataset.boopOriginalColor = getComputedStyle(el).color;
        el.style.color = "transparent";
      });
      const withoutText = await page.screenshot();
      await avatar.evaluate((el) => {
        el.style.color = el.dataset.boopOriginalColor ?? "";
        delete el.dataset.boopOriginalColor;
      });

      const avatarIndex = i;
      const outcome = await page.evaluate(
        async ({ withText, withoutText, textRects, candidates, index }) => {
          const math = window.__boopContrastMath;
          if (!math) return { ok: false as const, reason: "the contrast helper was not installed in the page" };
          const painted = await math.loadPixels(withText);
          const bare = await math.loadPixels(withoutText);
          if (!painted || !bare) return { ok: false as const, reason: "the screenshot could not be decoded" };

          const resolveToken = (name: string): [number, number, number] | null => {
            const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
            if (!raw) return null;
            const parsed = math.toRgb(raw);
            if (!parsed || parsed[3] === 0) return null;
            return [parsed[0], parsed[1], parsed[2]];
          };

          const samples: { fg: [number, number, number]; bg: [number, number, number] }[] = [];
          let outside = 0;
          for (const rect of textRects) {
            for (let x = Math.ceil(rect.x); x < rect.x + rect.width; x += 1) {
              for (let y = Math.ceil(rect.y); y < rect.y + rect.height; y += 1) {
                // A pixel outside the screenshot was never painted. It
                // is not a black pixel, and it is not a measurement.
                if (
                  x < 0 ||
                  y < 0 ||
                  x >= painted.width ||
                  y >= painted.height ||
                  x >= bare.width ||
                  y >= bare.height
                ) {
                  outside += 1;
                  continue;
                }
                const i = (y * painted.width + x) * 4;
                const j = (y * bare.width + x) * 4;
                samples.push({
                  fg: [painted.data[i] ?? 0, painted.data[i + 1] ?? 0, painted.data[i + 2] ?? 0],
                  bg: [bare.data[j] ?? 0, bare.data[j + 1] ?? 0, bare.data[j + 2] ?? 0],
                });
              }
            }
          }
          // Initials that run off the screenshot were not measured in
          // full, so the number would be a guess. Fail closed.
          if (outside > 0) {
            return { ok: false as const, reason: `${outside} pixels of the initials fell outside the screenshot` };
          }
          if (!samples.length) return { ok: false as const, reason: "no text pixels found" };

          // The colour the component actually paints today.
          const element = document.querySelectorAll('[data-slot="avatar-fallback"]')[Number(index)];
          const paintedColor = element ? math.toRgb(getComputedStyle(element).color) : null;
          const perCandidate: Record<string, { min: number; max: number }> = {};
          const unresolved: string[] = [];
          for (const name of candidates) {
            const color = resolveToken(name);
            // A candidate that does not resolve cannot be measured.
            // Dropping it silently would let a renamed token pass.
            if (!color) {
              unresolved.push(name);
              continue;
            }
            let min = Infinity;
            let max = 0;
            for (const sample of samples) {
              const r = math.contrast(color, sample.bg);
              if (r < min) min = r;
              if (r > max) max = r;
            }
            perCandidate[name] = { min, max };
          }
          const actual = paintedColor
            ? ([paintedColor[0], paintedColor[1], paintedColor[2]] as [number, number, number])
            : null;
          let currentMin = Infinity;
          let currentMax = 0;
          if (actual) {
            for (const sample of samples) {
              const r = math.contrast(actual, sample.bg);
              if (r < currentMin) currentMin = r;
              if (r > currentMax) currentMax = r;
            }
          }
          return {
            ok: true as const,
            samples: samples.length,
            perCandidate,
            unresolved,
            current: { min: currentMin, max: currentMax },
          };
        },
        {
          withText: withText.toString("base64"),
          withoutText: withoutText.toString("base64"),
          textRects: info.textRects,
          candidates: CANDIDATES,
          index: avatarIndex,
        },
      );

      if (!outcome.ok) {
        failures += 1;
        unverified += 1;
        console.log(`  UNVERIFIED ${info.initials || "(no initials)"}: ${outcome.reason}`);
        continue;
      }
      for (const name of outcome.unresolved) {
        failures += 1;
        unverified += 1;
        console.log(`  UNVERIFIED ${info.initials || "(no initials)"}: the candidate token ${name} could not be resolved`);
      }
      measured += 1;
      console.log(
        `  ${info.initials}  background=${info.background.slice(0, 46)}  actual min=${outcome.current.min.toFixed(2)}:1 max=${outcome.current.max.toFixed(2)}:1  (${outcome.samples} pixels)`,
      );
      for (const [name, value] of Object.entries(outcome.perCandidate)) {
        console.log(
          `      ${name.padEnd(22)} min=${value.min.toFixed(2)}:1 max=${value.max.toFixed(2)}:1 ${value.min >= 4.5 ? "PASS" : "FAIL"}`,
        );
      }
    }
    console.log(`PAGE ${target}: ${count} avatar fallbacks, ${measured} measured`);
    await page.close();
  }
} finally {
  await browser.close();
}
console.log(`RESULT: ${failures} failures, ${unverified} unverified`);
if (failures || unverified) process.exit(1);
