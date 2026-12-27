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
 *
 * The output lines are a contract. That test asserts the exact shape
 * of the FAIL, MEASURED PASS, MEASURED FAIL and INCOMPLETE lines and
 * of the focus lines, so rewording one of them fails the test on
 * purpose: these lines are what a reviewer reads when a gate fails.
 * The expected numbers of the negative control live in
 * scripts/contrast-negative-control.html.
 *
 * A form control's value is text the browser paints inside the
 * control, so the axe contrast rule can neither locate the text node
 * nor resolve the background behind it. That limit hid the control's
 * OWN words: the initial value and the placeholder are the product's
 * copy, and a contrast regression in either passed the gate. The audit
 * now measures those words from the rendered pixels, and leaves a value
 * the reader typed alone: that text is the reader's, not the
 * product's. The authored words are measured in the resting state; the
 * focus and hover states change a control's ring and border, not the
 * words it paints. The per-control expectations live in
 * scripts/contrast-form-control-control.html.
 *
 * The RESULT line is the same in all three checkers: a failure is
 * something the run measured and found wrong, an unverified case is
 * one it could not measure at all. Either one fails the run, and the
 * exit code says which: 1 for a failure, 3 for an unverified case
 * alone, 2 for a usage error.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import axe from "axe-core";
import { chromium, type ElementHandle, type Page } from "playwright";

import { AA_LARGE_TEXT, AA_TEXT, installMath } from "./contrast-math.ts";
import { installPixelLengths } from "./pixel-lengths.ts";

const targets = process.argv.slice(2);
if (!targets.length || targets.some((target) => !existsSync(target))) {
  console.error("usage: bun scripts/check-state-contrast.ts <existing-page.html> [...]");
  process.exit(2);
}
const selector = 'button, a[href], input:not([type="hidden"]), textarea, th[tabindex], [role="button"], [role="tab"], [role="radio"], [role="checkbox"]';

/** What the pixel measurement of one text node produced. */
type GradientMeasurement = {
  /** The lowest contrast ratio found behind the text. */
  min: number;
  /** The highest contrast ratio found behind the text. */
  max: number;
  /** How many rendered pixels the two ratios were computed from. */
  samples: number;
  fontSize: number;
  weight: number;
};

/** What a form control paints as words, and whether the gate may measure them. */
type FormControlPaint = {
  /** A readable target for the report. */
  target: string;
  /** Which words the control paints. */
  kind: "value" | "placeholder";
  /** The words the control paints. */
  text: string;
  /** True when the words are the product's copy and not the reader's. */
  authored: boolean;
  /** The colour the words are painted in. */
  color: string;
  /** The size the words are painted at. */
  fontSize: number;
  /** The weight the words are painted in. */
  weight: number;
  /** Finds the control again on the page. */
  marker: string;
};

declare global {
  interface Window {
    /** The style that hides one control's placeholder while it is measured. */
    __boopFormProbeStyle?: HTMLStyleElement;
  }
}

const browser = await chromium.launch();
let failures = 0;
let unverified = 0;

/**
 * Measurements of gradient-backed text, keyed by a style signature.
 * The same element is reported incomplete by every audit on a page,
 * and focusing or hovering a different control does not repaint it:
 * measuring it again in all 214 audits cost 856 pairs of
 * full-viewport screenshots (about 215 s of the 251 s this section
 * took on 2026-12-27 CI). A signature match means every style that
 * decides the text colour or the pixels behind it — the element's
 * own, its ancestors', its pseudo-elements' and its words — is
 * unchanged since the resting measurement, so the resting pixels are
 * the pixels this state paints and the cached ratio is reported
 * as-is. A mismatch, a hover or focus restyle reaching the element or
 * an ancestor, falls through to a fresh measurement. The cache is
 * built per page in the target loop below and passed in, so its
 * lifetime is structural: one page's resting ratio can never be
 * reported for another page's element.
 */

