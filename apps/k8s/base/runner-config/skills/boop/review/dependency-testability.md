---
name: dependency-testability
description: Flags business logic that instantiates its own dependencies or imports concrete implementations, making it hard to test or swap.
effort: 2
bucket: pattern
question_kind: boundaries
version: "1.0"
---

# Dependency Testability

## Checklist

- **`new` inside business logic.** Services, repositories, or external
  clients constructed inside the logic under test. Flag when it forces
  real infrastructure into unit tests.
- **Concrete imports.** Direct imports of concrete implementations
  where an injected abstraction would allow easier testing and
  swapping.
- **Construction duplication.** Complex construction sequences
  repeated in multiple places — a copy-paste risk.
- **DI consistency.** If a DI container is in use, is it applied
  everywhere, or are some dependencies still hard-coded?
- The practical test: can this logic be unit-tested without standing
  up real infrastructure? If not, note why.

Flag only when the coupling causes real test friction or duplication
today — not as a theoretical concern.

## Non-issues

- "The composition root injects both dependencies; the module depends
  only on interfaces. Not flagging."
