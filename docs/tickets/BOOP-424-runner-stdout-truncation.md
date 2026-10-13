# BOOP-424: runner — pod stdout loses everything before the summary stage

> Renumbered from BOOP-373 (2026-10-13, off the 371–374 collision; see the numbering note in README.md): the number collided with the landed PR-entity wave ticket of the same number. The PR-entity numbers win, per the repo renumbering precedent (`eda9332`).

## Goal

`kubectl logs` on a review Job must show the full stage
waterfall. Today, newer runs emit only the post-summary tail
(10 lines), which blinds every downstream investigation —
BOOP-422's mechanism is unresolvable without these logs.

## Background

Comparing the three #377 runs of 2026-10-11:

- **13:31 run** (`d50aaf0`, the real full review): full
  waterfall in `kubectl logs` — start, classify, dispatch,
  expert, openrouter, validate, meta-review, narrator, done
  (the log the 2026-10-11 recovery actually triaged from).
- **14:37 run** (`6af6b03`, a real 3.5-minute review with 4
  inline comments): exactly 10 lines, starting at
  `review created summary comment`. The DB proves the
  waterfall ran (stages recorded, prior findings seeded,
  narrator spend 178K tokens) — the logs are gone, not the
  work.
- **14:48 run** (`67cf383`, the BOOP-422 ghost): exactly 10
  lines, same shape.

Both truncated runs ran the same image digest
(`sha256:e659cd4e…`); the surviving Jobs were GC'd before a
same-digest comparison against the 13:31 run could be made,
so an image-side logging change is unconfirmed but fits the
timeline (the 13:31 run predates the 14:xx runs; something
between them changed either the image or the pod
environment).

What the 10 lines have in common: they all flow through the
end-of-run posting path (summary, checklist, cleanup,
reactions). What is missing: everything emitted before the
summary stage — boot logs (`start / boop runner starting`,
`apps/runner/src/index.ts:472`, which is unconditional), `rtk adapter
initialised`, agents-config, classify, dispatch, expert,
openrouter. The process cannot have skipped them (the DB
stages exist), so they were emitted and lost, or emitted
somewhere other than the container's stdout.

Suspects:

1. A logging sink change between the two image builds —
   e.g. early logs buffered and flushed at run end, with the
   flush lost on the fast path, or a stream handed to a
   child (the legacy `script(1)` PTY wrapping) that exits
   early on the staged architecture.
2. stdout contention between the walkthrough's tool
   subprocesses and the runner's own logger (interleaved
   writes truncating the stream).
3. kubelet-side rotation — unlikely at 10 lines in a 33s
   pod, but the 3.5-minute run rules nothing out yet.

## Scope

1. Reproduce locally first: `bun run review` against a
   recording fake, assert the full stage sequence on stdout.
   If local stdout is complete, the difference is the
   container environment (image build, PTY, buffer), and the
   reproduction moves into a debug-image run in the cluster.
2. Fix whatever drops the early lines; the fix must make
   `kubectl logs` show the waterfall for a full run
   end-to-end.
3. Add a regression test: the runner's log helper writes to
   the process stdout synchronously (or the captured stream)
   — a test that walks a full staged run and asserts
   first-line-is-`start` would have caught this.
4. If the cause is an image build change, record which
   digest introduced it in this ticket (the digests are
   already in the Jobs' history in this file).

## Non-goals

- No new structured-logging framework. The runner's
  stage/msg JSON lines are the right shape; the bug is
  delivery, not format.
- No receiver-side log shipping (the Jobs' stdout belongs to
  the cluster's log stack, not the receiver).

## Acceptance

- A full review run's `kubectl logs` begins with
  `start / boop runner starting` and shows every macro stage.
- The regression test passes; `pnpm test` (runner) green.
- The BOOP-422 re-investigation can proceed from logs alone.

## Risk

Low on the fix, high on the diagnosis — this ticket gates
BOOP-422's root-cause step, so land it first.

## Related

- BOOP-422 — the blocked investigation; land this first.
- BOOP-423 — the artifact capture whose swallowed failures
  would have been visible in the missing logs.
- BOOP-369 — same incident family; its runner-side log
  fields share this write path.
