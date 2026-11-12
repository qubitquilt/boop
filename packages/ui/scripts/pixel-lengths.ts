// pixelLengths returns the `Npx` tokens in a computed style value.
//
// A scanner replaces the `-?\d+(?:\.\d+)?px` match: the optional
// fraction group after a required digit run is a nested quantifier,
// and the analyzer read it as super-linear. Computed styles write
// decimals with a leading zero (`0.5px`), so a token must start with a
// digit or `-`.

export function pixelLengths(value: string): string[] {
  return value.split(/[ ,()]+/).filter(isPixelToken);
}

function isPixelToken(token: string): boolean {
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
}

function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}
