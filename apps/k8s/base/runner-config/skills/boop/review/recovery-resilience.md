---
name: recovery-resilience
description: Checks external calls for retry coverage and the service for graceful shutdown.
effort: 1
bucket: correctness
question_kind: failure
version: "1.0"
---

# Recovery & Resilience

## Checklist

- **Retries.** Are external calls (HTTP, DB, queue) wrapped with retry
  logic, or does one transient failure reach the caller? Only flag
  missing circuit breakers when the external service is known-flaky
  and has no resilience layer.
- **Graceful shutdown.** Does the app handle `SIGTERM` (drain
  in-flight requests, flush logs), or cut off immediately? Flag when
  the diff adds a long-running handler without shutdown awareness.

## Non-issues

- "The HTTP client has retry-with-backoff configured. Not flagging."