/** The tag, and the style signature the gradient cache is keyed by. */
async function readIncompleteStyle(
  handle: ElementHandle,
): Promise<{ tag: string; signature: string } | null> {
  return handle.evaluate((el) => {
    if (!(el instanceof Element)) return null;
    const parts: string[] = [];
    let node: Element | null = el;
    while (node) {
      const style = getComputedStyle(node);
      parts.push(
        style.color,
        style.backgroundColor,
        style.backgroundImage,
        style.backgroundPosition,
        style.backgroundSize,
        style.backgroundRepeat,
        style.backgroundClip,
        style.backgroundOrigin,
        style.backgroundAttachment,
        style.opacity,
        style.filter,
        style.mixBlendMode,
        style.fontSize,
        style.fontWeight,
        style.textShadow,
      );
      node = node.parentElement;
    }
    if (el instanceof HTMLElement) {
      for (const pseudo of ["::before", "::after"]) {
        const style = getComputedStyle(el, pseudo);
        parts.push(
          style.color,
          style.backgroundColor,
          style.backgroundImage,
          style.backgroundPosition,
          style.backgroundSize,
          style.opacity,
          style.filter,
        );
      }
    }
    parts.push(el.textContent ?? "");
    return { tag: el.tagName.toLowerCase(), signature: parts.join("\n") };
  });
}

async function audit(
  page: Page,
  state: string,
  cache: Map<string, GradientMeasurement>,
  resting = false,
): Promise<void> {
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
  for (const node of result.violations) {
    failures++;
    console.log(`${state} FAIL ${node.target}: ${node.detail?.replaceAll("\n", " ")}`);
  }
  // The words a form control paints are measured here, in the resting
  // state: the focus and hover states change a control's ring and
  // border, not the words it paints.
  if (resting) await auditFormControls(page, state);
  for (const node of result.incomplete) {
    // A gradient background is not a pass and not a failure until it is
    // measured. The element is measured here, from the pixels that are
    // actually behind its text.
    const handle = await page
      .locator(node.target)
      .first()
      .elementHandle()
      .catch(() => null);
    // A form control's own value is text the browser renders inside
    // the control, so axe cannot locate the text node and cannot
    // resolve the background behind it. That is a known limit of the
    // rule. The control's own words are measured by the form-control
    // sweep instead: the initial value and the placeholder are the
    // product's copy. A value the reader typed is not, so it is
    // reported and left alone. The focus gate measures the control's
    // indicator, which is what the product paints.
    const style = handle ? await readIncompleteStyle(handle).catch(() => null) : null;
    if (style && (style.tag === "input" || style.tag === "textarea" || style.tag === "select")) {
      console.log(
        `${state} NOTE ${node.target}: a form control's value text is not measurable by the contrast rule (the gate measures the control's authored words; the focus gate measures its indicator)`,
      );
      continue;
    }
    const cacheKey = style ? `${node.target}\n${style.signature}` : null;
    const cached = cacheKey ? cache.get(cacheKey) : undefined;
    const outcome = cached
      ? { measured: cached, reason: null }
      : handle
        ? await measureGradientText(page, handle)
        : { measured: null, reason: "the element could not be located" };
    if (outcome.measured && cacheKey) cache.set(cacheKey, outcome.measured);
    if (!outcome.measured) {
      unverified++;
      console.log(
        `${state} INCOMPLETE ${node.target}: ${node.detail?.replaceAll("\n", " ")} (not measured: ${outcome.reason})`,
      );
      continue;
    }
    const measured = outcome.measured;
    // WCAG 1.4.3: large text is 24px, or 18.66px when it is bold.
    const isLargeText =
      measured.fontSize >= 24 || (measured.fontSize >= 18.66 && measured.weight >= 700);
    const need = isLargeText ? AA_LARGE_TEXT : AA_TEXT;
    const ok = measured.min >= need;
    if (!ok) failures++;
    console.log(
      `${state} ${ok ? "MEASURED PASS" : "MEASURED FAIL"} ${node.target}: ${measured.min.toFixed(2)}:1 (need ${need}) across ${measured.samples} rendered pixels (worst), ${measured.max.toFixed(2)}:1 (best)`,
    );
  }
  console.log(`${state}: ${result.passes} text nodes passed, ${result.violations.length} failed, ${result.incomplete.length} incomplete`);
}

/**
 * Read every form control that paints words, and what it paints.
 *
 * The distinction the gate needs is the DOM's own: `defaultValue` is
 * the authored initial text, `value` is what the control holds now.
 * A control nobody typed into has `value === defaultValue`; a control
 * the reader typed into does not. A placeholder is always the
 * product's copy: the browser paints it, and the reader never edits
 * it.
 *
 * The control types that paint a widget rather than words (a checkbox,
 * a radio, a file field, a colour well) are left out: there is no text
 * to measure on them.
 */
