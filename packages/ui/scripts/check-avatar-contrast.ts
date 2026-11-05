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
 *    compositing, so a translucent token is measured as it paints: it
 *    is composited over the background the initials sit on before the
 *    ratio is taken.
 *
 * The script reports, for every tone and theme, the ratio of the
 * current colour and of the candidate existing foreground tokens. The
 * caller picks from the measured numbers; the script does not choose.
 * The colour the component paints today is the one exception: it is
 * gated against the 4.5:1 that normal text needs.
 *
 * An avatar that cannot be measured is a failure, not a gap: the run
 * exits nonzero so an initials chip that was never read cannot pass
 * silently. The same holds for a candidate token that does not
 * resolve, and for a target with no avatar fallbacks at all.
 *
 * The RESULT line is the same in all three checkers: a failure is
 * something the run measured and found wrong, an unverified case is
 * one it could not measure at all. Either one fails the run, and the
 * exit code says which: 1 for a failure, 3 for an unverified case
 * alone, 2 for a usage error.
 *
 * Run from packages/ui:
 *   bun scripts/build-states-harness.ts
 *   bun scripts/check-avatar-contrast.ts harness/states-light.html harness/states-dark.html
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { chromium } from "playwright";

import { AA_TEXT, installMath } from "./contrast-math.ts";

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
      // the text colour taken out of the way. The element's own inline
      // colour is stashed, not the computed one: writing the computed
      // colour back would freeze the stylesheet rule for every later
      // state.
      const withText = await page.screenshot();
      await avatar.evaluate((el) => {
        el.dataset.boopOriginalColor = el.style.getPropertyValue("color");
        el.dataset.boopOriginalPriority = el.style.getPropertyPriority("color");
        el.style.setProperty("color", "transparent");
      });
      let withoutText: Buffer;
      try {
        withoutText = await page.screenshot();
      } finally {
        await avatar.evaluate((el) => {
          const inline = el.dataset.boopOriginalColor ?? "";
          const priority = el.dataset.boopOriginalPriority ?? "";
          // A colour that was not inline before is removed again, so
          // the stylesheet rule applies once more.
          if (inline) el.style.setProperty("color", inline, priority);
          else el.style.removeProperty("color");
          delete el.dataset.boopOriginalColor;
          delete el.dataset.boopOriginalPriority;
        });
      }

      const avatarIndex = i;
      const outcome = await page.evaluate(
        async ({ withText, withoutText, textRects, candidates, index }) => {
          const math = window.__boopContrastMath;
          if (!math) return { ok: false as const, reason: "the contrast helper was not installed in the page" };
          const painted = await math.loadPixels(withText);
          const bare = await math.loadPixels(withoutText);
          if (!painted || !bare) return { ok: false as const, reason: "the screenshot could not be decoded" };

          const resolveToken = (name: string): [number, number, number, number] | null => {
            const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
            if (!raw) return null;
            const parsed = math.toRgb(raw);
            if (!parsed || parsed[3] === 0) return null;
            return parsed;
          };

          // A translucent colour is measured as it paints: composited
          // over the background it sits on.
          const over = (
            fg: [number, number, number],
            alpha: number,
            bg: [number, number, number],
          ): [number, number, number] =>
            alpha >= 1
              ? fg
              : [
                  Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
                  Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
                  Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
                ];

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
              const r = math.contrast(over([color[0], color[1], color[2]], color[3], sample.bg), sample.bg);
              if (r < min) min = r;
              if (r > max) max = r;
            }
            perCandidate[name] = { min, max };
          }
          const actual = paintedColor
            ? ([paintedColor[0], paintedColor[1], paintedColor[2]] as [number, number, number])
            : null;
          const actualAlpha = paintedColor ? paintedColor[3] : 1;
          let currentMin = Infinity;
          let currentMax = 0;
          if (actual) {
            for (const sample of samples) {
              const r = math.contrast(over(actual, actualAlpha, sample.bg), sample.bg);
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
        unverified += 1;
        console.log(`  UNVERIFIED ${info.initials || "(no initials)"}: ${outcome.reason}`);
        continue;
      }
      for (const name of outcome.unresolved) {
        unverified += 1;
        console.log(`  UNVERIFIED ${info.initials || "(no initials)"}: the candidate token ${name} could not be resolved`);
      }
      // The ink the component paints today is the gate. The candidates
      // are a menu for the caller; the shipped ink has to clear the
      // bar on its own.
      if (outcome.current.min < AA_TEXT) {
        failures += 1;
        console.log(
          `  FAIL ${info.initials || "(no initials)"}: the initials paint at ${outcome.current.min.toFixed(2)}:1 (need ${AA_TEXT})`,
        );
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
// 1 is a contrast failure, 3 is a case that could not be measured. A
// CI consumer can tell a regression from a blind spot without reading
// the log.
if (failures) process.exit(1);
if (unverified) process.exit(3);
