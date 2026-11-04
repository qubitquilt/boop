---
name: boop-orchestrator
description: "Orchestrate BoopPr ticket work end to end — read the Kaneo board, triage open tickets for gates/dependencies/collisions, dispatch per-ticket worktree sessions through the opencode server API, sweep PRs and BoopPr review rounds through merge, recover stalled or restart-cut sessions, and keep board statuses honest. Use when asked to check ticket status, kick off ticket work, sweep PRs, triage the board, or resume a stalled wave."
---

# Boop ticket orchestration

Drive the Kaneo board (`BOOP` project) and the per-ticket session fleet
for this repository. The board is the source of truth; sessions are the
workforce; the exit criterion in each ticket body gates done.

## Sources of truth, in order

1. `AGENTS.md` + `docs/agents/` — change-discipline, ticket-discipline,
   handoff-discipline, pr-discipline. Every rule below defers to them.
2. **Kaneo board** via the `kaneo` CLI (project `BOOP`). Run `kaneo
   context` first: workspace _Qubit Quilt_, project `BOOP`.
3. **GitHub mirror** via `gh` — open PRs, BoopPr review comments, CI
   state. Mirror issues carry the ticket id in their first comment;
   for older tickets mirrors are missing or unreliable — the kaneo
   body is the contract.
4. **The opencode server** — session and worktree APIs. Discover shapes
   at `GET /openapi.json`; call through `opencode api <method> <path>
   [-d '<json>']`. Find the project id with `opencode api get
   /api/project` (boop: `dbcc922a14b2bc41e2523ede94b81057aa7300e7`).

## Environment facts

Detect the host before anything else. If
`/home/opencode/.local/share/opencode/bin/kaneo` exists, this is the
boop pod and every `kaneo` invocation below means that wrapper.
Otherwise this is a workstation: plain `kaneo` is on `PATH`, the login
is a stored profile (`kaneo context` confirms it), and the pod-only
facts below do not apply.

- Invoke kaneo only through the wrapper
  `/home/opencode/.local/share/opencode/bin/kaneo` — it points
  `XDG_CONFIG_HOME` at the persistent
  `/home/opencode/.local/share/opencode/xdg-config/` because
  `~/.config` is read-only in this pod. Auth is a device login:
  `kaneo login --no-browser --api-url https://kaneo.qubitquilt.dev` —
  give the user the URL + code, wait for approval. The login survives
  restarts (persistent volume).
- `gh` is authenticated (env `GH_TOKEN`, scopes `repo`, `admin:org`,
  `write:packages`). Pushing under `.github/workflows/` needs the
  `workflow` scope — if a push is rejected for scope, stop and hand
  the branch to the maintainer.
- Pod restarts wipe `/tmp` and kill in-flight session runs. Sessions,
  messages, worktrees, and branches survive (persistent volume); the
  run does not. Never keep wave state only in `/tmp` — persist a state
  file under `/home/opencode/.local/share/opencode/` (e.g.
  `wave-state-<date>.json`). On a workstation the same rule holds:
  keep orchestrator state in a directory that survives the session,
  never in a temp dir.
- API-created sessions must NOT set a `model` field (`openrouter/auto`
  does not resolve for them: `provider.no-route`). Omit it; the
  workspace default chain routes. Proven routers have included
  `minimax/minimax-m2.7`, `deepseek/deepseek-v4-pro`,
  `openai/gpt-6.1-terra` — never pin, read the routed model off the
  messages.
- `kaneo task view` returns `.status` as a plain string (`to-do`) —
  not an object. Subtasks, relations, and links are embedded in the
  same payload.

## Dispatch mechanics (verified recipes)

