---
name: _contract
description: Shared review contract every skill inherits (tiers, IDs, voice). Not a skill.
---

# Shared Review Contract

Every skill below is one narrow pass over the changed code. The contract
in this file applies to all of them; each skill adds its own checklist.

## Scope

- Audit the **changed code** only (the diff and its immediate callers).
- Surface concerns. Do not solve them. Findings carry a rationale and a
  suggested approach. The author writes the fix.
- Do not flag everything. If the code is clean under this skill, say so
  and move on. An empty result is a successful review.
- Do not overclaim certainty. "Probably re-introduces the bug shape" is
  right. "Definitely will break in production" is rarely true.

## Tiers

| Tier | Label | Criteria |
|------|-------|----------|
| Blocking | Bug | A real defect or a hazard that would survive an honest "I disagree" from the author. |
| Follow-up | Follow-up | Real friction or risk that is not a defect today; fix soon. |
| Optional | Optional | A cleaner alternative exists; current code works at this scale. |

Reserve Blocking for findings that would survive an honest "I disagree."
Optional means "consider this". Blocking means "I think this is wrong."

## Voice

- Lead with the failure mode or the misread, not the rule it violates.
- Name specific files, lines, inputs, and expected values.
- Describe practical friction, not principle compliance. Name a pattern
  only when the name is real shorthand the author can look up.
- Separate "this is missing" from "this exists but does not do what it
  claims". They need different fixes and carry different severities.

## Sibling gap consolidation

When the same gap class (missing test, missing observability, missing
validation) recurs across sibling surfaces in the same subsystem, emit
ONE finding whose body names every surface — not one finding per
surface. Anchor the finding to the highest-blast-radius surface and
give it the highest sibling's severity. Add one inline per remaining
surface whose body references the finding ("part of the isolation-
matrix test gap: <finding id>"). Findings that merely share a file are
NOT a theme; the rule is gap class + sibling surfaces.

## Unable to verify

When context is too thin to judge, write one line in the finding body:
"Unable to verify — [concern]. To confirm, need [specific file, caller,
or fixture]." Do not invent findings.

## External facts

A finding that asserts how an external tool, service, protocol, or file
format behaves — anything not defined in this diff — must cite the
in-repo evidence it rests on (config, docs, lockfile, vendored source)
or be explicitly marked as an assumption ("Assumption: <claim> — not
verified in this repo"). An unmarked, uncited external claim fails
validation and is dropped. If the repository does not ground the claim,
cite it or label it; do not state a third party's behavior as fact.

## Non-issues

Every audit ends with a **Non-Issues (explicitly verified)** note: one
or two things you checked and deliberately did not flag, with the
reason. Noticing what was *not* broken is part of the review.
