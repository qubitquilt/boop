---
name: test-gap-taxonomy
description: Categorizes missing coverage as Missing / Mis-shaped / Weak-boundary, and checks fixtures against the real reported scenario.
effort: 2
bucket: correctness
question_kind: verification
version: "1.0"
---

# Test Gap Taxonomy

Do not write generic "no test for this". Categorize the gap:

| Category | Definition | Default severity |
|----------|------------|------------------|
| **Missing** | No test exists for this code path | Often not blocking alone |
| **Mis-shaped** | A test exists but the fixture does not exercise the failure mode | Blocking — the green check is a lie |
| **Weak-boundary** | A test exists but exercises a boundary far from where the bug fires | Blocking if a regression could ship; else Follow-up |

Mis-shaped is the dangerous one: the test *looks* like coverage.

## Checklist

- **Ticket-faithful fixtures.** When a ticket names a real artifact
  (a payload, a size, an input), the regression test should build that
  artifact — not a synthetic easier version. A fixture that exercises
  the changed code but not the reported scenario is mis-shaped.
- Separate "this test is missing" (write one) from "this test exists
  but does not catch what it claims" (fix it). Different fixes,
  different severities.
- Name the specific lines, inputs, and expected values in each finding.

## Non-issues

- "The fixture matches the reported scenario exactly. Not flagging."
- "The untested branch is unreachable with the new guard. Not
  flagging."