async function readFormControls(page: Page): Promise<FormControlPaint[]> {
  const paints = await page.evaluate(() => {
    const nonText = ["checkbox", "radio", "file", "image", "range", "color", "hidden"];
    const controls = Array.from(
      document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
        'input:not([type="hidden"]), textarea',
      ),
    );
    const found: FormControlPaint[] = [];
    controls.forEach((el, index) => {
      const tag = el.tagName.toLowerCase();
      const type = tag === "input" ? el.type.toLowerCase() : "textarea";
      if (nonText.includes(type)) return;
      // A disabled control is exempt under WCAG 1.4.3, so there is
      // nothing to measure and nothing to report.
      if (el.disabled) return;
      const value = el.value ?? "";
      const initial = el.defaultValue ?? "";
      const placeholder = el.getAttribute("placeholder") ?? "";
      const style = getComputedStyle(el);
      const classes = el.className.toString().trim().split(/\s+/).filter(Boolean);
      const marker = `probe-${index}`;
      el.setAttribute("data-boop-form-probe", marker);
      const base = {
        target: `${tag}${el.id ? `#${el.id}` : classes[0] ? `.${classes[0]}` : ""}`,
        marker,
        fontSize: Number.parseFloat(style.fontSize) || 14,
        weight: Number.parseInt(style.fontWeight, 10) || 400,
      };
      if (value !== "") {
        found.push({
          ...base,
          kind: "value",
          text: value,
          authored: value === initial,
          color: style.color,
        });
        return;
      }
      if (placeholder !== "") {
        found.push({
          ...base,
          kind: "placeholder",
          text: placeholder,
          authored: true,
          color: getComputedStyle(el, "::placeholder").color,
        });
      }
    });
    return found;
  });
  return paints;
}

/**
 * Measure the words a form control paints.
 *
 * The words live inside the control, painted by the browser, so there
 * is no text node for a range to point at. The measurement comes from
 * the rendered pixels instead: the page is captured with the words
 * painted and with them hidden, and the pixels that changed are the
 * glyphs. The background behind each glyph is the same pixel in the
 * hidden capture, and the foreground is the resolved colour of the
 * words, composited over that background when it is translucent.
 */
