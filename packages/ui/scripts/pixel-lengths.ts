// pixelLengths returns the `Npx` tokens in a computed style value.
//
// A scanner replaces the `-?\d+(?:\.\d+)?px` match: the optional
// fraction group after a required digit run is a nested quantifier,
// and the analyzer read it as super-linear. Computed styles write
// decimals with a leading zero (`0.5px`), so a token must start with
// a digit or `-`.
//
// The function is self-contained on purpose. The contrast gates
// serialize it into the page (see `installPixelLengths`), where the
// module's other helpers are not in scope.

import type { Page } from "playwright";

export function pixelLengths(value: string): string[] {
  const isDigit = (ch: string | undefined): boolean =>
    ch !== undefined && ch >= "0" && ch <= "9";
  const isPixelToken = (token: string): boolean => {
    let i = 0;
    if (token[0] === "-") i += 1;
    let digits = 0;
    while (isDigit(token[i])) {
      i += 1;
      digits += 1;
    }
    if (digits === 0) return false;
    if (token[i] === ".") {
      i += 1;
      let fraction = 0;
      while (isDigit(token[i])) {
        i += 1;
        fraction += 1;
      }
      if (fraction === 0) return false;
    }
    return token.slice(i) === "px";
  };
  return value.split(/[ ,()]+/).filter(isPixelToken);
}

declare global {
  interface Window {
    /** Installed by `installPixelLengths`; the page-side copy. */
    __boopPixelLengths?: { pixelLengths: (value: string) => string[] };
  }
}

/**
 * Install the helper in a page. A closure that calls `pixelLengths`
 * inside `page.evaluate` cannot see the Node-side import: the
 * function body runs in the browser, where the import does not
 * exist, and the evaluation fails with a ReferenceError instead of a
 * measurement.
 */
export async function installPixelLengths(page: Page): Promise<void> {
  await page.evaluate(
    `window.__boopPixelLengths = { pixelLengths: ${pixelLengths.toString()} };`,
  );
}
