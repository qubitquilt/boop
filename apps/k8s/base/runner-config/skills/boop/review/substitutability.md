---
name: substitutability
description: Checks inheritance and interface use — overrides that change expected behavior, instanceof workarounds, not-implemented methods, over-broad imports.
effort: 1
bucket: pattern
question_kind: boundaries
version: "1.0"
---

# Substitutability

## Checklist

- **Behavior-changing overrides.** Subclasses that throw where the base
  returns, or return a different shape. Flag when it causes wrong
  behavior or clear misuse.
- **`instanceof` workarounds.** Calling code branching on concrete
  types to compensate for a broken hierarchy.
- **Not-implemented interfaces.** Interfaces or abstract classes where
  implementors leave methods as `throw new Error("not implemented")`.
- **Over-broad imports.** Modules importing a whole service to use one
  or two methods — a wider dependency than needed.

## Non-issues

- "The one override in `<subclass>` narrows the return type safely and
  is documented. Not flagging."
