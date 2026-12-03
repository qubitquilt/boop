---
name: coupled-constants
description: Audits magic numbers in physical units and cross-module field bindings for implicit dependencies held together only by author memory.
effort: 2
bucket: correctness
question_kind: boundaries
version: "1.0"
---

# Coupled Constants

Magic numbers in physical units (inches, pixels, points, timeouts,
sizes) form an implicit dependency graph. Two values that must stay
consistent are usually connected by no code. The next change is one
misplaced constant away from breaking the constraint.

## Checklist

- List the named constants and magic numbers in the changed code.
- For each pair that must stay consistent ("label height matches font
  size", "offsets sum to zero", "proportional to a third value"), note
  where the constraint lives. Constraint held by author memory only
  (no assertion, no comment, no shared constant) → flag.
- **Data-pipeline form:** trace where each field is set, transformed,
  and read. A field set in one module and consumed in another with no
  schema or type binding is the same hazard → flag.

## Non-issues

- "The pair is bound by `<SHARED_CONSTANT>`. Not flagging."
- "Field is typed end to end by `<schema>`. Not flagging."
