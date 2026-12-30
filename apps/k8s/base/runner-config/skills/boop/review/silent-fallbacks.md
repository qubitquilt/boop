---
name: silent-fallbacks
description: Audits every silent fallback for bug-shape re-introduction — a fallback returning the pre-fix value is the highest-priority finding.
effort: 2
bucket: correctness
risk_tags: security
question_kind: failure
version: "1.0"
---

# Silent Fallbacks

For every silent fallback in the changed code
(`?? defaultValue`, `catch { return old }`, `|| fallback`,
`if (!x) return safeDefault`), ask: **what bug shape does this
re-introduce?**

## Checklist

- A fallback that returns the same value as the pre-fix path under any
  realistic input means the original bug recurs and this path quietly
  hands back the buggy answer. **Blocking by default.**
- Is the fallback's behavior identical to the pre-fix path for some
  realistic input? Trace both paths for the input the original bug was
  about.
- If the fallback is genuinely safe (different inputs, different
  branch, different conditions), say so explicitly and explain why.

This check runs from the code side. The test-side angle (does a test
catch this fallback?) belongs to `test-gap-taxonomy` and
`assertion-intent`.

## Non-issues

- "Audited the `?? 0` fallback in `<fn>`. Distinct from the pre-fix
  output under all realistic inputs. Not flagging."
- "The catch returns a different branch with different data. Not
  flagging."
