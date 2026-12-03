---
name: conditional-dispatch
description: Flags if/else or switch dispatch on type/string where adding a case requires editing this block plus other files.
effort: 1
bucket: pattern
question_kind: maintainability
version: "1.0"
---

# Conditional Dispatch

## Checklist

- Are there `if/else` or `switch` blocks selecting behavior by type or
  string? Does adding a new case require editing this block **plus**
  other files?
- Describe the change cost concretely: "adding X requires touching
  files A, B, and C" — not the pattern name.
- Suggest a lookup-map or registry approach only when the list is
  likely to grow. A single-case, unlikely-to-grow conditional is not a
  finding.

## Non-issues

- "Checked the dispatch in `<fn>`. Adding a new method is a 2-line
  change. Not flagging."
