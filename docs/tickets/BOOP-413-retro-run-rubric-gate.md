# BOOP-413: retro — run the BOOP-346 rubric gate and record the result

## Goal

Close the one acceptance criterion in the retrospective wave that was
never run: BOOP-346's rubric exit gate. Run it, record the numbers,
and only then un-gate BOOP-356's rollout.

## Background

All eleven retrospective tickets (346 → 356) are implemented, but
BOOP-346's own acceptance-status section records all four exit
criteria as **unmeasured** — the implementing environment had no
`OPENROUTER_API_KEY` and no `~/.boop/reviews/` corpus. The README
carries the same caveat ("Landed (unvalidated rubric)"; the sampler
ships disabled). The harness and the `--rubric-only` exit-code gate
already exist:

```sh
bun run retro:offline --repo <dogfood-repo> --out /tmp/obs.json
bun run retro:offline --rubric-only --out /tmp/obs.json   # non-zero on failure
```

## Scope

1. Run the offline harness on a machine with the key and the bundle
   corpus, against the dogfood repo only (the README's own limit: do
   not widen the sampler allowlist past it while the rubric is
   unvalidated).
2. Run `--rubric-only` and capture: the evidence-citation rate
   (target ≥ 80%), scope-violation count (target 0), signature count
   (target ≤ 15), and measured cost.
3. Write the four numbers into BOOP-346's acceptance-status section,
   with the date and the corpus size.
4. Update the README retrospective-wave section: replace "the rubric
   is unvalidated" with the measured result — or, if the gate fails,
   record the failure and the follow-up it implies.
5. Only if the gate passes: record in BOOP-356 that its step-1
   precondition is satisfied. Do **not** enable the sampler here.

## Non-goals

- No sampler enablement, no allowlist widening, no rubric text
  changes. If the rubric fails, fixing it is a new ticket with the
  measurements as its evidence.

## Acceptance

- `bun run retro:offline --rubric-only` exits 0 on the dogfood corpus
  and the four numbers are recorded in BOOP-346 with a date.
- The README no longer describes the rubric as unvalidated.

## Depends on

Nothing code-side; needs an operator environment with
`OPENROUTER_API_KEY` and the review bundles.

## Related

- `docs/tickets/TICKET-AUDIT-2026-10-12.md` — G4.
- `docs/retros/` — the manual corpus the harness reads.