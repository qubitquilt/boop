# BOOP-331: runner — route self-declared non-issues out of the posted findings stream

## Goal

A finding the lens itself labels a verified non-issue never enters
`state.findings` as postable. It feeds the summary's Non-Issues
section (or an equivalent verified list) instead, so the posted
findings stream carries only findings.

## Background

The 2026-09-17 retro of the last ten review runs (bundles under
`~/.boop/reviews/`, head sha `96d26ac` on qubitquilt/boop#233)
caught it live: the run posted 9 findings, 2 of which are titled
"Non-issue (verified): …" (`getAuthHeaders` bearer-prefix sanity,
`beforeAll` lot-role default) at `info` severity. The lens did the
verification work and then shipped the result down the findings
pipe — the kill filter had no reason to stop it (it has a path:line
and a substantial body), so it consumed 2 of the 8 inline slots and
inflated the posted count. The Non-Issues section is the right
destination and already exists as a narrator section; nothing
routes this class of content into it mechanically.

## Scope

1. **Detect at the kill filter** (`kill_filter.ts`, before the
   anchor gate): a finding whose title (or first body line)
   self-identifies as a verified non-issue — leading `Non-issue`
   / `Non-issue (verified)` markers — is rerouted, not rejected.
   It moves to a new `nonIssues` list on the state (mirroring
   `rejectedFindings`), carrying severity `info`.
2. **Feed the narrator**: the narrate prompt receives the
   `nonIssues` list alongside the verified-walkthrough material
   and renders them in the existing "Non-Issues (explicitly
   verified)" section. If the narrator drops one, the reconciler
   appends it to that section mechanically (a list item, not a
   table row) — the section must not go blank while the ledger
   holds verified non-issues.
3. **Ledger stays honest**: rerouted items appear in
   `findings.json` under the new `nonIssues` key (not `posted`,
   not `rejected`), so the kill-filter ratio panel and the
   posted-vs-comment reconciliation (BOOP-319's invariant) count
   them as neither.
4. **Metrics**: the kill-filter emit/kept counters keep counting
   the rerouted items as emitted-but-kept-as-nonissue so the
   per-lens panel can see the ratio drift.

## Non-goals

- No change to what the lenses are asked to produce (they may
  keep emitting verified non-issues — the router is the fix).
- No change to the Non-Issues section's prose style.
- No handling of non-issues the narrator invents without lens
  backing (the walkthrough feed already covers those).

## Acceptance

- Seeded panel output with one real finding and one
  "Non-issue (verified)" finding: posted carries only the real
  one; the summary's Non-Issues section names the other; the
  posted-vs-comment reconciliation reconciles with
  `nonIssues` counted on neither side.
- The `96d26ac` replay shape: 9 emitted → 7 posted + 2 rerouted,
  inline slots free for real findings.
- `findings.json` gains the `nonIssues` key; the artifact's
  totals add a `nonIssueRerouted` counter.

## Related

- 2026-09-17 retro of the last ten review runs (this ticket's
  trigger).
- `summary_reconcile.ts` (the Non-Issues section's current
  owner), `kill_filter.ts` (the gate), BOOP-319 (the
  posted-vs-comment contract the new key must respect).
