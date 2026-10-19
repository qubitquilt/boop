# Wave 1 — finding fact-base (BOOP-298 · 316 · 301 · 317 · 310)

> The first implementation wave of epic BOOP-296. It makes every
> finding **evidence-backed** and **identity-persistent**, because the
> memory and learning work in later waves keys off a stable finding.

Status: **in progress.** Authored 2026-10-14 (UTC). Covers BOOP-298,
BOOP-316, BOOP-301, BOOP-317, and BOOP-310. BOOP-298 landed in #480.
The remaining tickets are stacked in #564 (316) → #565 (301) → #566
(317 + 310). Open before merge: the smoke matrix under Verification
and the adversary cost check. Hidden-trap generation is split to
BOOP-380 and is not a merge gate for this wave. The selection rationale
is in
[../competitive-landscape.md](../competitive-landscape.md); the wave
ordering is in
[./2026-10-14-boop-296-competitive-adoption-plan.md](./2026-10-14-boop-296-competitive-adoption-plan.md).

## Why these five, together

Nothing downstream can be trusted until a finding has (a) a line it
actually refers to and (b) an identity that survives a re-review. Today
the model emits a line number and the runner reconciles it after the
fact; the ledger keys on a fingerprint that is not yet proven
line-independent. This wave fixes both and then adds the two proof
layers — an evidence pack and an adversary — that make a posted finding
something the code confirms, not just something the model asserted.

## Current state (what exists today)

- **Output parsing** — `openrouter/parser.ts` parses the
  `=== SUMMARY === … === INLINE COMMENTS === … === CONFIDENCE === …
=== END ===` block. Each inline line is `<finding-id>: path:line:
body`, producing `{ path, line, body, findingId? }`. The line number
  comes from the model.
- **Reconciliation** — `summary_reconcile.ts` matches the summary's
  Findings table against the canonical kill-filter findings by id, then
  patches severity and `path:line`, dropping rows that map to nothing.
- **Validation** — `validate.ts` runs a mechanical pass then an LLM
  challenge with per-finding verdicts (`confirmed | rejected |
revised`), grounded in the experts' stream digests (up to 3 × 2 KB).
  It is fail-forward and capped by `BOOP_META_REVIEW_PASSES` (default
  2).
- **Finding identity** — the production prior-findings path reads the
  PR's open `pr_findings` set from the receiver and echoes a
  `fingerprint`; the receiver drives the finding lifecycle
  (fixed / still-open / not-verifiable). The fingerprint's current
  shape is not documented as line-independent.
- **Re-review scope** — markers (`github/markers.ts`) carry
  `boop-head-sha`; the receiver passes `PR_PREVIOUS_HEAD_SHA` and the
  prompt diffs `previous...head`. There is no config-fingerprint gate.
- **Pipeline** — `workflow.ts` `REVIEW_SUB_STAGES`: pr-narrative →
  walkthrough → classify → dispatch → gather → kill-filter →
  prior-findings → meta-review → narrate → ste-lint-mechanical →
  ste-lint-polisher.

## Design decisions

1. **Snippet anchoring replaces model line numbers (BOOP-298).** The
   model emits a verbatim `existing_code` snippet per finding. Lines
   are resolved by a whitespace- and marker-insensitive sliding-window
   matcher over the hunk's new-side lines, then over the file content.
   An unanchorable finding gets sentinel line `0` and posts as
   summary-only — never at a guessed line. The legacy `<path>:<line>`
   form stays accepted for older models. _Rationale:_ position drift is
   the most-cited review failure; the snippet is also the substrate for
   the evidence pack and the finding key.

2. **Evidence pack is deterministic and bounded (BOOP-316).** For each
   finding, extract: the code at the claimed line, the callers of
   mentioned identifiers via a bounded `grep`, import context, and
   blast-radius dependents. Hard char and result caps; a failed
   extraction degrades to today's behaviour. _Rationale:_ the validator
   currently reasons over prose digests, not code. _Note:_ keep the
   caller/import extraction language-agnostic where practical (grep and
   identifier mining, not a Python-only regex, which is pr-af's known
   weakness).

3. **Finding key is line-independent (BOOP-301).**
   `path | category | normalized_snippet`, shared by the `pr_findings`
   fingerprint and the re-review checkpoint. A finding that moves down a
   file still matches. _Rationale:_ the ledger's whole value is
   fixed / still-open tracking across edits. _Migration:_ additive —
   store the new key beside the old and backfill lazily; no destructive
   change to landed rows.

4. **Fail-closed re-review checkpoint (BOOP-301).** Narrow a re-review to
   the delta only when every condition holds: the previous head is an
   ancestor of the new head, the base ref is unchanged, and a **config
   fingerprint** matches (model set, skill set and ceiling, prompt
   version). Any doubt reviews full. _Rationale:_ a stale checkpoint
   that narrows wrongly silently skips review; review-more is the safe
   default.

