---
name: coupled-invariants
description: Finds invariants that span functions or modules — no single function verifies them and no test asserts them.
effort: 2
bucket: correctness
risk_tags: security
question_kind: verification
version: "1.0"
---

# Coupled Invariants

Find invariants that no single function verifies. If you can state the
invariant in one sentence and no test asserts it, that is a finding.

## Checklist

- **Producer/consumer pairs.** Function A returns X; function B
  consumes X and returns Y. Is there an invariant (`Y === 0` when
  `X === 0`)? No function asserts it, no test covers it → flag. Tier by
  how likely the invariant is to break under realistic change.
- **Split computations.** Two modules each compute their own value that
  should sum (or otherwise relate) to a known total. No shared constant,
  no assertion → flag.
- **Derived cache keys.** A cache returns a value whose key depends on a
  derived field. If the derived field changes silently, the cache serves
  stale data → flag.
- **Cross-module offsets and scaling factors.** Physical or layout
  relationships maintained by author memory rather than code.

## Non-issues

- "The A/B invariant is asserted in `<test name>`. Not flagging."
- "Both halves of the offset live in one shared constant. Not flagging."
