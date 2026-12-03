---
name: cross-module-coupling
description: Flags modules reaching into each other's internals, invisible callback/import dependencies, and raw persistence models leaking to outer layers.
effort: 2
bucket: pattern
question_kind: boundaries
version: "1.0"
---

# Cross-Module Coupling

## Checklist

- **Internals reach-in.** Do modules read or mutate each other's
  internals directly, instead of communicating through clear
  interfaces?
- **Invisible dependencies.** Callback chains or direct imports that
  couple features that should evolve separately.
- **Raw models to the edge.** Are raw DB or ORM models returned
  directly to the API layer? That creates an implicit contract and
  makes schema changes risky.
- **Duplicated transforms.** The same transformation step implemented
  in multiple places that should be centralized.
- Distinguish structure that is wrong *now* from structure that
  becomes a problem *as the codebase grows*. Be explicit about which.

## Non-issues

- "The new module's exports are coherent and used in one bounded
  context. Not flagging coupling."
