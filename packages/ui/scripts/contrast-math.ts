/**
 * The WCAG contrast math, in one place.
 *
 * The measurement runs inside the browser, so the page needs this
 * code too. The helper is one self-contained function that is
 * installed into the page once, which keeps a single copy of the
 * rule: Node and the page call the same function, so a fix to one
 * cannot leave the other behind.
 */

import type { Page } from "playwright";

export type Rgb = [number, number, number];

/** WCAG 1.4.3: the contrast ratio normal text needs. */
export const AA_TEXT = 4.5;

/** WCAG 1.4.3: the contrast ratio large text needs (24px, or 18.66px bold). */
export const AA_LARGE_TEXT = 3;

/** WCAG 1.4.11: the contrast ratio a non-text indicator needs. */
export const AA_INDICATOR = 3;

/** The pixels of a decoded screenshot. */
export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/** What the helper offers, in Node and in the page. */
export interface ContrastMath {
  /** The WCAG relative-luminance transfer function. */
  lin: (c: number) => number;
  /** The WCAG relative luminance of a colour. */
  luminance: (rgb: Rgb) => number;
  /** The WCAG contrast ratio of two colours. */
  contrast: (a: Rgb, b: Rgb) => number;
  /** A CSS colour as the browser composites it. */
  toRgb: (css: string) => [number, number, number, number] | null;
  /** A base64 PNG as pixels. */
  loadPixels: (base64: string) => Promise<Pixels | null>;
}

declare global {
  interface Window {
    /** Installed by `installMath`; the page-side copy of the helper. */
    __boopContrastMath?: ContrastMath;
  }
}

/**
 * The helper. It stays self-contained on purpose: this function is
 * serialized into the page, where nothing else is in scope.
 */
function contrastMath() {
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const luminance = (rgb: [number, number, number]) =>
    0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  const contrast = (a: [number, number, number], b: [number, number, number]) => {
    const l1 = luminance(a);
    const l2 = luminance(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  // The browser's own alpha compositing is the only way to read a
  // translucent token as the colour it actually paints.
  const toRgb = (css: string): [number, number, number, number] | null => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "#000000";
    ctx.fillStyle = css;
    ctx.fillRect(0, 0, 1, 1);
    const data = ctx.getImageData(0, 0, 1, 1).data;
    return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, (data[3] ?? 0) / 255];
  };
  const loadPixels = async (base64: string) => {
    const img = new Image();
    img.src = "data:image/png;base64," + base64;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.width;
    canvas.height = img.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    return { data, width: canvas.width, height: canvas.height };
  };
  return { lin, luminance, contrast, toRgb, loadPixels };
}

/** The Node-side helper. The page runs the same function. */
export const math: ContrastMath = contrastMath();

/** The source that installs the helper in a page. */
const MATH_SOURCE = `window.__boopContrastMath = (${contrastMath.toString()})();`;

/**
 * Install the helper in a page. Every page that is measured needs it,
 * once, before the first measurement.
 */
export async function installMath(page: Page): Promise<void> {
  await page.evaluate(MATH_SOURCE);
}
