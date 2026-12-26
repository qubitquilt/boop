---
name: boop-orchestrator
description: "Orchestrate BoopPr ticket work end to end — read the GitHub board, audit and triage open tickets for drift/gates/dependencies/collisions, dispatch per-ticket worktree sessions (pod opencode server or workstation subagents), sweep PRs and BoopPr review rounds through merge, recover stalled or restart-cut sessions, and keep board statuses honest. Use when asked to check ticket status, kick off ticket work, sweep PRs, triage the board, or resume a stalled wave."
---

# Boop ticket orchestration

Drive the GitHub board (issues in `qubitquilt/boop`, collected on
[project 3 in the qubitquilt organization](https://github.com/orgs/qubitquilt/projects/3))
and the per-ticket worker fleet for this repository. The board is the
source of truth; per-ticket worktree workers are the workforce; the exit
criterion in each ticket body gates done.

## Sources of truth, in order

1. `AGENTS.md` + `docs/agents/` — change-discipline, ticket-discipline,
   handoff-discipline, pr-discipline. Every rule below defers to them.
2. **The GitHub board** via `gh`. The issue body is the contract; the
   project fields carry the state. Project number is `3`, owner
   `qubitquilt`.
3. **GitHub** via `gh` — open PRs, BoopPr review comments, CI state.
   A migrated ticket keeps its old Kaneo id in the project field named
   **Kaneo**; `docs/agents/ticket-map.md` maps old ids to issues.
4. **Host execution runtime**:
   - **Pod** (`/home/opencode/.local/share/opencode/bin/kaneo` exists):
     opencode server session and worktree APIs (`GET /openapi.json`;
     `opencode api <method> <path> [-d '<json>']`; boop project id
     `dbcc922a14b2bc41e2523ede94b81057aa7300e7`).
   - **Workstation** (macOS / local Antigravity): plain `git worktree`
     under `.worktrees/` + subagent dispatch (`invoke_subagent`).

## Environment facts

Detect the host before anything else. If
`/home/opencode/.local/share/opencode/bin/kaneo` exists, this is **pod
mode**. Otherwise this is **workstation mode**. Pod-only rules do not
apply on a workstation, and vice versa.

- `gh` is authenticated (scopes `repo`, `admin:org`, `write:packages`,
  and `project`). Pushing under `.github/workflows/` needs the
  `workflow` scope — if a push is rejected for scope, stop and hand the
  branch to the maintainer. Reading and writing project 3 needs the
  `project` scope; without it, `gh project` commands fail with
  `INSUFFICIENT_SCOPES`.
- Never keep wave state or PR bodies only in `/tmp`. Pod restarts wipe
  `/tmp` and kill in-flight session runs (sessions, messages,
  worktrees, and branches survive on the persistent volume). Define one
  persistent `<scratch-dir>` per wave:
  - **Pod:** `/home/opencode/.local/share/opencode/`
  - **Workstation:** the active conversation's persistent `scratch/`
    directory (passed explicitly as an absolute path in every subagent
    brief).
- **Pod model routing:** API-created sessions must NOT set a `model`
  field (`openrouter/auto` does not resolve for them:
  `provider.no-route`). Omit it so the workspace default chain routes.
  This is separate from explicit operator model constraints on subagent
  calls.
- After a pod restart, re-detect toolchain paths, Postgres availability,
  receiver-test shim, and current worktrees.
- The board's Status field is a single-select: `Todo`, `Next`,
  `In Progress`, `In Review`, `Done`, `Icebox`. Priority is `Urgent`,
  `High`, `Medium`, `Low`, `None`. Area is a multi-select. The field
  and the `status:*` issue label are two copies of one fact; GitHub does
  not keep them in step. Closing an issue sets the field to `Done` but
  leaves the label alone; reopening moves neither. Always move both
  with `set_status`.
- `gh project item-edit` sets `Status` and `Priority` by name
  (`--url`, `--field`, `--value`). `Area` is multi-select and needs the
  GraphQL mutation in
  [docs/agents/ticket-discipline.md](../../../docs/agents/ticket-discipline.md#fields).

## Dispatch mechanics (verified recipes)

### Preflight and idempotency

Before creating anything for a ticket:

1. Read the ticket body, comments, and relations from GitHub. Run a
   **pre-dispatch ticket audit against `origin/main`** (see Triage) — do
   not dispatch stale specs blindly.
2. Read the root `AGENTS.md`, `docs/agents/change-discipline.md`, the
   relevant `docs/development.md` impact row, and each owning surface
   README before writing the brief. Embed the full ticket body and its
   verbatim exit criterion in the brief.
3. Inspect existing board comments, linked PRs, branches, worktrees, and
   sessions. Reuse or recover an existing worker; never dispatch a
   second implementation for the same ticket.
4. Always branch from `origin/main` after `git fetch origin` — never
   assume the root checkout is on `main` or clean, and never touch
   unrelated pre-existing worktrees or uncommitted root files.
5. Verify the worktree is on the intended branch (`git -C <wt> status
-sb`, never detached) before prompting.
6. Update board status with `set_status`: `In Progress` once work is
   actively running, `In Review` once the PR is open (with PR URL
   commented on the issue), `Done` only after merge and exit-criterion
   verification.

```sh
# Status helper — sets Project #3 Status and syncs the status:* label together.
set_status() {
  issue="$1"; status="$2"
  case "$status" in
    "Todo")        label="status:to-do" ;;
    "Next")        label="status:next" ;;
    "In Progress") label="status:in-progress" ;;
    "In Review")   label="status:in-review" ;;
    "Done")        label="status:done" ;;
    "Icebox")      label="status:icebox" ;;
    *) echo "set_status: unknown status '$status'" >&2; return 2 ;;
  esac
  gh project item-edit 3 --owner qubitquilt \
    --url "https://github.com/qubitquilt/boop/issues/$issue" \
    --field "Status" --value "$status" || return 1
  gh api "repos/qubitquilt/boop/issues/$issue" --method PATCH --input - <<EOF
{"labels": $(gh api "repos/qubitquilt/boop/issues/$issue" \
  --jq "[.labels[].name | select(startswith(\"status:\")|not)] + [\"$label\"]")}
EOF
}
```

Branch names are `boop-<NNN>-<slug>` (or `feat/<NNN>-<slug>`,
`fix/<NNN>-<slug>`); one worktree and one worker per ticket.

### Workstation dispatch

Preferred when running locally (macOS / Antigravity):

```sh
git fetch origin
git worktree add -b boop-<NNN>-<slug> .worktrees/<NNN>-<slug> origin/main
git -C .worktrees/<NNN>-<slug> branch --unset-upstream
git -C .worktrees/<NNN>-<slug> status -sb
```

- Dispatch one `invoke_subagent` per ticket with a distinct Role (e.g.,
  `Receiver Cutover Engineer (#1036)`), the absolute worktree path, and
  the absolute `<scratch-dir>` path.
- **Centralize `gh` PR/board calls for parallel waves:** when running
  multiple subagents in parallel, do **not** have subagents run
  unsandboxed `gh pr create` or `gh api` calls (interactive permission
  prompts can time out in parallel). Have each subagent validate,
  commit, `git push -u origin <branch>`, write its PR body to
  `<scratch-dir>/pr-<NNN>.md`, and report back. The orchestrator then
  opens the PRs (`gh pr create --body-file <scratch-dir>/pr-<NNN>.md`)
  and runs `set_status <NNN> "In Review"` centrally.
- Wait reactively for subagent completion notifications; do not poll in
  a loop.

### Pod dispatch

Perform `branch → worktree → switch → verify → session → prompt`
serially per ticket (the worktree endpoint is not idempotent and a retry
can return a suffixed directory). If an API call times out or its
response is ambiguous, list existing worktrees and sessions and
reconcile before any retry or prompt — never retry blindly or prompt a
suffixed duplicate.

```sh
# 1. Branch — must pre-exist; unset upstream so it doesn't track main
git branch <branch> origin/main && git branch --unset-upstream <branch>

# 2. Worktree — name it after the branch so directory and branch align
opencode api post /api/worktree -d '{"projectID":"dbcc…","from":"<repo path>","name":"<branch>","branch":"<branch>"}'
git -C <worktree> switch <branch>           # server leaves worktrees detached

# 3. Session rooted in the worktree (omit model)
opencode api post /api/session -d '{"title":"#NNN <slug>","location":{"directory":"<worktree>"}}'

# 4. Brief — write to a file, wrap as JSON (never inline-escape long text)
jq -cn --rawfile t <brief.md> '{text: $t}' > /tmp/opencode/body.json
opencode api post /api/session/<id>/prompt -d "$(cat /tmp/opencode/body.json)"

# 5. Link on the board
gh issue comment <N> -R qubitquilt/boop \
  --body "Session <id> is implementing this in <worktree>"
set_status <N> "In Progress"
```

Verify liveness from the newest message and worktree diff before setting
`In Progress`. Server worktree endpoints are create/list/refresh only —
removal is plain `git worktree remove` (see Landing).

### The brief

A worker may not have `gh` auth — embed the ticket verbatim from
`gh issue view <N> -R qubitquilt/boop`. Every brief must include:

- **Read order:** `AGENTS.md` → `docs/agents/change-discipline.md` →
  ticket body → owning surface READMEs → `docs/development.md` impact
  row.
- **Scope & non-goals:** exact worktree path, branch name, ticket body,
  verbatim exit criterion, and explicit boundaries with sibling tickets
  in the same wave. Remind the worker that older ticket line references
  are pointers, not gospel.
- **Guardrails:** follow `AGENTS.md` and
  [docs/agents/change-discipline.md](../../../docs/agents/change-discipline.md)
  as the canonical rules for product decisions (stop and ask, never
  decide in a diff), generated files (never hand-edit; regenerate in the
  same commit), additive-only migrations, secrets, and cluster
  boundaries (`apps/k8s/overlays/pugquilt/`, `homelab-infra`, live
  `pugquilt`). Add any wave-specific codebase invariants (such as shared
  column lists or new store helpers) directly in the per-wave brief.
- **Toolchain & validation rules:**
  - Run only the focused checks the change needs (per
    `docs/agents/change-discipline.md`).
  - For `apps/runner` tests: always set `GIT_TERMINAL_PROMPT=0` and
    **never** set `GIT_CONFIG_GLOBAL=/dev/null`.
  - For markdown edits: run `pnpm format:docs:check`.
  - For edits under `docs/` (or code changes that touch routes, env
    vars, or artifact fields documented in `docs/`): run
    `bash .github/scripts/ci-docs-claims-guard.sh` (note: this script
    scans `docs/`, not `.opencode/`).
  - For macOS Python 3.9 helper scripts: do not put backslashes inside
    `{...}` in f-strings.
- **Landing & reporting contract:** Conventional Commits with `(#NNN)`,
  `git push -u origin <branch>`, PR body following
  `.github/PULL_REQUEST_TEMPLATE.md` (written to
  `<scratch-dir>/pr-<NNN>.md` in parallel workstation waves), and a
  report listing surfaces touched, exact validation run + results, and
  what did **not** run.

### Receiver database test serialization

Database-backed receiver tests (`BOOP_TEST_DATABASE_URL`) share one
Postgres instance. Never let two workers run DB-backed `go test` against
the same Postgres instance concurrently, and never count a skipped or
missing-DB test as a pass.

#### Workstation Postgres

- Follow the dedicated test-Postgres recipe in
  [apps/receiver/README.md](../../../apps/receiver/README.md) (non-dev
  port `5433`, never the dev database on `5432`, because `pgtest`
  creates and drops template databases).
- Parallel subagents may run `go vet`, `go build`, and non-DB unit tests
  concurrently, but **DB-backed `go test -race` runs must be
  serialized** across worktrees (either schedule one receiver-DB
  subagent at a time, or have the orchestrator run the DB-backed test
  pass serially after edits finish).

#### Pod shared lock shim

On the pod, all sessions sharing a Postgres instance use the
checked-in `receiver-test` shim (`tools/receiver-test` in the
repository, symlinked at the repository root; #1014). There is no
externally owned wrapper and no shared registry to maintain: the
shim resolves the repository from its own location, takes one
absolute lock file for every checkout on the host
(`boop-receiver-test-<uid>.lock` in the system temp directory,
overridable with `BOOP_RECEIVER_TEST_LOCK_FILE`), and holds it with a
process-held flock for the whole child run. See
[apps/receiver/README.md](../../../apps/receiver/README.md#shared-database-test-scheduling-boop-487)
for the full scheduling protocol. A live holder or waiter is a live
`receiver-test` process whose command and working directory match
the dispatch; there is no registration step and no unconfirmed-launch
state to reconcile.

Include this block in pod receiver briefs (pass the repository path
directly; agent shells start fresh per call, so the `PATH` export
belongs in the same shell invocation as the test command):

```text
RECEIVER DATABASE TEST SCHEDULING:
export PATH="<repository root>/tools:$PATH"
Wrap EVERY database-backed receiver test command (focused `go test -run`,
package tests, and `make -C apps/receiver test`):
receiver-test <command> <args...>
Do not run an unlocked retry or start another Postgres instance.
While queued, continue edits or non-DB checks (`go vet`). Waiting for
the lock is not a stall. Report queue wait and execution time from
`RECEIVER_TEST_RESULT` (schema_version 1; non-null `wrapper_error`
always means incomplete validation even if `child_exit_code` is 0).
An unreachable `BOOP_TEST_DATABASE_URL` exits 125 before the child
runs, with the endpoint named in `database_unreachable`.
```

### Receiver lock wrapper output

This is the contract for the checked-in `tools/receiver-test` shim
(referenced by
[apps/receiver/README.md](../../../apps/receiver/README.md#shared-database-test-scheduling-boop-487)).
Preserve child output, then emit one trailing newline-terminated line
starting with `RECEIVER_TEST_RESULT ` followed by a JSON object with:

- `schema_version`: integer `1` (reject other versions or missing
  fields).
- `queue_wait_seconds`: nonnegative monotonic seconds from lock request
  to acquisition (or failure), or `null` if no request began.
- `execution_seconds`: nonnegative monotonic seconds from child start to
  termination, or `null` if no child started.
- `child_exit_code`: integer status for a normally exited child, else
  `null`.
- `child_signal`: positive integer signal number for a signalled child,
  else `null` (never set both `child_exit_code` and `child_signal`).
- `wrapper_error`: `null` only on wrapper success; otherwise a sanitized
  error string without DSNs or secrets.
- `database_unreachable`: `null` except when the preflight connects
  and fails, where it holds the endpoint that could not be reached
  (`host:port`, or a unix-socket path; never userinfo). A DSN parse
  failure leaves it `null` while `wrapper_error` is set.

Without a wrapper error, exit with `child_exit_code` or
`128 + child_signal`. On a wrapper failure, exit `125` and set
`wrapper_error` regardless of child status, so an environment failure
cannot read as a child exit code of `1`. A non-null `wrapper_error`
or missing result line always means incomplete validation.

The preflight runs before the lock is requested and before the child
starts: when `BOOP_TEST_DATABASE_URL` is set, the shim connects to
its endpoint and, on failure, reports `wrapper_error` naming that
endpoint (the same value as `database_unreachable`), leaves
`queue_wait_seconds` and `execution_seconds` null, and never runs the
child. When the variable is unset the preflight is skipped and the
shim notes that on stderr (`database preflight skipped`), so a
skipped preflight never reads like a passed one; non-database
commands and the conformance probe below run unchanged.

Before pod dispatch, run this conformance probe serially under the
orchestrator's session, passing the shim's absolute path:

```sh
python3 - <absolute path to tools/receiver-test> <<'PY'
import json, subprocess, sys
wrapper = sys.argv[1]
cases = [(f'import sys; sys.stdout.write("probe"); sys.exit({c})', c, None) for c in (0, 7, 130)]
cases.append(('import os, signal; signal.signal(signal.SIGINT, signal.SIG_DFL); os.kill(os.getpid(), signal.SIGINT)', None, 2))
for src, code, sig in cases + [(None, None, None)]:
    child = [sys.executable, '-c', src] if src else ['/dev/null/not-executable']
    res = subprocess.run([wrapper, *child], capture_output=True, text=True)
    lines = res.stdout.splitlines()
    reports = [l.removeprefix('RECEIVER_TEST_RESULT ') for l in lines if l.startswith('RECEIVER_TEST_RESULT ')]
    assert len(reports) == 1 and res.stdout.endswith('\n'), res.stdout
    rep = json.loads(reports[0])
    assert type(rep['schema_version']) is int and rep['schema_version'] == 1
    assert rep['child_exit_code'] == code and rep['child_signal'] == sig
    assert type(rep['queue_wait_seconds']) in (int, float) and rep['queue_wait_seconds'] >= 0
    if src:
        assert type(rep['execution_seconds']) in (int, float) and rep['execution_seconds'] >= 0
        assert rep['wrapper_error'] is None
        if code is not None:
            assert 'probe' in lines
        assert res.returncode == (code if sig is None else 128 + sig)
    else:
        assert rep['execution_seconds'] is None and res.returncode == 125
        assert isinstance(rep['wrapper_error'], str) and rep['wrapper_error']
    print('PASS: wrapper output conformance')
PY
```

A dead-database probe belongs with it: point
`BOOP_TEST_DATABASE_URL` at a closed port with a credential-bearing
DSN, run any harmless child through the shim, and assert a non-zero
(`125`) exit, no child side effect, the closed `host:port` in
`database_unreachable`, and no credential anywhere in stdout or
stderr.

## The loop

### 1. Check

```sh
gh project item-list 3 --owner qubitquilt --limit 500 \
  --query "status:Todo" --format json \
  --jq '.items[] | "\(.content.number)\t\(.title)"'
gh project item-list 3 --owner qubitquilt --limit 500 \
  --query 'status:"In Progress"' --format json \
  --jq '.items[] | "\(.content.number)\t\(.title)"'
gh pr list -R qubitquilt/boop --state open --json number,headRefName,statusCheckRollup
```

In pod mode, also check `opencode api get /api/session`.

Scan the **project field**, not the `status:*` label (`--query` filters
on the field directly; negation like `--query "-status:Done
-status:Icebox"` lists everything still open). Check parent/sub-issue
relationships with `gh api repos/qubitquilt/boop/issues/<N>/sub_issues`
and triage parents rather than fragments.

### 2. Triage & Pre-Dispatch Ticket Audit

For each candidate ticket or wave, in order:

1. **Decision gates:** are any `gate/decision` sections or ADRs
   unsettled? Route product decisions to the maintainer before writing
   code — never into a diff.
2. **Code-verified dependencies:** verify prerequisites in `origin/main`
   code/PRs, not from issue titles or old comments.
3. **Pre-dispatch ticket audit against `origin/main`:** for tickets older
   than a few days (or after major merges), verify exit criteria against
   current `origin/main`:
   - Check current migration version, recently refactored helpers, and
     whether prerequisites already landed.
   - Check for internal contradictions or unsafe unconditional deletions
     of code that must stay flag-gated while a rollout flag defaults
     off.
   - Check auth/route boundaries (admin `/api/admin/*` vs tenant
     `/api/tenants/{slug}/*`, host-only session cookies).
   - Update the GitHub issue body (`gh issue edit --body-file ...`,
     preserving any `<sub>Task: ...</sub>` footer) before briefing
     workers so every worker builds from accurate, non-overlapping
     boundaries.
4. **Surface collisions:** tickets touching the same shared contract
   file (e.g., `apps/api/openapi.yaml`, `migrations.go`,
   `flagkeys_gen.go`) run serially, not in parallel.

### 3. Dispatch

Follow **Workstation dispatch** or **Pod dispatch** above. Never
dispatch a second implementation for a ticket that already has an active
worker or open PR.

### 4. Sweep

- **Liveness (Pod):** judge by message timestamps and worktree diff, not
  lagging cost/outcome fields. Fetch messages to a file first
  (newest-first, 50/page: `.data[0]` is latest):

  ```sh
  opencode api get /api/session/<id>/message > /tmp/opencode/msg.json 2>/dev/null
  jq -r '.data[0] | [.type, (.time.created // 0)] | @tsv' /tmp/opencode/msg.json
  jq -r '[.data[] | select(.type=="assistant") | .content[]? |
          select(.type=="text") | .text] | .[0]' /tmp/opencode/msg.json
  ```

  Before resuming a stalled or restart-cut pod session, inspect live
  `receiver-test` processes (shim path, command, working directory, and
  child processes): a live holder or waiter is not idle, and the lock
  releases when its holder exits, so there is no reservation to remove.
  For frozen timestamps with uncommitted work (and confirmed no live DB
  test), resume the same session rather than re-dispatching blind.

- **Review rounds & CI triage:**
  - **Never post `@BoopPr review` unprompted.** Check existing reviews
    and comments first; ask the maintainer before triggering a
    re-review.
  - Inspect all three PR feedback surfaces:
    ```sh
    gh api repos/qubitquilt/boop/pulls/<n>/reviews --jq '.[] | {user: .user.login, state, body}'
    gh api repos/qubitquilt/boop/pulls/<n>/comments --jq '.[] | {path, line, body}'
    gh api repos/qubitquilt/boop/issues/<n>/comments --jq '.[] | {user: .user.login, body}'
    ```
    BoopPr often posts `COMMENTED` reviews with empty review bodies
    while carrying blocking inline comments.
  - Classify every finding as **fix** or **decline** with evidence
    before routing a numbered list to the owning worker. Findings that
    flag deliberate behavior become follow-up tickets or board comments
    — never silent diffs or unrecorded declines.
  - **Transient failures vs code blockers:**
    - If a BoopPr run fails transiently on OpenRouter/narrator (e.g.,
      `NarratorParseError` or empty lens assistant text) with 0 code
      findings, report it clearly as a transient reviewer failure rather
      than modifying good code. A crashed or incomplete review round is
      not a clean pass.
    - If a self-hosted ARC CI job fails on a transient network blip
      (`proxy.golang.org` or `gcr.io` connection reset), rerun only the
      failed job (`gh run rerun <run-id> --failed`) rather than pushing
      empty commits.
  - Merge-ready = CI green (`gh pr view <n> --json statusCheckRollup`),
    a completed review (or explicit maintainer sign-off after a
    transient reviewer failure), no unresolved blocking findings, and no
    `CHANGES_REQUESTED` verdict.

- **Landing:** merge happens on the maintainer's word (never merge
  without approval). After merge:
  1. Verify the change landed on `origin/main` (`git fetch origin &&
git grep <symbol> origin/main -- <paths>`) and verify the ticket's
     exit criterion.
  2. If live/cluster evidence is still required, keep the ticket in
     `In Review` with the remaining evidence and owner named.
  3. Otherwise, close the issue with a closeout comment (PR #, merge
     SHA, exact checks run + results, what did NOT run) and run
     `set_status <N> "Done"` so both Project #3 and `status:done` match.
  4. Inspect `git worktree list` and `git -C <ticket-worktree> status
--short`; remove **only** the verified, clean ticket worktree and
     local branch (`git worktree remove <wt> && git branch -D <branch>`)
     and delete the remote branch if it wasn't auto-deleted. Never
     force-remove unrelated or dirty worktrees.

### 5. Keep the board honest

Close superseded tickets with an evidence comment (code line or landed
PR). Sub-issue fragments close with their parent. Never delete tickets.
Always pair closing an issue with `set_status <N> "Done"` so the
project field and `status:*` label agree.

## Hard rules

- One worktree per ticket, branched from `origin/main`; audit tickets
  for drift and check surface collisions before parallel dispatch.
- Product decisions are settled with the maintainer before code —
  workers stop and ask; the orchestrator routes.
- Never post `@BoopPr review` unprompted; never merge without maintainer
  approval.
- Follow
  [docs/agents/change-discipline.md](../../../docs/agents/change-discipline.md)
  for generated files, additive migrations, secrets, and cluster
  boundaries (`pugquilt`, `homelab-infra`).
- Never keep wave state only in `/tmp`; never write `~/.config`.
- Report what ran and what did not — every time, on the board too.
