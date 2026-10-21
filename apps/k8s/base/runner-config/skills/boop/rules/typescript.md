---
language: typescript
globs: "*.ts,*.tsx,*.mts,*.cts"
---

# TypeScript Rules

Defect classes specific to TypeScript. The language-agnostic skills
already cover naming, complexity, and error handling; these are the
things a TypeScript reader can only see because of the type system.

## Checklist

- **Widening a type without a reason.** A parameter or return type
  that dropped from a specific type to `any`, `unknown` without a
  narrowing, or a bare object literal. `unknown` is fine when the
  value is narrowed; `any` disables the check the file exists to use.
- **`as` on a value the compiler could check.** A cast that silences a
  real mismatch (`x as Foo` where `x` is `Bar | null`) removes the
  error the compiler was reporting.
- **A non-null assertion (`!`) on a value that can be null.** The
  assertion is a claim; if it is wrong the failure moves from a
  compile error to a runtime `TypeError` at the point of use.
- **Optional chaining that hides a missing object.** `a?.b?.c` returns
  `undefined` when `a` is absent, so the "not found" case and the
  "found but empty" case look the same downstream.
- **`strictNullChecks` defeated by a signature.** A function typed
  `(x: string) => string` whose body returns `x ?? ""` — the
  signature says the input is always there, and the body disagrees.
- **A generic that erases at the call site.** `<T>(x: T) => T` moves
  the error to the caller; a generic with no constraint does not check
  anything.
- **Discriminated unions widened.** A union of object types collapsed
  to `Record<string, unknown>` or an interface with optional fields
  that were mutually exclusive.
- **A `readonly` array or field mutated through a cast.**

## Non-issues

- "The cast is on a value the caller already narrowed. Not flagging."
- "The `unknown` is narrowed by a type guard two lines later. Not
  flagging."
- "The `!` is on a value the function itself just checked. Not
  flagging."
