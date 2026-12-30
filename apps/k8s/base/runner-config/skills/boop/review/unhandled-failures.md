---
name: unhandled-failures
description: Finds async functions without error handling, swallowed errors, missing error listeners, and fire-and-forget calls whose failures are invisible.
effort: 2
bucket: correctness
risk_tags: security
question_kind: failure
version: "1.0"
---

# Unhandled Failures

Find paths where a failure goes unnoticed. Assume the author handled
the happy path on purpose; check the edges.

## Checklist

- **Async without handling.** `async` functions with no `try/catch` or
  wrapping utility where a throw produces an unhandled rejection.
- **Swallowed errors.** `.catch(() => {})`, empty catch blocks, errors
  caught and dropped with no logging.
- **Event emitters.** Missing `error` listeners on emitters the diff
  touches.
- **Promise.all.** A missing `.catch` means one rejection drops the
  rest silently.
- **Fire-and-forget.** Async calls with no `await` and no `.catch`
  where a failure would be invisible.
- Be specific: "if the DB call here throws, the promise rejects
  silently and the caller has no signal" beats "this lacks error
  handling".
- Tell unhandled errors apart from errors the caller may handle. Mark
  the latter "Unable to verify without seeing the caller."

## Non-issues

- "Reviewed `Promise.all` at line 88. Wrapped in `try/catch` with
  structured logging. Not flagging."
- "Every emitted `error` event has a listener in the same module. Not
  flagging."