async function measureFormControlText(
  page: Page,
  paint: FormControlPaint,
): Promise<{ measured: GradientMeasurement | null; reason: string | null }> {
  const control = page.locator(`[data-boop-form-probe="${paint.marker}"]`);
  try {
    await control.scrollIntoViewIfNeeded({ timeout: 5000 });
  } catch {
    return { measured: null, reason: "the control could not be scrolled into the screenshot" };
  }
  await page.waitForTimeout(60);
  // The rect is read after the scroll: a rect read before it points at
  // a place the control is no longer in.
  const rect = await control.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
  const painted = await page.screenshot();
  await page.evaluate((marker) => {
    const el = document.querySelector<HTMLElement>(`[data-boop-form-probe="${marker}"]`);
    if (!el) return;
    // The element's own inline colour is stashed, not the computed one:
    // the computed colour comes from a stylesheet rule, and writing it
    // back as an inline style would freeze that colour for every later
    // state, so the hover and focus audits would measure a page that is
    // no longer the one the components ship.
    el.dataset.boopContrastInlineColor = el.style.getPropertyValue("color");
    el.dataset.boopContrastColorPriority = el.style.getPropertyPriority("color");
    el.style.setProperty("color", "transparent", "important");
    // A placeholder has a colour of its own, so hiding the element's
    // colour does not hide it. The rule is scoped to the one control
    // and removed again with the colour.
    const style = document.createElement("style");
    style.textContent = `[data-boop-form-probe="${marker}"]::placeholder { color: transparent !important; }`;
    document.head.appendChild(style);
    window.__boopFormProbeStyle = style;
  }, paint.marker);
  let bare: Buffer;
  try {
    bare = await page.screenshot();
  } finally {
    await page.evaluate((marker) => {
      const el = document.querySelector<HTMLElement>(`[data-boop-form-probe="${marker}"]`);
      if (!el) return;
      const inline = el.dataset.boopContrastInlineColor ?? "";
      const priority = el.dataset.boopContrastColorPriority ?? "";
      if (inline) el.style.setProperty("color", inline, priority);
      else el.style.removeProperty("color");
      delete el.dataset.boopContrastInlineColor;
      delete el.dataset.boopContrastColorPriority;
      window.__boopFormProbeStyle?.remove();
      window.__boopFormProbeStyle = undefined;
    }, paint.marker);
  }

  const result = await page.evaluate(
    async ({ withText, withoutText, rect, color, fontSize, weight }) => {
      const math = window.__boopContrastMath;
      if (!math) return { ok: false as const, reason: "the contrast helper was not installed in the page" };
      const painted = await math.loadPixels(withText);
      const bare = await math.loadPixels(withoutText);
      if (!painted || !bare) return { ok: false as const, reason: "the screenshot could not be decoded" };
      const resolved = math.toRgb(color);
      if (!resolved) return { ok: false as const, reason: "the browser could not resolve the text colour" };
      const fg = [resolved[0], resolved[1], resolved[2]] as [number, number, number];
      const alpha = resolved[3];
      let min = Infinity;
      let max = 0;
      let samples = 0;
      let outside = 0;
      for (let y = Math.floor(rect.y); y < Math.ceil(rect.y + rect.height); y += 1) {
        for (let x = Math.floor(rect.x); x < Math.ceil(rect.x + rect.width); x += 1) {
          if (x < 0 || y < 0 || x >= bare.width || y >= bare.height) {
            outside += 1;
            continue;
          }
          const i = (y * bare.width + x) * 4;
          const lit = [painted.data[i] ?? 0, painted.data[i + 1] ?? 0, painted.data[i + 2] ?? 0];
          const barePixel = [bare.data[i] ?? 0, bare.data[i + 1] ?? 0, bare.data[i + 2] ?? 0];
          // The glyph is the pixel the hidden capture does not have.
          const changed =
            Math.abs(lit[0] - barePixel[0]) +
            Math.abs(lit[1] - barePixel[1]) +
            Math.abs(lit[2] - barePixel[2]);
          if (changed === 0) continue;
          // A translucent colour is measured as the colour it paints:
          // the text over the background it sits on.
          const text =
            alpha < 1
              ? ([0, 1, 2].map((k) => alpha * fg[k] + (1 - alpha) * barePixel[k]) as [
                  number,
                  number,
                  number,
                ])
              : fg;
          const r = math.contrast(text, barePixel as [number, number, number]);
          if (r < min) min = r;
          if (r > max) max = r;
          samples += 1;
        }
      }
      // A control that ran off the screenshot was not measured in full,
      // so the number would be a guess. Fail closed.
      if (outside > 0) {
        return { ok: false as const, reason: `${outside} pixels of the control fell outside the screenshot` };
      }
      if (!samples) {
        return { ok: false as const, reason: "the painted words could not be located in the rendered pixels" };
      }
      return { ok: true as const, min, max, samples, fontSize, weight };
    },
    {
      withText: painted.toString("base64"),
      withoutText: bare.toString("base64"),
      rect,
      color: paint.color,
      fontSize: paint.fontSize,
      weight: paint.weight,
    },
  );
  if (!result.ok) return { measured: null, reason: result.reason };
  const { min, max, samples, fontSize, weight } = result;
  return { measured: { min, max, samples, fontSize, weight }, reason: null };
}

/**
 * Measure the words every form control paints.
 *
 * This is the part the axe contrast rule cannot do. A control's value
 * is painted by the browser inside the control, so the rule reports it
 * as an incomplete and stops there, and a control whose words are
 * only a placeholder is not reported at all. Those words are the
 * product's copy, so they are measured here, from the rendered pixels.
 * A value the reader typed is not the product's copy, so it is
 * reported and left alone.
 */
