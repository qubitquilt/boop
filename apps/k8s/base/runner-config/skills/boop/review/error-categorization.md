---
name: error-categorization
description: Checks that failure conditions return the right status/error class — wrong codes for known conditions mislead callers.
effort: 1
bucket: correctness
risk_tags: security
question_kind: failure
version: "1.0"
---

# Error Categorization

Verify the changed code returns the appropriate status code or error
class for each known condition. Flag wrong-code-for-condition cases:

| Expected | Common mistake |
|----------|----------------|
| 400 | Returning 500 for a validation failure |
| 401 | Returning 403 when credentials are simply absent |
| 404 | Returning 500 when a record is not found |
| 409 | Returning 400 for a uniqueness conflict |
| 422 | Returning 400 for semantically invalid input |

Also check: distinct failure categories collapsed into one error class
where the caller needs to distinguish them.

## Non-issues

- "Mapped every new failure path in `<handler>` to its status code.
  All correct. Not flagging."
