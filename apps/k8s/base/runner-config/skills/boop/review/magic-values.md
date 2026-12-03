---
name: magic-values
description: Flags numeric or string literals whose meaning is not obvious from context, where a named constant would carry the intent.
effort: 1
bucket: pattern
question_kind: maintainability
version: "1.0"
---

# Magic Values

## Checklist

- Numeric or string literals used where a named constant would make
  intent clear (`86400`, `"admin"`, `3` without comment).
- Flag only when the value's meaning is not obvious from context.
  `0`, `1`, `100` for percentages, and similar self-evident values are
  not findings.
- Distinguish from `coupled-constants`, which audits values that must
  stay consistent with *other* values; this skill audits a single
  unexplained literal.

## Non-issues

- "Checked literals in `<file>`. All wrapped in named constants or
  obvious from context. Not flagging."
