---
name: infra-boundaries
description: Checks that vendor and infrastructure calls (HTTP, DB, queue, logger) sit behind a thin boundary instead of leaking into business logic.
effort: 2
bucket: pattern
question_kind: boundaries
version: "1.0"
---

# Infrastructure Boundaries

## Checklist

- Is vendor or infrastructure code (HTTP client, DB, queue, logger)
  called directly inside business logic? Is there a thin boundary?
- A tight boundary makes swapping or mocking easier. Flag when the
  current coupling creates friction today (hard to mock, duplicated
  setup, vendor types leaking into domain types).
- Vendor types in public signatures count as boundary leaks.

## Non-issues

- "The DB access sits in `<repo>` behind a narrow interface. Not
  flagging."
