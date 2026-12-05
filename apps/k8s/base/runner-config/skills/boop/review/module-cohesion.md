---
name: module-cohesion
description: Checks that the functions in a changed file or class relate to one purpose, and watches for growing grab-bag modules.
effort: 1
bucket: pattern
question_kind: maintainability
version: "1.0"
---

# Module Cohesion

## Checklist

- Are the functions in the changed file or class clearly related to
  one purpose?
- A module named `utils` or `helpers` that keeps growing is worth
  noting — it may need organizing as the codebase scales. Flag only
  when the diff adds another unrelated concern to it.
- High afferent coupling (many dependents) matters only when the
  module is also unstable (changes frequently).

## Non-issues

- "The functions in `<file>` all serve the `<X>` concern. Not
  flagging."