5. **Adversary is a separate, independent pass (BOOP-317).** A new
   sub-stage after meta-review issues a skeptical challenge per finding:
   it drops or downgrades challenged findings with a recorded reason.
   Skepticism rises when the PR looks AI-generated (co-author markers).
   Fail-open, behind its own env switch like `BOOP_VALIDATE_ENABLED`.
   _Rationale:_ a second opinion from a distinct prompt catches what the
   first pass rationalises away. Hidden-trap generation is split to
   BOOP-380: the Decisions API returns choice/noul/score only, so it
   cannot emit a new free-text claim. BOOP-317's exit criterion is
   drop/downgrade, AI skepticism, and fail-open.

6. **Conservative framing (BOOP-310).** Sharpen the challenge and
   adversary prompts with the asymmetric cost ("keeping a wrong comment
   costs seconds; deleting a right one destroys a finding silently"),
   a protected-subject veto (memory safety, concurrency, linkage), a
   style veto, and reasoning-before-verdict field ordering.

## Build order

Three pull requests; each lands and validates before the next.

| PR  | Tickets            | Order inside the PR                                                                                                        |
| --- | ------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| 1   | BOOP-316           | `evidence.ts` → validator input wiring. BOOP-298's parser capture and line matcher are already on `main` (#480).           |
| 2   | BOOP-301           | line-independent key → `pr_findings` migration → `markers.ts` config fingerprint → fail-closed gate in `prior_findings.ts` |
| 3   | BOOP-317, BOOP-310 | `adversary.ts` → new `workflow.ts` sub-stage → prompt framing                                                              |

Current stack: #564 (316) → #565 (301) → #566 (317 + 310). The base
branches enforce the landing order.

**Rationale.** 298 is the substrate every other ticket reads. 316 needs
the snippet before it can extract code at the line. 301's key needs the
snippet to normalise. 317 consumes the evidence pack. 310 sharpens the
prompts 316 and 317 just added, so it goes last.

## Verification

Run only what the change needs, and report exactly what ran.

```sh
make -C apps/runner test              # unit suite (bun; CI equivalent)
pnpm typecheck && pnpm lint           # workspace TS
make -C apps/receiver test && make -C apps/receiver vet   # PR 2 and PR 3
make -C apps/receiver api-drift       # if an endpoint or type moves
```

Node parity is not a Wave 1 gate: `make -C apps/runner test-node` fails on
`bun:test` imports in six pre-existing test files. The bun suite is the
CI gate.

Required new tests: the line matcher (indentation, markers, a moved
line, a snippet that is not in the diff); evidence extraction caps; key
normalisation (a finding that moves still matches); the checkpoint gate
(base-changed, not-ancestor, config-changed all review full); the
adversary drop path; and the adversary verdict/reason round-trip through
migration v38.

### Live smoke matrix (do not skip)

Run the full stack (#564 → #565 → #566) on a scratch PR after deploying
it to a review environment. Record the PR number, head SHA, and the
result of each item.

- [ ] **Moved anchor.** A finding whose snippet moved down the file
      posts at the resolved line, never at the old line or a guessed one.
- [ ] **Unanchorable snippet.** A snippet not present in the diff posts
      summary-only with line `0`; no inline is invented.
- [ ] **First review.** A first review runs full; the checkpoint gate
      does not narrow.
- [ ] **Safe re-review.** A new commit whose previous head is an
      ancestor, with the same base and config, narrows to the delta.
- [ ] **Unsafe re-review.** A force-push, a base-ref change, a
      base-commit move, and a config change each review full.
- [ ] **Kill switch.** `BOOP_CHECKPOINT_ENABLED=0` forces a full review.
- [ ] **Adversary drop.** A challenged finding is dropped or downgraded
      with the reason recorded; a kept finding is still posted.
- [ ] **Adversary failure.** A failed adversary request keeps every
      finding and records `ran: false`.
- [ ] **Evidence pack.** A finding with a real repo path gets code,
      imports, mentions, and dependents; a denied setup manifest is not
      served to the model.
- [ ] **Cost.** The adversary's per-run cost is visible on `/api/stats`
      and stays within the intended envelope.

Static checks do not prove webhook, auth, or Job behavior; say so rather
than implying coverage.

## Risks and rollout

- **Output-contract change (298).** Models vary in snippet fidelity.
  Keep the legacy line-number path accepted; treat a missing snippet as
  the legacy case.
- **Fingerprint migration (301).** Additive only; landed `pr_findings`
  rows keep their old key and are re-keyed lazily. Additive migration,
  never an edit to a landed migration.
- **Prior-finding classifier (301 follow-up).** The ledger key is
  line-independent, but `classifyPriorFindings` still compares path and
  line. A moved finding can be recorded `not-verifiable` even though it
  keeps one row. Tracked in BOOP-381; not a blocker for the ledger
  identity or the re-review gate.
- **Adversary cost and latency (317).** Bounded passes, fail-open,
  behind an env switch default-on like the validator; confirm per-run
  cost on `/api/stats` after it lands.
- **Live platform.** PR 1 rides the existing validator switch
  (`BOOP_VALIDATE_ENABLED` / the verdict decision switch). PR 2 ships
  `BOOP_CHECKPOINT_ENABLED` (default on; `0` or `false` forces a full
  review). Validate with the smoke matrix above, and watch the
  dashboard's drift and cost panels before enabling fleet-wide.
