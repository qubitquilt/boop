# BOOP-322: runner — polisher stops after one no-improvement iteration on small drift

## Goal

When the draft starts at small drift (≤ 2) and the first polisher
iteration returns no improvement, stop immediately. Today the loop
burns its full BOOP-316 budget (2 iterations) to ship the draft
unchanged.

## Background

The 2026-09-17 retro of higharc/canon#5 (run `059ba278`):

```
ste-lint-polisher loop finished: iterations 2, initialDrift 1,
finalDrift 1, threshold 0
```

Both iterations left the drift count untouched ("no improvement;
stopping loop" after iteration 2). BOOP-316 capped the small-drift
budget at 2; the cap limited the damage but the second call was
pure waste — one no-improvement iteration on a one-violation draft
is the strongest possible signal that the model cannot fix it.

## Scope

1. `ste-lint-runner.ts`: in the small-drift regime (initial drift
   ≤ 2), stop as soon as an iteration's `driftAfter >= driftBefore`
   — one no-improvement iteration ends the loop. Normal-drift runs
   keep the existing consecutive-no-change stop.
2. Keep returning the best draft seen (unchanged contract).
3. Test: seeded no-improvement iteration 1 on drift 1 → exactly
   one polisher call; seeded improvement in iteration 1 followed by
   no-improvement in iteration 2 → two calls (the cap still
   applies).

## Non-goals

- No change to the polisher prompt or threshold semantics (the
  linter stays the source of truth).
- No change to the hard-fail-fast path (consecutive failed
  iterations, shipped best draft).

## Acceptance

- Replay of the canon#5 shape: 1 initial drift + no-improvement →
  exactly 1 polisher LLM call, final draft shipped, drift
  unchanged and reported honestly.
