---
name: regex-literals
description: Audits regex literals for greedy/lazy mistakes, missing multiline flags, unbalanced groups, and capture-group misuse.
effort: 1
bucket: correctness
question_kind: behavior
version: "1.0"
---

# Regex Literals

Regex literals are easy to write, hard to read, and silent when wrong.
A regex that "worked in the author's test" can still match nothing,
match too much, or capture the wrong group on production input. Audit
every regex the diff adds or modifies.

## Checklist

- **Greedy `.*` across groups.** `(.*)\((.*)\)` eats across the `(...)`
  boundary. Use `[^)]*` or a lazy `.*?` per intent. Blocking when the
  captured group feeds a parser, dispatcher, or sanitizer.
- **Lazy `.*?` where greedy was intended.** The capture stops at the
  first match when the author wanted the last. Verify against
  representative inputs.
- **Multiline input without the multiline flag** (`re.DOTALL`,
  `[\s\S]`, `m` flag). A `.*` pattern on newline-containing input only
  matches single-line content. Blocking when the regex must span lines.
- **Unescaped or unbalanced `(`/`)`.** The engine errors at runtime —
  or worse, silently captures the wrong group.
- **`re.sub` across newlines.** Audit every substitution pattern for
  unescaped `.` consuming newlines the input can contain.

If an existing test exercises the regex, name the test. Still flag:
one happy-path fixture rarely covers the mishandled boundary.

## Non-issues

- "Checked `<pattern>` against a newline-containing input. Match is
  correct. Not flagging."
- "Captures are anchored on both ends. Not flagging."
