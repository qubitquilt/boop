---
name: complexity-hotspots
description: Flags cyclomatic/cognitive complexity and size only where they obscure intent, hide bugs, or make the next change risky.
effort: 2
bucket: pattern
question_kind: maintainability
version: "1.0"
---

# Complexity Hotspots

Flag complexity only when the code obscures intent, hides bugs, or
makes the next change risky — never for its own sake.

## Checklist

- **Cyclomatic complexity > 10** — flag only when the branching makes
  correctness hard to reason about.
- **Nesting beyond 3 levels** where intent becomes unclear; `switch`
  blocks where a new case requires touching multiple places.
- **Cognitive complexity.** Hard to follow even at low CC? Mixed
  abstraction levels in one function, unclear early-return flow,
  recursion without an obvious base case. Ask: could a new team member
  understand this in under a minute?
- **Size.** Functions > 50 lines only when length hides the
  responsibility; files > 300 / classes > 500 lines only when
  unrelated concerns live together.
- Do not speculate about performance without algorithmic evidence.

## Non-issues

- "Reviewed `<fn>` for complexity — sits at 6, branching is
  straightforward. Not flagging."
- "Checked `<file>` length (220 LOC) — single concern. Not flagging."