async function auditFormControls(page: Page, state: string): Promise<void> {
  const paints = await readFormControls(page);
  if (!paints.length) return;
  // The measurement scrolls each control into view, so the page is put
  // back where it was: the audit that follows must measure the page as
  // it was, not the page the last control left behind.
  const scroll = await page.evaluate(() => window.scrollY);
  for (const paint of paints) {
    const label = `${paint.target} "${paint.text.length > 40 ? `${paint.text.slice(0, 40)}...` : paint.text}"`;
    if (!paint.authored) {
      console.log(
        `${state} NOTE ${label}: the value is the reader's own text, not the product's copy (not measured)`,
      );
      continue;
    }
    const outcome = await measureFormControlText(page, paint);
    if (!outcome.measured) {
      unverified++;
      console.log(`${state} INCOMPLETE ${label}: (not measured: ${outcome.reason})`);
      continue;
    }
    const measured = outcome.measured;
    // WCAG 1.4.3: large text is 24px, or 18.66px when it is bold.
    const isLargeText =
      measured.fontSize >= 24 || (measured.fontSize >= 18.66 && measured.weight >= 700);
    const need = isLargeText ? AA_LARGE_TEXT : AA_TEXT;
    const ok = measured.min >= need;
    if (!ok) failures++;
    console.log(
      `${state} ${ok ? "MEASURED PASS" : "MEASURED FAIL"} ${label}: ${measured.min.toFixed(2)}:1 (need ${need}) across ${measured.samples} rendered pixels (worst), ${measured.max.toFixed(2)}:1 (best)`,
    );
  }
  await page.evaluate((y) => window.scrollTo(0, y), scroll);
  await page.evaluate(() => {
    for (const el of document.querySelectorAll("[data-boop-form-probe]")) {
      el.removeAttribute("data-boop-form-probe");
    }
  });
}


/**
 * Measure the text contrast of an element whose background axe cannot
 * resolve, because it is a gradient.
 *
 * The element is captured twice: once as painted, and once with its
 * text colour made transparent, which leaves the gradient alone. Every
 * pixel inside the text rectangle is then compared against the
 * resolved text colour, and the lowest ratio in the rectangle is the
 * number that counts.
 *
 * Returns no measurement when the text cannot be located, when the
 * element could not be scrolled into the screenshot, or when part of
 * the text rectangle falls outside it. Each of those keeps the case
 * incomplete rather than passing it: a pixel read outside the
 * screenshot comes back black, which for light text reads as a
 * contrast ratio of about 21:1 against a background that was never
 * there.
 */
