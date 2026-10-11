// Minimal ambient shim so the Next build's tsc pass accepts the
// bun:test import without pulling the full bun-types tree into the
// program (the tests run under bun; this app's typecheck rides
// `next build`, not a standalone tsc).
// Only `bun:test` is declared. web-admin already depends on
// @types/node, so node:* modules resolve on their own — do not
// redeclare them here the way web-tenant's shim does.
declare module "bun:test" {
  export function test(name: string, fn: () => void | Promise<void>): void;
  export function describe(name: string, fn: () => void): void;
  export const expect: (actual: unknown) => {
    toBe: (expected: unknown) => void;
    toMatch: (re: RegExp) => void;
    toContain: (needle: string) => void;
    not: { toBe: (expected: unknown) => void };
  };
}