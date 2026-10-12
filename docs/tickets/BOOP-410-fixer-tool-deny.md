# BOOP-410: runners — fixer tool-surface deny (read-only git)

## Goal

Before the fixer agent ever holds tools, its git surface shrinks to read-only
plumbing. The commit and push belong to the runner (BOOP-412), outside the
tool, in exactly one place.

## Background

`run_command` (`lib/tools.ts`) already denies network clients, secret
references, `env` dumps, privilege escalation, destructive tokens and inline
`-c`/`-e` forms — but the denylist is generic; it does not know which agent
is calling. The fixer is the first agent whose output becomes a push to a
customer branch, which changes the calculus: a denylist miss in the review
path wastes a review; a denylist miss here commits code to someone's PR. So
the fixer's git surface flips from deny to allow: the read-only subcommands
are enumerated, everything else is refused.

## Design

`buildAgentTools` (or the `run_command` factory) gains a per-stage surface
parameter. Inside the fixer stage:

- **git allowlist:** `status`, `diff`, `log`, `show`, `rev-parse`,
  `ls-files`, `blame`, `grep` — read-only, enumerable, sufficient for an
  agent orienting itself in a tree.
- **every other `git <verb>` → blocked**, with the error naming the rule
  (`run_command: git <verb> is not available to the fixer; the runner
  performs git writes`). This includes the tempting ones: `add` (staging is
  the runner's job), `commit`, `push`, `reset --hard`, `checkout`, `clean`,
  `config`, `remote`.
- Non-git commands keep the existing generic denylist unchanged.

Scoping is by stage, not global: the review path's tool surface keeps
today's behavior, and the existing tools tests stay green untouched. The
parameter rides the same deps/ctx seam the rest of the pipeline uses — no
new config surface.

## Non-goals

- No tightening of the review path's generic denylist (separate question,
  separate ticket).
- No commit/push implementation here (BOOP-412).
- No sandboxing claims beyond the existing pod posture — this is one rule
  class, not a sandbox.

## Acceptance

- tools tests, fixer surface: `git push`, `git remote add origin`,
  `git config user.name`, `git reset --hard`, `git add -A` → blocked with
  the rule-naming error; `git status`, `git diff HEAD`,
  `git log -1 --format=%B` → pass.
- tools tests, review surface: byte-for-byte today's behavior (the existing
  suite passes unchanged).
- The allowlist constant lives beside the other token tables in tools.ts
  with the same comment discipline.

## Effort

~60 lines plus tests. Tiny, and that is the point: it must land before
BOOP-411 gives the agent tools, not after.

## Related

- BOOP-408 — the stage that scopes the surface
- BOOP-411 — the agent that receives it
- BOOP-412 — where the git writes actually happen
- The wave note's residual-risk paragraph — why allowlist beats denylist
  for the agent that feeds a push
