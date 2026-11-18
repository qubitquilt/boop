---
name: boop-orchestrator
description: "Orchestrate BoopPr ticket work end to end — read the GitHub board, triage open tickets for gates/dependencies/collisions, dispatch per-ticket worktree sessions through the opencode server API, sweep PRs and BoopPr review rounds through merge, recover stalled or restart-cut sessions, and keep board statuses honest. Use when asked to check ticket status, kick off ticket work, sweep PRs, triage the board, or resume a stalled wave."
---

# Boop ticket orchestration

Drive the GitHub board (issues in `qubitquilt/boop`, collected on
[project 3 in the qubitquilt organization](https://github.com/orgs/qubitquilt/projects/3))
and the per-ticket session fleet for this repository. The board is the
source of truth; sessions are the workforce; the exit criterion in each
ticket body gates done.

## Sources of truth, in order

1. `AGENTS.md` + `docs/agents/` — change-discipline, ticket-discipline,
   handoff-discipline, pr-discipline. Every rule below defers to them.
2. **The GitHub board** via `gh`. The issue body is the contract; the
   project fields carry the state. Project number is `3`, owner
   `qubitquilt`.
3. **GitHub** via `gh` — open PRs, BoopPr review comments, CI state.
   A migrated ticket keeps its old Kaneo id in the project field named
   **Kaneo**; `docs/agents/ticket-map.md` maps old ids to issues.
4. **The opencode server** — session and worktree APIs. Discover shapes
   at `GET /openapi.json`; call through `opencode api <method> <path>
[-d '<json>']`. Find the project id with `opencode api get
/api/project` (boop: `dbcc922a14b2bc41e2523ede94b81057aa7300e7`).

## Environment facts

Detect the host before anything else. If
`/home/opencode/.local/share/opencode/bin/kaneo` exists, this is the
boop pod. Otherwise this is a workstation. The pod-only facts below do
not apply on a workstation.

- `gh` is authenticated (env `GH_TOKEN`, scopes `repo`, `admin:org`,
  `write:packages`). Pushing under `.github/workflows/` needs the
  `workflow` scope — if a push is rejected for scope, stop and hand
  the branch to the maintainer. Reading and writing project 3 needs
  the `project` scope; without it, `gh project` commands fail with an
  `INSUFFICIENT_SCOPES` error.
- Pod restarts wipe `/tmp` and kill in-flight session runs. Sessions,
  messages, worktrees, and branches survive (persistent volume); the
  run does not. Never keep wave state only in `/tmp` — persist a state
  file under `/home/opencode/.local/share/opencode/` (e.g.
  `wave-state-<date>.json`). On a workstation the same rule holds:
  keep orchestrator state in a directory that survives the session,
  never in a temp dir.
- API-created sessions must NOT set a `model` field (`openrouter/auto`
  does not resolve for them: `provider.no-route`). Omit it; the
  workspace default chain routes, then read the routed model from the
  session messages. This is separate from subagent calls: honor an
  explicit operator model constraint for `subagent` tool calls, resolve
  the requested model through model discovery, and pass that exact model
  only to the subagent call. Do not transfer a subagent constraint to
  API-created implementation sessions.
- After a pod restart, re-detect toolchain paths, Postgres availability,
  queue wrapper, and current worktrees. `/tmp` is disposable; never copy
  a previous wave's temporary paths or assume its processes survived.
- The board's Status field is a single-select: `Todo`, `Next`,
  `In Progress`, `In Review`, `Done`, `Icebox`. Priority is
  `Urgent`, `High`, `Medium`, `Low`, `None`. Area is a multi-select.
  The field and the `status:*` issue label are two copies of one
  fact; GitHub does not keep them in step. Closing an issue sets the
  field to `Done` but leaves the label alone; reopening it moves
  neither. Move both with `set_status` (see Dispatch mechanics).
- `gh project item-edit` sets `Status` and `Priority` by name. It
  cannot set the multi-select `Area` field and does not list it by
  name; `Area` needs the GraphQL mutation in
  [docs/agents/ticket-discipline.md](../../../docs/agents/ticket-discipline.md#fields).
  `gh project item-add` adds an issue to the board without setting
  any field.

## Dispatch mechanics (verified recipes)

### Preflight and idempotency

Before creating anything for a ticket:

1. Read the ticket body and its relations from the issue. Check gates
   and dependencies against landed code/PR state, not titles. Read the root
   `AGENTS.md`, `docs/agents/change-discipline.md`, the relevant
   `docs/development.md` impact row, and each owning surface README before
   writing the brief. The brief must carry the full ticket body and its
   verbatim exit criterion.
2. Inspect the ticket's existing board comments, linked PRs, branches,
   worktrees, and sessions. Reuse/recover an existing ticket session;
   never dispatch a second implementation for the same ticket.
3. Perform branch → worktree → switch → verify → session → prompt in that
   order for one ticket. Do not parallelize create calls for one ticket:
   the worktree endpoint is not idempotent and a retry can return a
   suffixed directory. If an API call times out or its response is
   ambiguous, inspect the server/session/worktree state before retrying.
   Persist each returned branch, exact worktree path, and session id as
   soon as it is known.
4. Before prompting, assert that the returned worktree is the intended
   one, `git status -sb` names the expected branch (not detached), and
   there are no unexpected changes. If the endpoint returned a suffixed
   path or another session already exists, stop and reconcile; do not
   prompt either worktree blindly.
5. After the prompt, verify liveness from the newest message and the
   worktree diff. Only then set the board Status to `In Progress`.
   Once a PR is open, move it to `In Review` and record the PR URL on
   the issue. Every move goes through `set_status`, which updates the
   field and the label together.

```sh
# 0. The status helper — define it once per session.
#    set_status <issue-number> "<Status option>"
#    Sets the project Status field and rewrites the status label to
#    match, in one call each. One argument, so the two cannot disagree.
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

# 1. Branch — must pre-exist; unset upstream so the branch doesn't track main
git branch <branch> origin/main && git branch --unset-upstream <branch>

# 2. Worktree — name it after the branch so directory and branch align
opencode api post /api/worktree -d '{"projectID":"dbcc…","from":"<repo path>","name":"<branch>","branch":"<branch>"}'
git -C <worktree> switch <branch>           # server leaves worktrees detached

# 3. Session rooted in the worktree (omit model)
opencode api post /api/session -d '{"title":"#NNN <slug>","location":{"directory":"<worktree>"}}'

# 4. Brief — write it to a file, wrap as JSON (never inline-escape long text)
jq -cn --rawfile t <brief.md> '{text: $t}' > /tmp/opencode/body.json
opencode api post /api/session/<id>/prompt -d "$(cat /tmp/opencode/body.json)"

# 5. Link on the board
gh issue comment <N> -R qubitquilt/boop \
  --body "Session <id> is implementing this in <worktree>"
set_status <N> "In Progress"
```

`set_status` is the helper from
[docs/agents/ticket-discipline.md](../../../docs/agents/ticket-discipline.md#fields):
it sets the project Status field and swaps the `status:*` label in one
step. Use it for every status change — setting the field alone leaves
the label stale, and a stale label hides the ticket from anyone
scanning the issue list.

Branch names are `boop-<NNN>-<slug>` where NNN is the issue number;
one worktree and one session per ticket. Server worktree endpoints are
create/list/refresh only — removal is plain git (see Landing).

### The brief

The session may not have `gh` auth — embed the ticket verbatim from
`gh issue view <N> -R qubitquilt/boop`; a link alone is useless to it.
The brief
carries: read order (AGENTS.md → change-discipline → ticket → surface
READMEs), the change with scope and non-goals, the exit criterion
verbatim, the validation list, landing conventions (Conventional
Commits with `(#NNN)`, `git push -u origin <branch>`, PR per
`.github/PULL_REQUEST_TEMPLATE.md`), the guardrails (no product
decisions in the diff — stop and ask; never hand-edit generated files;
never touch `apps/k8s/overlays/pugquilt/` or homelab-infra; never log
secrets; run only the checks the change needs), and the reporting
contract (PR URL, surfaces, what ran / what didn't). Old tickets cite
code shapes that have moved — tell the session to treat references as
pointers, not gospel.

For any session that may run database-backed receiver tests, include
this block with concrete paths and working directories. Do not leave
serialization as an optional final-suite reminder:

```text
RECEIVER DATABASE TEST SCHEDULING:
All sessions sharing this Postgres instance use one queue and lock.
Shared wrapper (RECEIVER_TEST_WRAPPER): <absolute wrapper path>
Shared registry: <absolute path to receiver-test-queue-registry.json>
Set RECEIVER_TEST_WRAPPER to that exact path at the start of EVERY
shell/tool invocation, before the Python command in the same shell.
Do not rely on assignments or exports surviving a previous tool call.
This is a local shell variable, not an environment setting read by the wrapper.
Use this exact wrapper, never a worktree copy or replacement. It pins
one absolute lock-file path internally, independent of working directory.
Working directories: <repo root for make; apps/receiver for go test>
Wrap EVERY database-backed receiver test command, including focused
`go test -run`, package tests, and full `make -C apps/receiver test`:
python3 "$RECEIVER_TEST_WRAPPER" <command> <args...>
Do not run an unlocked retry or start another Postgres instance.
While queued, continue edits, review, or non-database checks such as
Go vet. Waiting for the lock is not a stall. Report queue wait and
execution time from RECEIVER_TEST_RESULT, plus exact commands and
results. Missing output means incomplete validation, not an inferred
pass. A queued, cancelled, skipped, or missing-database test is not a
pass, even when the child exits zero.
If interrupted, report any surviving test processes to the
orchestrator before another command receives the database slot.
```

### Receiver database queue

Before dispatching receiver work, identify the shared Postgres
instance without printing private DSNs. Confirm the wrapper owner has
assigned one wrapper and registry to that instance across all sessions
and worktrees, including overlapping waves. The wrapper must pin one
absolute lock-file path internally, independent of the caller's working
directory. Do not copy the wrapper or derive a lock from a worktree.
Different schemas or database names on the same instance still share
capacity. Conformance failure, a missing/invalid registry, or an unknown
live-process state blocks dispatch; reconcile with the owner rather than
repairing state by assumption. Do not commit the wrapper or lock.

The queue records scheduled commands; the OS lock grants exclusive
execution. Queue wait measures time waiting to acquire that lock.
Persist a JSON document with top-level map `receiver_test_queues` in
`~/.local/share/opencode/receiver-test-queue-registry.json`. Resolve
this path to an absolute path for the shared host/service account and
include it in every brief. All waves on that host use this one file,
not dated or worktree-local copies. Each map key is the exact absolute
wrapper path from the brief, with one entry per Postgres instance.

Only orchestrators write the registry; implementation sessions report
changes to them. Serialize registry read-modify-write operations with
a process-held OS lock at `<absolute registry path>.lock`. Write a
temporary JSON file beside the registry, then atomically replace the
registry while holding that lock. Readers see either complete version.
A missing or invalid registry requires process reconciliation before
recreating it, not an assumption that the database is idle.

Each entry has `holder`
(null when idle) and `waiting` (an array). Each holder or waiter records
`session_id`, `wrapper_pid`, `command` (argument array), and `cwd`
(absolute path). Except for the synthetic conformance probes described
below, register a request before launching it, with
`wrapper_pid: null` until known. Move it from `waiting` to `holder`
when the lock is acquired; remove launched requests only after their
processes exit. A null PID means launch is unconfirmed, not a live
waiter. After a crash, the orchestrator checks the owning session's
live dispatch plus processes matching the shared wrapper path,
`command`, and `cwd` (including child processes and session ancestry).
If a match exists, restore its PID and reconcile its state. If no
match or live dispatch exists, remove the unlaunched reservation
under the registry write lock. Null alone proves neither case; if
process inspection is unavailable, ask the owning orchestrator to
reconcile it rather than silently keeping a permanent busy record.
Keep command arguments free of secrets. Across waves, share this
queue state rather than starting another registry for the instance.
Reconcile these records with live processes after a restart; stale or
missing state does not prove that Postgres is idle.

The wrapper must hold a process-held OS lock for the entire command
and its child test processes, then release it on completion or
failure. A persistent "busy" file is not a lock: a dead session must
not block the queue forever. On interruption or restart, check the
holder and surviving test processes before recovering the queue.
Wait for those processes to exit before giving the slot to the next
session. Never delete a lock file to bypass a live holder, since a
replacement file can create a second lock domain.

Serialize all database-backed receiver invocations, not just full
suites. Keep Go's internal package/test parallelism unchanged. Let
queued sessions do edits, review, Go vet, or other non-database work.
Do not recover a session merely because it is waiting for its turn.
The validation report must distinguish queue time from execution,
name incomplete checks, and never count skipped database tests as
passing. See [receiver test scheduling](../../../apps/receiver/README.md#shared-database-test-scheduling-boop-487).

### Receiver lock wrapper output

This is a requirement for the external orchestration wrapper, not an
implementation supplied by this repository. Preserve child output.
After the child and lock cleanup finish, emit one result line prefixed
`RECEIVER_TEST_RESULT ` followed by one JSON object. Start it on a new
line even if the child wrote a partial line (an extra separator newline
is allowed). Terminate the result line with a newline. Its fields are:

- `schema_version`: integer `1`. Reject other versions or missing fields.
- `queue_wait_seconds`: nonnegative monotonic elapsed seconds from lock
  request to acquisition (or failure while waiting), or null if no request began.
- `execution_seconds`: nonnegative monotonic elapsed seconds from child
  start to termination, or null if no child started.
- `child_exit_code`: integer status for a normally exited child, otherwise null.
- `child_signal`: positive integer signal number for a signalled child,
  otherwise null. Never set both child status fields. Both are null
  when no child termination was observed.
- `wrapper_error`: null only if the wrapper itself succeeded, otherwise
  a sanitized error string without DSNs or secrets. Preserve observed
  child status and timings even when cleanup fails after child termination.

Without a wrapper error, exit with `child_exit_code`, or `128 + child_signal`
for a signalled child. Thus an exit of 130 and SIGINT remain distinct
in JSON, even though the shell statuses match. On a wrapper failure,
exit nonzero and set `wrapper_error`, regardless of child status.
A non-null `wrapper_error` always means incomplete validation, including
when `child_exit_code` is zero. Failed result emission can leave no
complete line: do not emit a second result or infer success.
An interrupted wrapper may also leave no result: reconcile its
processes and report validation incomplete. A zero child status alone
does not prove database tests ran; inspect output for skips and setup failures.

The wrapper is an externally owned orchestration artifact, not a repo
implementation task. The orchestrator may use only a wrapper assigned by
its owner for this Postgres instance; do not write, copy, replace, or
"temporarily" improvise one from this skill. If no owner-approved wrapper
and valid shared registry are available, stop receiver-test dispatch and
ask the owning orchestrator/maintainer to provide them. Do not create a
new registry until any missing/invalid state has been reconciled with live
wrapper and child processes.

Before dispatch, run this conformance check against the assigned wrapper.
Resolve the actual Python interpreter first; do not assume `python3` is on
`PATH`. Put its absolute path and wrapper path in every relevant brief.
The check executes only synthetic children, not database tests; it still
joins the shared lock queue. These synthetic probes are the sole exception
to per-request registry registration: they never access Postgres and
run serially under the orchestrator's session. The registry is not an
exhaustive process list. If the check is interrupted, the orchestrator
must scan for the assigned absolute wrapper path and its child probes,
including checker ancestry where available, even without a registry
entry. Treat any surviving probe as a live lock waiter or holder; do
not retry the check or recover its session until those processes exit.
If process inspection is unavailable, stop and reconcile with the
owning orchestrator, not an assumption that the check finished.
The expected results include normal statuses 0,
7, and 130, a SIGINT with shell status 130, separate child/result lines,
version 1, nonnegative measured timings, and no wrapper error. It also
checks a missing executable: no child status, a wrapper error, and a
nonzero wrapper exit. Any assertion failure blocks dispatch until the
wrapper's owner fixes it. This checks output semantics, not lock isolation
or crash recovery; inspect those separately before dispatch.

```sh
# Repeat this assignment from the brief in this same shell/tool invocation.
RECEIVER_TEST_WRAPPER='<shared wrapper path from the brief>'
python3 - "$RECEIVER_TEST_WRAPPER" <<'PY'
import json
import subprocess
import sys

wrapper = sys.argv[1]
cases = [(f'import sys; sys.stdout.write("probe"); sys.exit({code})', code, None)
         for code in (0, 7, 130)]
cases.append(('import os, signal; signal.signal(signal.SIGINT, signal.SIG_DFL); '
              'os.kill(os.getpid(), signal.SIGINT)', None, 2))
for source, code, sig in cases + [(None, None, None)]:
    child = [sys.executable, '-c', source] if source else ['/dev/null/not-executable']
    result = subprocess.run([sys.executable, wrapper, *child], capture_output=True, text=True)
    lines = result.stdout.splitlines()
    reports = [line.removeprefix('RECEIVER_TEST_RESULT ') for line in lines
               if line.startswith('RECEIVER_TEST_RESULT ')]
    assert len(reports) == 1 and result.stdout.endswith('\n'), result.stdout
    report = json.loads(reports[0])
    assert type(report['schema_version']) is int and report['schema_version'] == 1
    assert report['child_exit_code'] == code and report['child_signal'] == sig
    wait, run = report['queue_wait_seconds'], report['execution_seconds']
    assert type(wait) in (int, float) and wait >= 0
    if source:
        assert type(run) in (int, float) and run >= 0
        assert report['wrapper_error'] is None
        assert result.returncode == (code if sig is None else 128 + sig)
        if sig is None:
            assert 'probe' in lines, result.stdout
    else:
        assert run is None and result.returncode != 0
        assert isinstance(report['wrapper_error'], str) and report['wrapper_error']
print('PASS: wrapper output conformance')
PY
```

## The loop

### 1. Check

```sh
gh project item-list 3 --owner qubitquilt --limit 500 \
  --query "status:Todo" --format json \
  --jq '.items[] | "\(.content.number)\t\(.title)"'
gh project item-list 3 --owner qubitquilt --limit 500 \
  --query "status:\"In Progress\"" --format json \
  --jq '.items[] | "\(.content.number)\t\(.title)"'
gh pr list -R qubitquilt/boop --state open --json number,headRefName,statusCheckRollup
opencode api get /api/session                     # session list with idle/updated times
```

Scan the **project field**, not the `status:*` label. The field is
what the board groups by; the label is a copy that only moves when
somebody remembers to move it. `gh project item-list --query` filters
on the field directly, so a ticket can never fall out of the scan
because its label is stale. The label scan
(`gh issue list --label "status:to-do"`) also returns issues that are
not on the board at all, so it overcounts.

Multi-word option values need quotes: `--query 'status:"In Progress"'`.
Negation works too: `--query "-status:Done -status:Icebox"` for
everything still open.

The To Do count includes sub-issues; each sub-issue carries a parent
(`gh api repos/qubitquilt/boop/issues/<N>/sub_issues` lists the
children of a parent). Triage parents, not fragments.

### 2. Triage

For each candidate ticket, in order: (a) are its decision gates
settled (a "Decision gate" section in the body, or an ADR)? (b) are
its dependencies landed (verify in code, not in titles)? (c) do its
surfaces collide with in-flight sessions (same file = sequence, not
parallel)? Product questions and unsettled gates go to the maintainer
— never into a diff, never decided by a session.

### 3. Dispatch

Follow Dispatch mechanics above. Before prompting, confirm the
worktree is on its branch (`git -C <wt> status -sb` — detached HEAD
means you skipped the switch). Right after prompting, confirm
liveness (see Sweep) — a dispatch that never streams needs recovery,
not patience.

### 4. Sweep

- **Liveness**: session cost/outcome fields lag while streaming, and a
  session can end `outcome: succeeded` with no final text. Judge by
  message timestamps and the worktree diff. Fetch messages to a file
  first — the response is huge and a truncated pipe breaks jq
  mid-parse. The listing is **newest-first, 50 per page**: `.data[0]`
  is the latest message, not `.data[-1]`.

  ```sh
  opencode api get /api/session/<id>/message > /tmp/opencode/msg.json 2>/dev/null
  jq -r '.data[0] | [.type, (.time.created // 0)] | @tsv' /tmp/opencode/msg.json
  jq -r '[.data[] | select(.type=="assistant") | .content[]? |
          select(.type=="text") | .text] | .[0]' /tmp/opencode/msg.json
  ```

  A newest assistant message with `finish: "tool-calls"` and no
  successor can also be a live wrapper waiting or executing. Check
  the receiver queue before declaring the stream dead. Idle + a final
  text report means done. History beyond the newest 50 pages back via
  the response's cursor.

- **Stalled or restart-cut sessions**: before any resume, look up the
  session's `session_id` in every `receiver_test_queues` entry's
  `holder` and `waiting` records. Check `wrapper_pid`, the recorded
  `command` and `cwd`, and surviving child test processes. A live
  waiter or holder is not a stalled session: do not re-prompt it or
  launch a duplicate command. After a restart, reconcile the shared
  registry with live processes even if its records are absent or
  stale. Include unregistered conformance probes: scan the assigned
  wrapper path and its child processes before retrying or resuming
  the orchestrator's session. An unknown process state blocks recovery, not the lock
  holder. For a null `wrapper_pid`, apply the unconfirmed-launch
  recovery rule above. Remove launched records only after confirming
  the wrapper and child tests have exited. Then, for frozen timestamps plus
  uncommitted work (or an open PR with no report), resume the same
  session, never re-dispatch blind: "your run was cut off; your
  worktree has uncommitted changes in <files>; review, finish,
  validate, commit, push, report; do not expand scope." Recovery keeps
  the work.
- **Review rounds**: BoopPr reviews arrive as `COMMENTED` reviews with
  empty bodies; the findings are the inline comments:

  ```sh
  gh api repos/qubitquilt/boop/pulls/<n>/comments --jq '.[] | {path, line, body}'
  ```

  Read the inline comments (`gh api repos/qubitquilt/boop/pulls/<n>/comments`)
  and review verdict separately; `COMMENTED` with an empty review body can
  still carry blocking findings. Classify every finding as fix or decline
  with evidence/reason before routing a numbered list to the owning session.
  Push fixes to the same branch and rerun the relevant focused checks.
  Findings that flag deliberate behavior become follow-up tickets or board
  comments — never silent diffs or unrecorded declines. Merge-ready = CI
  green (`gh pr view <n> --json statusCheckRollup`) and no "Changes
  requested" verdict.

- **Landing**: merge happens on the maintainer's word (often the
  maintainer merges directly). After merge, verify the feature in landed
  code (`git fetch origin && git grep <feature> origin/main -- <paths>`),
  verify PR state/merge SHA, and verify the ticket's exit criterion. Then
  close the issue and post a closeout comment with the PR/merge commit,
  exact checks and results, what did NOT run, and where any live-only exit
  criterion will be observed. Closing moves the Status field to `Done`
  but leaves the `status:*` label alone, so run
  `set_status <N> "Done"` after the close. Do not infer
  that work is complete from a merged PR alone. If production evidence
  is still required, keep the ticket `In Review` with the remaining
  evidence and owner named. Only after closeout, inspect
  `git worktree list` and the exact ticket worktree's status; remove
  that worktree/branch only if it is clean and no session or user work
  still owns it. A remote branch may already be auto-deleted. Never
  force-remove unrelated or dirty worktrees.

  ```sh
  git fetch origin
  git grep <feature> origin/main -- <paths>
  git worktree list
  git -C <ticket-worktree> status --short
  # Remove only the verified, clean ticket worktree and local branch.
  git worktree remove <ticket-worktree>
  git branch -D <branch>   # squash merges need -D; only after confirming safe
  # Delete the remote branch only if it still exists and was not auto-deleted.
  git push origin --delete <branch>
  ```

### 5. Keep the board honest

Close superseded tickets with an evidence comment (code line or landed
PR). Sub-issue fragments close with their parent. Never delete tickets;
a closed issue with a comment is the record. Close the issue **and**
run `set_status <N> "Done"`, so the field and the label
agree. Board comments are the shared memory between sessions and
orchestrators — link session ids, PR numbers, and merge commits there.

## Hard rules

- One worktree per ticket; check surface collisions before parallel
  dispatch.
- Product decisions are settled with the maintainer before code —
  sessions stop and ask; the orchestrator routes.
- Never hand-edit generated files (`types.gen.*`, `skill_index.gen.ts`,
  `skillvolumes_gen.go`, `flagkeys_gen.go`).
- Never log or commit secrets; never touch `pugquilt` or
  `homelab-infra` from here.
- Never keep wave state only in `/tmp`; never write `~/.config`.
- Report what ran and what did not — every time, on the board too.
