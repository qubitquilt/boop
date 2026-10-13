# BOOP-213: receiver — per-Job dashboard token mint + verify

## Status

Landed with the tenant-foundation wave (`fe55231`, PR #230). Exit-criterion verification: not recorded.


## Goal

Replace the shared `RUNNER_TOKEN` with a per-Job token derived
from the Job name and a deadline. The receiver mints the token
at `submitJob` time and threads it through the Job template as
`BOOP_DASHBOARD_TOKEN`. The receiver validates it on every
dashboard POST.

This kills the secret-reuse bug from the prior security review.

## Sub-tickets

- 213a: add `MintJobToken(jobName, deadline)` and
  `ValidateJobToken(jobName, token)` in
  `apps/receiver/internal/webhook/dashboard.go`. Token shape:
  `base64url(hmac_sha256(serverSecret, jobName + "|" +
  deadlineUnix)) + "." + deadlineUnix`. The HMAC secret comes
  from `BOOP_JOB_TOKEN_SECRET` (separate from the legacy
  `RUNNER_TOKEN`; rotated independently).
- 213b: in `apps/receiver/internal/webhook/jobbuilder.go`,
  replace `v.DashboardToken: h.cfg.RunnerToken` with
  `v.DashboardToken: mintJobToken(jobName, deadline)`. The
  `deadline` matches the Job's `activeDeadlineSeconds` plus a
  five-minute grace period so the runner can post final
  telemetry after the LLM step ends.
- 213c: rewrite `checkRunnerToken` to `checkJobToken(r,
  jobName)` in `apps/receiver/internal/webhook/dashboard.go`.
  `jobName` comes from the URL path
  (`/api/runs/<jobName>/...`), which already exists.
  Reject with 401 on:
  - missing token,
  - HMAC mismatch,
  - jobName mismatch (token minted for A used against B),
  - deadlineUnix in the past.
- 213d: update the dashboard routes to read the new token
  shape. The old `dashboardToken` field on the Job spec
  becomes a no-op; remove the env-var read for it.
- 213e: update `apps/receiver/internal/webhook/dashboard_test.go`
  with positive + negative cases for each rejection above.

## Files

- `apps/receiver/internal/webhook/dashboard.go`
- `apps/receiver/internal/webhook/jobbuilder.go`
- `apps/receiver/internal/webhook/dashboard_test.go`
- `apps/k8s/base/deployment.yaml` (drop the legacy
  `RUNNER_TOKEN` env; add `BOOP_JOB_TOKEN_SECRET`)

## Exit criterion

A runner POST with the old shared `RUNNER_TOKEN` is rejected
with 401. A runner POST with a token minted for the matching
Job name is accepted. A token minted for Job A used against Job
B is rejected with 401. A token past its deadline is rejected
with 401. After this lands, the receiver fails to boot if
`BOOP_JOB_TOKEN_SECRET` is unset (the legacy `RUNNER_TOKEN`
becomes inert but the boot guard catches a forgotten deploy).

## Depends on

- BOOP-212

## Stack slot

08.