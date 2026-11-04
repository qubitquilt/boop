/* eslint-disable */
// Minimal ambient shim so `bun x tsc --noEmit` typechecks the bun:test usage
// without pulling the full bun-types tree into the program ((workspace typecheck
// runs under pnpm; the tests still run under bun at CI time).
declare module "bun:test" {
  export function test(name: string, fn: () => void | Promise<void>): void;
  export const expect: (actual: unknown) => any;
  export const describe: (name: string, fn: () => void) => void;
  export const it: (name: string, fn: () => void | Promise<void>) => void;
}
declare module "node:assert/strict" {
  const assert: any;
  export default assert;
  export const ok: any;
  export const throws: (fn: () => void, msg?: unknown) => void;
  export const deepEqual: (
    actual: unknown,
    expected: unknown,
    msg?: string,
  ) => void;
  export const equal: (
    actual: unknown,
    expected: unknown,
    msg?: string,
  ) => void;
  export function fail(message?: string): never;
}
// The one surface the component tests use from react-dom/server. Same
// reason as bun:test above: @types/react-dom is not in this package's
// program, and pulling it in for one function would add a dependency to
// typecheck a test.
declare module "react-dom/server" {
  export function renderToStaticMarkup(element: unknown): string;
}
