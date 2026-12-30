---
name: error-info-hygiene
description: Checks that error responses and logs do not leak internals, and that user-facing messages are actionable.
effort: 1
bucket: correctness
risk_tags: security
question_kind: failure
version: "1.0"
---

# Error Information Hygiene

## Checklist

- **Leaks.** Does a response or client-facing message expose a stack
  trace, internal path, query string, SQL, or service detail?
- **Actionable messages.** Are user-facing messages actionable
  ("Email already in use") rather than internal ("UNIQUE constraint
  failed on users.email")?
- **Structured logging.** Do failure paths log with request ID and
  relevant context, or is the error swallowed without a trace?

## Non-issues

- "Error responses in `<handler>` return the message map, not the raw
  error. Not flagging."
