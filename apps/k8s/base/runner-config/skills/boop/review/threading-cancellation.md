---
name: threading-cancellation
description: Audits async/threading-shaped APIs for unbounded waits, blocking shutdown, missing cancellation, thread leaks, and races on shared state.
effort: 3
bucket: correctness
question_kind: failure
version: "1.0"
---

# Threading & Cancellation

Threading bugs are silent until they fire. Audit every async-shaped
API the diff touches, even when the code "looks synchronous".

## Checklist

- **Unbounded waits.** `Future.result()` with no timeout,
  `asyncio.wait_for(coro, timeout=None)`, `subprocess.run` without
  `timeout=` — all hang forever on a stuck task. Blocking when the
  call sits on a request-handling path.
- **Blocking shutdown.** `Executor.shutdown(wait=True)` blocks until
  every in-flight task finishes; on `SIGTERM` this can exceed the
  grace period. Prefer `wait=False, cancel_futures=True` or explicit
  task tracking.
- **Missing cooperative cancellation.** A worker that takes no signal
  (no event, no token, no deadline) runs to completion and cannot be
  interrupted. Flag when it sits behind a shutdown path.
- **Thread leaks.** `Thread(target=...)` with no `daemon=True`, no
  join, no reference — the thread outlives the caller. Prefer the
  executor pool on request handlers.
- **Races on shared state.** A shared mutable structure read and
  written from multiple threads without a lock, where the
  read-modify-write is non-atomic and reachable on the diff's path.

For every threading-shaped finding, ask: **what is the worst case if
this hangs in production?** A hung worker in a request pool is an
outage; in a one-shot CLI it is a log line. Tier accordingly.

## Non-issues

- "Every `Future.result()` in `<module>` carries a timeout. Not
  flagging."
- "The shared counter is mutated only under `<lock>`. Not flagging."