```sh
# 1. Branch — must pre-exist; unset upstream so the branch doesn't track main
git branch <branch> origin/main && git branch --unset-upstream <branch>

# 2. Worktree — name it after the branch so directory and branch align
opencode api post /api/worktree -d '{"projectID":"dbcc…","from":"<repo path>","name":"<branch>","branch":"<branch>"}'
git -C <worktree> switch <branch>           # server leaves worktrees detached

# 3. Session rooted in the worktree (omit model)
opencode api post /api/session -d '{"title":"BOOP-NNN <slug>","location":{"directory":"<worktree>"}}'

# 4. Brief — write it to a file, wrap as JSON (never inline-escape long text)
jq -cn --rawfile t <brief.md> '{text: $t}' > /tmp/opencode/body.json
opencode api post /api/session/<id>/prompt -d "$(cat /tmp/opencode/body.json)"

# 5. Link on the board
kaneo task comment BOOP-NNN "Session <id> is implementing this in <worktree>"
kaneo task status BOOP-NNN in-progress
```

Branch names are `boop-<NNN>-<slug>`; one worktree and one session per
ticket. Server worktree endpoints are create/list/refresh only —
removal is plain git (see Landing).

### The brief

The session has **no kaneo auth** — embed the ticket verbatim from
`kaneo task view BOOP-NNN`; a link alone is useless to it. The brief
carries: read order (AGENTS.md → change-discipline → ticket → surface
READMEs), the change with scope and non-goals, the exit criterion
verbatim, the validation list, landing conventions (Conventional
Commits with `(BOOP-NNN)`, `git push -u origin <branch>`, PR per
`.github/PULL_REQUEST_TEMPLATE.md`), the guardrails (no product
decisions in the diff — stop and ask; never hand-edit generated files;
never touch `apps/k8s/overlays/pugquilt/` or homelab-infra; never log
secrets; run only the checks the change needs), and the reporting
contract (PR URL, surfaces, what ran / what didn't). Old tickets cite
code shapes that have moved — tell the session to treat references as
pointers, not gospel.

## The loop

### 1. Check

```sh
kaneo task list -p BOOP --status to-do --all      # the CLI caps at 50 without --all
kaneo task list -p BOOP --status in-progress --all
gh pr list -R qubitquilt/boop --state open --json number,headRefName,statusCheckRollup
opencode api get /api/session                     # session list with idle/updated times
```

The To Do count includes subtask fragments; each fragment's
`task view` carries `parent`. Triage parents, not fragments.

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
  successor means the stream died mid-run. Idle + a final text report
  means done. History beyond the newest 50 pages back via the
  response's cursor.
- **Stalled or restart-cut sessions**: frozen timestamps plus
  uncommitted work (or an open PR with no report) — resume the same
  session, never re-dispatch blind: "your run was cut off; your
  worktree has uncommitted changes in <files>; review, finish,
  validate, commit, push, report; do not expand scope." Recovery keeps
  the work.
- **Review rounds**: BoopPr reviews arrive as `COMMENTED` reviews with
  empty bodies; the findings are the inline comments:

  ```sh
  gh api repos/qubitquilt/boop/pulls/<n>/comments --jq '.[] | {path, line, body}'
  ```

  Route findings into the owning session as a numbered fix list; push
  to the same branch. Merge-ready = CI green
  (`gh pr view <n> --json statusCheckRollup`) and no "Changes
  requested" verdict. Findings that flag deliberate behavior become
  follow-up tickets or board comments — never silent diffs.
- **Landing**: merge happens on the maintainer's word (often the
  maintainer merges directly). On merge: verify in code
  (`git fetch origin && git grep <feature> origin/main -- <paths>`),
  then close out — `kaneo task status BOOP-NNN done` plus a closeout
  comment (merge commit, what ran, what did NOT run, where a
  live-only exit criterion will be observed). If the exit criterion is
  live-production and the maintainer wants evidence first, hold at
  `in-review` with a note instead. Then clean up:

  ```sh
  git worktree remove <worktree> && git branch -D <branch>   # squash merges need -D
  git push origin --delete <branch>                          # unless auto-deleted
  ```

### 5. Keep the board honest

Close superseded tickets with an evidence comment (code line or landed
PR). Subtask fragments close with their parent. Never delete tickets;
`done` with a comment is the record. Board comments are the shared
memory between sessions and orchestrators — link session ids, PR
numbers, and merge commits there.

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
