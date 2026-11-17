/* eslint-disable */
// Minimal ambient shim so `bun x tsc --noEmit` typechecks the bun:test usage
// without pulling the full bun-types tree into the program ((workspace typecheck
// runs under pnpm; the tests still run under bun at CI time).
declare module "bun:test" {
  export function test(name: string, fn: () => void | Promise<void>): void;
  export const expect: (actual: unknown) => any;
  export const describe: (name: string, fn: () => void) => void;
  export const it: (name: string, fn: () => void | Promise<void>) => void;
  export function beforeAll(fn: () => void | Promise<void>): void;
  export function afterAll(fn: () => void | Promise<void>): void;
  export const mock: {
    module: (
      specifier: string,
      factory: () => Record<string, unknown>,
    ) => void;
  };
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
