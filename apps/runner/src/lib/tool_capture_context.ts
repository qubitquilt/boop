import { AsyncLocalStorage } from "node:async_hooks";

// A wrapped SDK execution captures its own input and result once. Existing
// tool hooks remain active for direct callers outside that execution.
const wrappedTool = new AsyncLocalStorage<boolean>();

export function isWrappedToolExecution(): boolean {
  return wrappedTool.getStore() === true;
}

export function withinWrappedTool<T>(execute: () => T): T {
  return wrappedTool.run(true, execute);
}
