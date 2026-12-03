---
name: doc-accuracy
description: Checks documentation against behavior — README commands and flags exist, config examples match the schema, documented defaults match the code, changelog entries match the changes.
effort: 2
bucket: correctness
question_kind: documentation
version: "1.0"
---

# Documentation Accuracy

The standard: a reader who follows the docs must get the behavior the
code actually has. Documentation that lies is worse than none — the
author of the change made the code and the docs diverge, and every
future reader pays for it. A documented flag the code does not accept,
or a documented default the code does not use, is a correctness-shaped
defect, not a style nit.

## Checklist

- **Commands and flags.** Every CLI command, flag, env var, or make
  target the diff's docs mention — does it exist in the changed code,
  with that exact name and spelling? Trace each one to its definition.
- **Config examples.** Do config snippets in the docs match the real
  schema — keys, types, required-vs-optional? A renamed or removed key
  in code that docs still show silently breaks the copy-paste path.
- **Documented defaults.** Where the docs state a default value or a
  fallback ("defaults to 3", "off by default"), does the code's
  default agree? Trace the documented claim to the constant or branch
  that implements it.
- **Changelog and migration notes.** Do CHANGELOG/upgrade notes claim
  behavior the diff actually delivers — and not claim behavior the
  diff only promises? A changelog entry describing a change that is
  not in the diff misleads release readers.

Only flag mismatches in what the diff documents or what the diff
changes the behavior of. Tone, phrasing, and structure are
`naming-consistency`'s and `clarity-patterns`' job, not this lens's.

## Non-issues

- "Traced the two new CLI flags in `<file>.md` to their definitions.
  Both exist with matching names. Not flagging."
- "The documented default matches the code's fallback constant. Not
  flagging."