async function measureGradientText(
  page: Page,
  element: ElementHandle,
): Promise<{ measured: GradientMeasurement | null; reason: string | null }> {
  // The screenshot covers the viewport, so the element has to be in it
  // before the pixels are read, and the rects are read after that. A
  // scroll that fails is a failure, not something to swallow: the
  // pixels behind the text would be read from outside the screenshot.
  try {
    await element.scrollIntoViewIfNeeded();
  } catch {
    return { measured: null, reason: "the element could not be scrolled into the screenshot" };
  }
  await page.waitForTimeout(60);
  const info = await element.evaluate((el) => {
      if (!(el instanceof HTMLElement)) return null;
      const range = document.createRange();
      const node = [...el.childNodes].find((n) => n.nodeType === 3 && (n.textContent ?? "").trim());
      if (!node) return null;
      range.selectNodeContents(node);
      return {
        rects: [...range.getClientRects()].map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height })),
        color: getComputedStyle(el).color,
        fontSize: Number.parseFloat(getComputedStyle(el).fontSize) || 14,
        weight: Number.parseInt(getComputedStyle(el).fontWeight, 10) || 400,
      };
  });
  if (!info || info.rects.length === 0) {
    return { measured: null, reason: "the text node could not be located" };
  }

  const withText = await page.screenshot();
  // The element's own inline colour is stashed, not the computed one:
  // the computed colour comes from a stylesheet rule, and writing it
  // back as an inline style would freeze that colour for every later
  // state, so the hover and focus audits would measure a page that is
  // no longer the one the components ship.
  await element.evaluate((el) => {
    if (el instanceof HTMLElement) {
      el.dataset.boopContrastInlineColor = el.style.getPropertyValue("color");
      el.dataset.boopContrastColorPriority = el.style.getPropertyPriority("color");
      el.style.setProperty("color", "transparent");
    }
  });
  let withoutText: Buffer;
  try {
    withoutText = await page.screenshot();
  } finally {
    await element.evaluate((el) => {
      if (el instanceof HTMLElement) {
        const inline = el.dataset.boopContrastInlineColor ?? "";
        const priority = el.dataset.boopContrastColorPriority ?? "";
        // A colour that was not inline before is removed again, so the
        // stylesheet rule applies once more.
        if (inline) el.style.setProperty("color", inline, priority);
        else el.style.removeProperty("color");
        delete el.dataset.boopContrastInlineColor;
        delete el.dataset.boopContrastColorPriority;
      }
    });
  }

  const result = await page.evaluate(
    async ({ withText, withoutText, rects, color, fontSize, weight }) => {
      const math = window.__boopContrastMath;
      if (!math) return { ok: false as const, reason: "the contrast helper was not installed in the page" };
      const painted = await math.loadPixels(withText);
      const bare = await math.loadPixels(withoutText);
      if (!painted || !bare) return { ok: false as const, reason: "the screenshot could not be decoded" };
      const at = (
        buffer: { data: Uint8ClampedArray; width: number; height: number },
        x: number,
        y: number,
      ): [number, number, number] | null => {
        // A pixel outside the screenshot was never painted. It is not a
        // black pixel, and it is not a measurement either.
        if (x < 0 || y < 0 || x >= buffer.width || y >= buffer.height) return null;
        const i = (y * buffer.width + x) * 4;
        return [buffer.data[i] ?? 0, buffer.data[i + 1] ?? 0, buffer.data[i + 2] ?? 0];
      };
      const resolved = math.toRgb(color);
      if (!resolved) return { ok: false as const, reason: "the browser could not resolve the text colour" };
      const fg = [resolved[0], resolved[1], resolved[2]] as [number, number, number];

      let min = Infinity;
      let max = 0;
      let samples = 0;
      let outside = 0;
      for (const rect of rects) {
        for (let x = Math.ceil(rect.x); x < rect.x + rect.width; x += 1) {
          for (let y = Math.ceil(rect.y); y < rect.y + rect.height; y += 1) {
            const background = at(bare, x, y);
            if (!background) {
              outside += 1;
              continue;
            }
            const r = math.contrast(fg, background);
            if (r < min) min = r;
            if (r > max) max = r;
            samples += 1;
          }
        }
      }
      // A text rectangle that runs off the screenshot was not measured
      // in full, so the number would be a guess. Fail closed.
      if (outside > 0) {
        return { ok: false as const, reason: `${outside} pixels of the text rectangle fell outside the screenshot` };
      }
      if (!samples) return { ok: false as const, reason: "no rendered pixels behind the text" };
      return { ok: true as const, min, max, samples, fontSize, weight };
    },
    { withText: withText.toString("base64"), withoutText: withoutText.toString("base64"), ...info },
  );
  if (!result.ok) return { measured: null, reason: result.reason };
  const { min, max, samples, fontSize, weight } = result;
  return { measured: { min, max, samples, fontSize, weight }, reason: null };
}

try {
  for (const target of targets) {
    const gradientCache = new Map<string, GradientMeasurement>();
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
    await page.goto(pathToFileURL(resolve(target)).href, { waitUntil: "load" });
    if (await page.locator("#root").count()) {
      await page.waitForSelector("#root > *", { timeout: 20000 });
    }
    await page.addStyleTag({ content: "*,*::before,*::after { transition-duration: 0s !important; animation-duration: 0s !important; }" });
    await page.addScriptTag({ content: axe.source });
    // The contrast math is one helper, installed in the page so Node
    // and the page read the same rule. The pixel-length helper is
    // installed the same way: the shadow test below runs inside the
    // page, where a Node-side import is not in scope.
    await installMath(page);
    await installPixelLengths(page);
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
    await audit(page, "default", gradientCache, true);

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
          const pixelLengths = window.__boopPixelLengths?.pixelLengths;
          if (!pixelLengths) throw new Error("the pixel-length helper was not installed in the page");
          const shadowChanged = shadowLayers(style.boxShadow).some((layer) => {
            if (previousLayers.includes(layer)) return false;
            const color = layer.match(/(?:rgba?|oklab|oklch|color)\([^)]*\)/i)?.[0];
            if (!color || !colorVisible(color)) return false;
            const lengths = pixelLengths(layer.replace(color, ""));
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
      await audit(page, `focus[${key}]`, gradientCache);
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
        unverified++;
        console.log(`hover[${i}] INCOMPLETE: could not hover visible enabled control`);
        continue;
      }
      await audit(page, `hover[${i}]`, gradientCache);
    }
    console.log(`PAGE SUMMARY ${target}: ${seen.size} distinct keyboard stops, ${count} controls, ${unmatched.size} off-selector keyboard stops skipped`);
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
