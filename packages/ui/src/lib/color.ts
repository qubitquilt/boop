/**
 * Colour maths for the token generator and the contrast test.
 *
 * Everything here is a closed-form transform. No dependency, no
 * approximations that would make the generated CSS disagree with the
 * test's own numbers.
 */

/** `#RRGGBB` → the three 0–1 sRGB channels. */
export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  if (h.length !== 6) throw new Error(`expected #RRGGBB, got ${hex}`);
  return [
    Number.parseInt(h.slice(0, 2), 16) / 255,
    Number.parseInt(h.slice(2, 4), 16) / 255,
    Number.parseInt(h.slice(4, 6), 16) / 255,
  ];
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.x relative luminance. */
export function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(srgbToLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio, 1–21. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * `#RRGGBB` → the `oklch(L C H)` string Tailwind v4 and the shadcn
 * registry schema want.
 *
 * OKLCH over HSL because the two brand colours have to sit at the same
 * perceived weight on the same page: a violet at 90% HSL saturation and
 * a mint at 84% are not the same lightness in HSL, and they are in
 * OKLCH. It is also what the registry format emits.
 */
export function hexToOklch(hex: string): string {
  const [r, g, b] = hexToRgb(hex).map(srgbToLinear);

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;

  const C = Math.sqrt(A * A + B * B);
  let H = (Math.atan2(B, A) * 180) / Math.PI;
  if (H < 0) H += 360;

  return `oklch(${L.toFixed(4)} ${C.toFixed(4)} ${H.toFixed(2)})`;
}

/** `#RRGGBB` → `#RRGGBB`, uppercased. Used to normalise the source. */
export function normalizeHex(hex: string): string {
  return hex.toUpperCase();
}
