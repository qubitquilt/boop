---
name: mixed-responsibilities
description: Flags modules, classes, or functions handling multiple distinct concerns that will change for different reasons.
effort: 2
bucket: pattern
question_kind: maintainability
version: "1.0"
---

# Mixed Responsibilities

## Checklist

- Does one module, class, or function handle multiple distinct
  concerns that could change for different reasons? The signal: if the
  one-sentence description needs "and", it may do too much.
- Only flag when the concerns are already diverging or will likely
  change on their own soon.
- Describe what the code does and what that makes harder — do not name
  the principle it breaks.
- Distinguish "complexity is hiding a bug" (Blocking) from "this will
  slow the next change" (Follow-up) from "nice split, not urgent"
  (Optional).

## Non-issues

- "The module has two concerns, but they always change together in
  practice. Not flagging."
