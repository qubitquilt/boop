# BOOP-334: receiver — live delivery smoke for mode=github

## Goal

One re-runnable end-to-end smoke proves the full delivery path —
receiver submit → runner review → GitHub status comment, summary,
and inline — against a real PR, and the artifact proves it
(`mode: "github"`, `deliveredToGithub: true`).

## Background

The 2026-09-17 retro of the last ten review runs found the
delivery path unexercised in practice: all ten runs are
`mode: "local-recorder"` with `deliveredToGithub: false`
(`artifact-writer.ts:753` records `!meta.localMode`). The unit
suite covers the manifest fields (`artifact-writer.test.ts:775`,
"production manifest records mode=github + deliveredToGithub=true")
but no live GitHub post happened in the audit window — the
posting path's last real-world exercise predates the current
summary/reconcile machinery (the artifacts block, the reconciler,
the checklist merge all landed since).

## Scope

1. **Scratch harness**: a script (or make target) that (a)
   creates a scratch repo + PR from a fixture branch, (b) submits
   it through the receiver with `mode=github`, (c) waits for the
   run to finish, (d) asserts on the PR: status comment present,
   summary comment present with the reconciled table, ≥1 inline
   review comment, footer short SHA matches the head.
2. **Manifest assertion**: the run's artifact records
   `mode: "github"`, `deliveredToGithub: true`, and the octokit
   call counts reconcile with what the PR shows.
3. **Teardown**: the scratch repo/PR is deleted on success and
   retained on failure (evidence for debugging).
4. **Scheduling**: the smoke runs on demand first; a weekly
   scheduled run (after BOOP-275's admin surface lands, gate it
   behind a flag) keeps the path from rotting.

## Non-goals

- No change to the delivery code itself (this is a canary, not a
  fix).
- No multi-tenant or RBAC coverage (single scratch tenant).
- No performance assertion (a slow delivery is a different
  ticket).

## Acceptance

- The smoke passes against a real GitHub org/repo: PR shows the
  three surfaces; artifact says `mode: "github"` +
  `deliveredToGithub: true`.
- The smoke is re-runnable with one command and cleans up on
  success.
- A seeded failure (revoked token) fails the smoke loudly with
  the octokit error surfaced in the run log.

## Related

- 2026-09-17 retro of the last ten review runs (this ticket's
  trigger).
- `artifact-writer.ts:753` (the localMode → deliveredToGithub
  gate), `artifact-writer.test.ts:775` (the unit-level manifest
  assertion this extends to live), BOOP-274 (the on-demand POST
  path the smoke exercises).
