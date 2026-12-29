# mode=github live delivery smoke (#1127 harness, #875 canary)

One re-runnable smoke proves the full delivery path against a real GitHub
PR: receiver webhook → runner Job → GitHub status comment, summary
comment, and inline comment, with the run artifact in `mode: "github"`.

Maintainer decisions (2026-12-27, recorded on
[qubitquilt/boop#1127](https://github.com/qubitquilt/boop/issues/1127) and
[#875](https://github.com/qubitquilt/boop/issues/875)):

1. The harness creates a private scratch repo in the `qubitquilt` org
   (`boop-smoke-scratch`) via the API, opens a fixture PR from a known file
   change, and uses one dedicated scratch tenant (the org tenant the
   installation resolves to).
2. The existing BoopPr GitHub App is installed on the org by the
   maintainer with `repository_selection: "all"` (installation
   `149974124`), so new scratch repos are covered automatically and the
   delete-and-recreate cycle needs no manual reinstall. Tokens come from
   named GitHub Actions secrets; the revoked-token drill seeds an invalid
   token value only.
3. #1127 runs on demand; #875 runs daily at 06:00 UTC.
4. Teardown: success deletes the scratch PR/repo; failure **retains**
   repo+PR for debugging, linked in the failure ticket. (This amends the
   #1127 exit-criterion wording; the Scope text governs.)
5. Nightly dedupe: exactly one ticket per broken UTC night, keyed by a
   `canary-night-<date>` marker in the title. An earlier still-open
   ticket does not block a new night's ticket. A green night posts a
   recovery comment on the latest open canary ticket; nothing
   auto-closes.
6. No receiver/runner delivery-code changes: opening the fixture PR in an
   App-covered repo is the submission path.

## Run it

Modes are exclusive (at most one mode flag) and unknown arguments fail
fast with usage — a typo can never fall through to a mutating live run.
The nightly date accepts `--nightly DATE` or `--nightly=DATE`.

```sh
# on demand (local: falls back to `gh auth token` from one of
# /usr/local/bin/gh, /opt/homebrew/bin/gh, or /usr/bin/gh)
node tools/github-smoke/smoke.mjs

# offline plan check (no network, no mutation)
node tools/github-smoke/smoke.mjs --dry-run

# precondition check only (token + App installation), no mutation
node tools/github-smoke/smoke.mjs --preflight-only

# seeded revoked-token drill: must fail loudly with the API error surfaced
node tools/github-smoke/smoke.mjs --seed-invalid-token

# unit tests for the assertion logic
node --test tools/github-smoke/smoke.test.mjs
```

Exit codes: `0` pass, `1` assertion/harness failure, `2` precondition
blocker (missing token, App not installed as all-repos, public scratch
repo). A blocker prints the exact maintainer action; the harness never
invents tokens or installations.

## What it asserts

Polls the fixture PR until the review lands (35 min budget, matching the
30 min first-review Job deadline plus posting grace), then checks:

- the review Job completes (status checklist reaches cleanup);
- the summary comment lands and its `boop-head-sha` footer equals the PR
  head SHA;
- the artifact is `mode: "github"` with `deliveredToGithub: true`;
- the summary is not a degraded placeholder template (partial-failure,
  mechanical-gate, or clean-placeholder bodies from `placeholderNarrate`);
- the status comment tracks this head SHA;
- at least one inline bot review comment, reconciled with the checklist's
  posted count.

The strict artifact check reads `artifact.manifest.json` through the
platform-admin API when `BOOP_SMOKE_ADMIN_SESSION_COOKIE` is supplied.
Session JWTs live 24 h (see `SessionJWTTTL`), so that cookie is a
manual-run aid only, never a durable CI secret. Without it the
mode=github assertion is proven by delivery: bot summary/inlines visible
on GitHub cannot exist in local-recorder mode, whose posts land on disk
only (`deliveredToGithub = !localMode` in
`apps/runner/scripts/artifact-writer.ts`). The octokit-count
reconciliation likewise runs against PR-visible objects (checklist
posted count vs. actual bot inline comments, footer review id vs.
status comment).

## Environment

| Variable                          | Default                                                    | Meaning                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BOOP_SMOKE_GH_TOKEN`             | `gh auth token`                                            | Token with org repo-create + PR write + org-installations read + repo delete. Classic scopes: `repo`, `admin:org`, `delete_repo` (the 2026-12-27 live run got HTTP 403 on teardown without `delete_repo` despite `admin: true` on the repo). Fine-grained tokens send no classic scope header and pass the preflight scope check. In Actions: the `BOOP_SMOKE_GH_TOKEN` secret. |
| `GH_TOKEN` / `GITHUB_TOKEN`       | unset                                                      | Fallback token env vars when `BOOP_SMOKE_GH_TOKEN` is unset, in that order, before probing `gh`.                                                                                                                                                                                                                                                                                |
| (local `gh` fallback)             | `/usr/local/bin/gh`, `/opt/homebrew/bin/gh`, `/usr/bin/gh` | The `gh` binary must be executable at one of these three absolute paths for `gh auth token` to supply the token; a non-executable file at an earlier path cannot shadow a working binary later in the list, and a `gh` elsewhere on `PATH` is not probed.                                                                                                                       |
| `BOOP_SMOKE_ORG`                  | `qubitquilt`                                               | Org that owns the scratch repo.                                                                                                                                                                                                                                                                                                                                                 |
| `BOOP_SMOKE_REPO`                 | `boop-smoke-scratch`                                       | Scratch repo name.                                                                                                                                                                                                                                                                                                                                                              |
| `BOOP_SMOKE_APP_SLUG`             | `booppr`                                                   | GitHub App slug expected to cover the scratch repo.                                                                                                                                                                                                                                                                                                                             |
| `BOOP_SMOKE_TICKET_REPO`          | `qubitquilt/boop`                                          | Repo receiving nightly failure tickets.                                                                                                                                                                                                                                                                                                                                         |
| `BOOP_SMOKE_RECEIVER_URL`         | `https://api.booppr.com`                                   | Receiver base for the optional strict manifest fetch.                                                                                                                                                                                                                                                                                                                           |
| `BOOP_SMOKE_ADMIN_SESSION_COOKIE` | unset                                                      | Optional platform-admin session for the strict manifest fetch.                                                                                                                                                                                                                                                                                                                  |
| `BOOP_SMOKE_TIMEOUT_SECS`         | `2100`                                                     | Poll budget for the review to land.                                                                                                                                                                                                                                                                                                                                             |
| `BOOP_SMOKE_POLL_SECS`            | `30`                                                       | Poll interval.                                                                                                                                                                                                                                                                                                                                                                  |
| `BOOP_SMOKE_SUMMARY_GRACE_SECS`   | `180`                                                      | Grace after the summary appears for inlines to land.                                                                                                                                                                                                                                                                                                                            |

The nightly workflow (`.github/workflows/canary.yaml`) runs
`smoke.mjs --nightly <UTC date>` at 06:00 UTC daily and on manual
dispatch. On failure it opens the deduped ticket described above with the
workflow run link, review run id, and retained PR; on success after a
broken night it posts the recovery comment.

## Known limits

- The fixture's inline assertion depends on the review model flagging the
  seeded `eval()` call. A model that returns zero findings fails the
  inline assertion loudly (by design: that is a delivery-quality signal,
  and the retained PR shows exactly what was posted).
- A scratch tenant row is onboarded asynchronously by the receiver
  (installation sync / poller). Reviews against a not-yet-ready repo run
  via the legacy clone path, so the smoke does not depend on onboarding
  having finished.
