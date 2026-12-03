---
name: composition-tests
description: Checks that coupled invariants and multi-step pipelines have at least one test exercising the composition, not just the pieces.
effort: 2
bucket: correctness
question_kind: verification
version: "1.0"
---

# Composition Tests

Tests for individual functions verify each piece works. Tests for
compositions verify the pieces work *together*. Per-function tests
cannot catch coupled-invariant violations.

## Checklist

- For every function in the changed code: what does the next caller
  assume about its return value? Is that assumption under test?
- **Coupled invariants.** If `a(plan) + b(plan, x) === 0` is the real
  contract, no unit test of `a` or `b` alone catches a violation.
  Flag compositions that no test exercises.
- **Pipelines.** For every multi-step flow in the diff (parse →
  transform → render, fetch → validate → store): is there at least one
  end-to-end test on realistic input?
- Suggested approach: one test exercising the composition with
  realistic inputs. Unit tests in isolation are not enough.

## Non-issues

- "The pipeline has an integration test on a realistic payload. Not
  flagging."
