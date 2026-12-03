---
name: naming-consistency
description: Flags case-style mixing, domain-term drift, and inconsistent abbreviations within the changed files.
effort: 1
bucket: pattern
question_kind: maintainability
version: "1.0"
---

# Naming Consistency

## Checklist

- Are camelCase and snake_case mixed within the same layer or file?
- Is domain terminology consistent within the changed files? (`user`
  or `account`? `order` or `cart`? Pick one.)
- Are abbreviations used consistently, and only where genuinely
  well-understood (`req`, `res`, `ctx`, `cfg` ✅)?
- Flag a deviation only when the inconsistency is in the same file or
  function **and** creates genuine confusion.

## Non-issues

- "Checked magic-value handling and naming in `<file>` — consistent
  with the module. Not flagging."
