---
name: assertion-intent
description: Reads every test assertion against its name and intent — the canonical move is "this test would still pass if the fix were reverted".
effort: 2
bucket: correctness
question_kind: verification
version: "1.0"
---

# Assertion Intent

The standard: would the author, reading every test one more time before
merging, conclude each assertion proves what the test claims? A test
that passes for the wrong reason is worse than no test — it erodes
trust in green checks.

## Checklist

For every test in the changed code, or every test whose name claims to
cover a changed path:

- **Read the test name.** What failure mode does it claim to test?
- **Read the assertions.** Do they actually fail when that failure mode
  occurs? Trace each assertion to the code it exercises.
- **The canonical move:** mentally revert the fix. If the test still
  passes, it does not protect the regression it claims to. Blocking.
- **Common shapes:** status-code-only assertions where the body carries
  the signal; one-boundary-only checks where the fix touched both;
  duplicate-detection tests whose setup produces zero duplicates either
  way.
- If you cannot reverse-engineer the failure mode, ask what the test
  does *not* test, compare to the function's contract, and flag
  material gaps.

## Non-issues

- "Walked the three new assertions in `<file>.spec.ts`. Each fails
  when the fix is reverted. Not flagging."
- "The fixture uses the reported payload shape. Not flagging."
