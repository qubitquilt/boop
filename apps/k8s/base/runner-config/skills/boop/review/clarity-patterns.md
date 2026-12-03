---
name: clarity-patterns
description: Flags boolean-logic tangles, nested ternaries, what-not-why comments, and function signatures that hide meaning from call sites.
effort: 1
bucket: pattern
question_kind: maintainability
version: "1.0"
---

# Clarity Patterns

## Checklist

- **Boolean tangles.** Complex expressions that should break into
  named predicates the reader can parse at a glance.
- **Ternaries.** Fine for simple expression-level choices; nested or
  chained ternaries that require careful parsing are not.
- **Comments.** Code should explain *what*; comments should explain
  *why*. Comments narrating the what are drift.
- **Signatures.** Functions with > 3 parameters where an options
  object would make call sites clearer. Boolean flag parameters where
  `sendEmail(user, true)` hides what `true` means — two explicit
  functions read better.
- Does the function name tell the caller what it returns, or must they
  read the implementation?

## Non-issues

- "Checked the new expressions in `<file>`. Conditions read cleanly.
  Not flagging."
