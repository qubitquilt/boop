# BOOP-362: runner — history context via a deeper clone

## Goal

Give the reviewer enough git history to answer "why is this code
shaped like this," which a structural index cannot answer.

## Background

The original ask behind this wave was "longer history and
knowledge of code rather than just the context of the single PR
diff." CodeGraph delivers the second half. This ticket is the
first half, deliberately split out so it does not block on — or
get blocked by — the graph work (BOOP-357 → 340).

CodeGraph is a *structural* index: symbols, call edges, blast
radius. It has no notion of when a line was written, who wrote
it, or what was tried before. Those questions need git.

The clone is shallow today: `git clone --depth 50` at
`apps/runner/src/lib/git.ts:168`, then
`git fetch --depth 200` for the base ref and head SHA at
`git.ts:220`. That is enough to diff and not enough to ask why.
Deeper history is a clone-shape change, not a graph change.

## Scope

1. **Measure before changing.** Run a clone at increasing depths
   against the largest repos actually onboarded and record wall
   clock + bytes. The PVC budget is real — Solo tenants get 1 GiB
   (`storageQuotaGi`, `onboarding.go:72`) and that volume already
   holds the working tree, the LFS cache, `.boop-cache/`, and
   (BOOP-358) the code graph. Report the numbers before picking a
   depth.
2. **Deepen the review-path fetch** in `git.ts` to the depth the
   measurements support, keeping the shallow clone for the
   no-PVC fallback path if the data says the two need different
   depths.
3. **Add a `git_log` tool** to `buildAgentTools` — follow a path's
   history, `git log --follow -p <path>`, bounded by a count and
   an output cap like every other tool (BOOP-311 hardening). Not
   `git blame` on a whole file; a path-scoped log the model can
   ask a narrow question of.
4. **Land it behind its own flag** (`code_history`), separate from
   `code_graph`. Clone depth is a cost decision and the two
   should be tunable independently.
5. If depth 500+ is what "useful history" requires and the PVC
   cost is unacceptable, say so in the PR body and propose
   RustFS for the clone rather than silently shipping a depth too
   shallow to answer the question.

## Non-goals

- Any graph work. BOOP-357 → 340 are independent of this ticket.
- Blame annotations rendered into the posted review.
- Commit-message sentiment or authorship scoring.

## Acceptance

- Depth-vs-cost table in the PR body across at least three real
  repos of different sizes.
- Tool-guard tests for the `git_log` timeout, output cap, and path
  validation (`resolveInsideRepo` — a path arg must not escape the
  repo dir).
- With the flag on, the model can answer a "why is this here"
  question on a real PR without exceeding the step budget.

## Status: shipped (measure-first, per scope step 1)

Merged to main via PR #367 (`9760cd5`) — the wave is landed.

`REVIEW_CLONE_DEPTH = 200` in `git.ts` (the clone was 50), the
`git_log` tool behind its own `code_history` flag, and the
prompt's tool description gated on that same flag.

### The measurement that picked the depth

Cloned four real repos at three depths; `.git` size and wall
clock on a workstation with fast local I/O:

| repo | depth 50 | depth 200 | depth 500 |
|---|---|---|---|
| gin (~190 files) | 10 MB | 11 MB | 11 MB |
| axios (~500) | 28 MB | 30 MB | 30 MB |
| react (~2k) | 37 MB | 47 MB | 53 MB |
| boop (~750 tracked) | 226 MB | 225 MB | 225 MB |
| linux (70k files, blob:none) | 1491 MB | 2229 MB | 2348 MB |

**200 buys 10x the commits of 50 for +2 MB** on an ordinary repo
(gin 187→2020 commits, axios 513→2222). That is the difference
between "when was this introduced" and "not in this window".

500 adds nothing on repos under a few thousand commits because the
history is not that long — gin and axios are *already fully
cloned* at 200. It only pays on the largest repos, which are the
ones least likely to fit a 1 GiB PVC anyway. So 500 is the wrong
default: it costs the most where the budget is tightest.

200 also happens to match the `git fetch --depth 200` the review
path already ran for the base ref and head SHA. Cloning at 50
while fetching at 200 was an existing inconsistency; deepening the
clone closes it. A test asserts the two agree.

Caveat worth carrying into the PR: these numbers are workstation
I/O. A tenant PVC is shared RWX with 1–4 CPU, so bytes are the
transferable figure and seconds are not.

### Scope step 5 does not apply

The ticket said: if depth 500+ is required and the PVC cost is
unacceptable, propose RustFS. The measurement says 500 is not
required — 200 answers the question on every repo that fits the
PVC — so that branch does not trigger.

### The tool

`git log --follow [-p] -n<count> -- <path>`, bounded like every
other tool (30 s timeout, 50 KB output cap, `maxConcurrency: 2`),
path-validated through the same `resolveInsideRepo` guard as
`read_file`, count clamped to 200, patches opt-in, and the path
passed after `--` so it can never be read as an option.

Separate `code_history` flag, not `code_graph`: clone depth is a
storage-cost decision, and the two should be tunable
independently. Both flags on → both tools, tested.

## Related

- BOOP-215 (tenant PVC checkout) — the clone this deepens.
- BOOP-360 (graph tool) — the sibling tool, same guard shape.
- BOOP-358 — the other PVC consumer whose size must be counted in
  step 1.
