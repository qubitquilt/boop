---
name: naming-clarity
description: Flags names that fail to communicate what they hold or do — framed around the misread they cause, not the preference they violate.
effort: 1
bucket: pattern
question_kind: maintainability
version: "1.0"
---

# Naming Clarity

## Checklist

- Do variable and parameter names communicate what they hold, not just
  their type? (`userId` ✅ vs `id` in a context with multiple IDs ⚠️)
- Do function names express what they do? (`fetchUserById` ✅ vs
  `userData` ❌ for a function)
- Are booleans phrased as predicates? (`isActive`, `hasPermission` ✅
  vs `active`, `permission` ❌)
- Single-letter names outside conventional short scopes (`i` in a loop
  is fine; `u` for a user object passed through functions is not).
- Frame findings around the misread: "`d` could be document, data, or
  delta at a glance — takes a beat to orient" beats "`d` is not
  descriptive".
- A name **actively misleading** in a way that could cause a bug is
  Blocking; everything else here is Follow-up at most.
- If the code reads well, say so and move on.

## Non-issues

- "Reviewed naming across `<dir>/`. Domain terms used consistently.
  Not flagging."
