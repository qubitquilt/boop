<!--
Guide: docs/agents/pr-discipline.md. Conventional Commit subject,
ticket id in parens when the work belongs to one.
-->

## Summary

<!-- What this PR does and why, in the reviewer's terms. Two to five
     sentences. Name the mechanism, not the file list. -->

## Ticket

<!-- One of:
  - Closes BOOP-NNN — the exit criterion this PR fulfills
  - Part of BOOP-NNN — one slice of a multi-PR ticket
  - None — a commit-sized change with no ticket, per
    docs/agents/ticket-discipline.md
-->

## What changed

<!-- Surfaces touched, and the side of any cross-surface contract
     that had to move with them. Both sides of a contract (Job env
     var, OpenAPI schema, cookie, review header) appear here or the
     PR is not ready. Called out explicitly:
  - Generated files regenerated in this PR: (types.gen, skill index, ...)
  - Migration added: (vN — what it converts)
  - New/rotated secret: (all four places, or "no secret")
-->

## Validation

Ran:

<!-- Exact commands and their outcome. "Tested" without the command
     is not a report. -->

```

```

Not covered:

<!-- What you deliberately did not run and why — cluster
     verification, e2e, the 10-minute receiver suite. Say it rather
     than implying coverage; a reviewer must not reconstruct it. -->

## Notes for review

<!-- Product decisions settled before this diff, with where they
     were settled (ticket, conversation). Review findings this PR
     declines, with reasons. Anything that needs eyes most. -->
