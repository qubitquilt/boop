---
name: conditional-test-absence
description: Audits skips, todo gates, and env-var conditions — a test that does not run is not coverage, and green CI is not the same as coverage.
effort: 1
bucket: correctness
risk_tags: security
question_kind: verification
version: "1.0"
---

# Conditional Test Absence

A test that does not run is not the same as a test that does not
exist. `importorskip`, `skipif`, `it.skip`, `test.todo`,
`if (!hasModule) return`, and env-var gates all let a suite report
green while a code path goes unexercised on this runner.

## Checklist

When the diff touches a test file, scan every skip/gate:

- Report gated paths as **Unverified path** findings — the tier uses
  the normal B/F/O scheme; the category lives in the prose.
- Conditional absence **without a justification comment is Blocking by
  default.** Justified or well-scoped absence is Follow-up. A comment
  naming the dependency as a known optional gate counts.
- Fix shapes: promote the optional dep to a hard requirement; split
  the test (always-on assertions unconditional, optional ones gated
  with a plain comment); or replace with a smoke check that fails
  fast when the dep is missing.

## Non-issues

- "The single `skipif` in `<file>` carries a justification comment and
  a linked ticket. Not flagging."
