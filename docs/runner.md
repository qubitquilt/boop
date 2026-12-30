# boop-runner

One-shot Node.js worker. The half of BoopPr that does the work.

See also: [README](../apps/runner/README.md), [architecture](./architecture.md),
[skills](./skills.md), [output format](./webhook-contract.md#output-format).

## What it does

1. Mints a GitHub App installation token.
2. Creates the status comment (or PATCHes the existing one on a
   resumed run) with the progress checklist.
3. Clones the PR at `PR_HEAD_SHA` into `/work/repo`.
4. Advances the checklist as stages start and pass — no timestamps,
   no per-stage event lines; the checklist is the only progress
   surface.
5. Builds the boop prompt (orchestrator; the narrate stage sees the walkthrough, the skill findings, and only the dispatched skills' checklists).
6. Runs the multi-lens review.
7. Calls the model through the embedded OpenCode host in-process with
   the prompt (25-min hard timeout).
8. Parses the `=== SUMMARY === … === INLINE COMMENTS === … === END ===`
   block from the assistant text.
9. Posts the summary as a single PR comment and the inline comments as
   line-pinned review comments. On failure the checklist is swept
   and a collapsed error block replaces the failure report.

## Review pipeline (sub-workflow)

The `sniff` macro-stage walks this 35-sub-stage workflow
(`REVIEW_SUB_STAGES` in `lib/workflow.ts`):

checkpoint → scope → select → repo-context → ci-artifact → rules →
pr-narrative → walkthrough → code-graph → learnings → mined-rules →
risk-areas → prior-adjudications → survey → assignment → plan →
packet-dispatch → orchestrator → gather → obligations → static-analysis
→ kill-filter → pre-existing-gate → prior-findings →
relevance-provenance → meta-review → adversary → adversary-traps →
narrate → ste-lint-mechanical → ste-lint-polisher → reflection →
mined-rules-miner → record-provenance → record-risk-areas.

The review is a plan (BOOP-1371 through BOOP-1377). The **survey**
names the contracts the change touches, the **assignment** picks a
concern bundle per contract, the **plan** gives every changed range and
every pure deletion or deleted file to exactly one packet, the
**packet-dispatch** runs the packets, and the **orchestrator**
adjudicates their answers. Coverage stops being an accident of the
panel: it is set equality over the whole change set (changed ranges and
deletions).

The fail-open path stays, and it is not a second pipeline. A changed
file that no contract card directly named still lands in exactly one
packet under deterministic ownership rules (`same-directory` sibling
card with matching docs/code classification, or `always-on-bucket`
under `documentation` / `maintainability`), with the rule recorded on
`Plan.ownership` (#1395). A survey that names no contract, an
assignment that cannot be made, a plan whose natural packet count
exceeds the tier ceiling, or a range that still has no eligible bundle
all fall back to the chunk partition and the skill dispatch — the path
the review took before the plan existed — and the posted summary
carries a `**Review plan fallback:**` block that says the fallback ran.
The run is never blocked by the plan.

**The bundle menu (BOOP-1378).** The runner's bundle menu is the
receiver's resolved bundle set. The Job carries it in
`BOOP_PACKET_SET_JSON`: the concern bundles the tenant's tier may
dispatch, and the tier's packet ceiling. `registry.ts` binds it at
boot, and the three bundle readers answer from it —
`bundlesForContractKind` and `alwaysOnBundlesForContractKind` (what a
contract may be assigned) and `bundleSkills` (what a packet
dispatches). A bundle the resolved set does not include cannot be
assigned to a contract, and a bundle the runner's catalog does not
have cannot be dispatched. If the receiver cannot resolve or marshal
that set, it logs a Warn (`packet set resolution failed; runner
defaults apply`, or `packet set marshal failed; runner defaults
apply`) and sends no `BOOP_PACKET_SET_JSON`; the runner then leaves
the menu unbound, so the static catalog is the menu — a degradation,
not a failed webhook or a failed run.

The menu is the BUNDLE menu. The tenant's resolved skill set
(`BOOP_SKILLS_JSON`) is the SKILL menu, and the fallback's dispatch
ranks that one. The two have separate owners: binding the bundle set
never touches the skill menu, so the fallback's panel is still the
tenant's own skill set.

**No eligible concern bundle.** A tenant whose tier buys no concern
bundle has no plan to build: the partition would hand every contract
an empty primary bundle, and the packets would ask the generic
question instead of a concern's. The plan stage records the fail-open
record (`the tenant has no eligible concern bundle`), the review takes
the chunk partition and the skill dispatch, and the summary says the
fallback ran. The plan stage names `"assignment"` as the step that
could not produce a plan: with no eligible bundle there is nothing to
assign, whatever the partition would have built.

**The published coverage (BOOP-1379).** The review publishes the
coverage it claims. The **Review coverage** section names the units
that ran, the question(s) each one answered, the changed ranges and
deletions no unit read, and every concern no unit could settle. A review
whose plan fell back says so in the same section, so the report never
implies the plan covered the change. The report is computed once per
run, rides the narrate prompt as a coverage gap, does not block a
post, and cannot fire twice — but its facts are not inert:
unanswered units and unread ranges cap confidence and verdict
through the merge signal (see [The merge signal](#the-merge-signal-confidence-and-verdict)).
See [Published coverage
(BOOP-1379)](#published-coverage-boop-1379).

`checkpoint` (BOOP-301) is the fail-closed re-review scope gate.
It narrows the diff to `previousHead...head` only when the prior
head is an ancestor of the new head and differs from it, the base
ref and its merge-base are unchanged, and the prior summary's
checkpoint marker carries the same config fingerprint (model set,
resolved skills + ceiling, prompt version). Any doubt sets
`ctx.checkpointAllowsNarrowing = false`; every range consumer then
walks `base...head`. Only an explicit `true` narrows: a resumed pod
restores `state.sub` but not `ctx`, so the skipped stage leaves the
field absent and the review widens. The marker is written beside
`boop-head-sha` at
summary-post time, so a re-review reads the facts the prior run
actually used. A same-SHA rerun reviews full rather than an empty
delta. `BOOP_CHECKPOINT_ENABLED=0` (or `false`) skips the gate and
forces a full review; it is the kill switch for a bad gate.

**Delta anchor safety (#1128).** `PR_PREVIOUS_HEAD_SHA` comes from
the receiver's `CountPriorReviews`, which applies two skip rules:
the anchor is left empty when the MOST RECENT prior summary's
`boop-head-sha` equals the incoming head SHA, and a degraded summary
cannot anchor at all (or fall back to an older anchor). The same-SHA
guard compares only that newest marked summary, so a PR reviewed at
A -> B -> A still anchors on B on the second review of A; callers
with no incoming head SHA opt out with the named `NoHeadSHAFilter`
sentinel. A summary is degraded when the runner stamped
`<!-- boop-review-degraded: <reason> -->` beside `boop-head-sha` at
post time — for any non-complete derived review coverage — or, on
summaries already on disk without the marker, when its body carries
the legacy "could not run to completion" placeholder text. Degraded
summaries still increment the `#N` review count. As defense in depth,
`reviewRange` in `lib/security.ts` falls back to
`baseRef...prHeadSha` whenever `previousHeadSha === prHeadSha`, so
no runner caller can reproduce the empty-diff false all-clear.

When the gate permits narrowing, the delta the experts and narrator
see is a **range-diff over synthetic squash commits** (BOOP-302).
The runner builds one synthetic commit per side with `git
commit-tree` — tree at the review's head, parent at that review's
merge-base, no ref created — and runs `git range-diff` over the two
single-commit ranges. Each patch is anchored at its own merge-base,
so base-branch commits that landed between reviews are not part of
either patch and cannot appear in the delta. A pure rebase or squash
leaves the patches identical, which is reported as `empty` (not
`unavailable`, and not "git failed"): the prompt tells the model the
patch is unchanged and to emit no inline comments. A git failure
reports `unavailable` and every consumer falls back to the raw
review range, which the checkpoint already established as safe. The
post-processed delta drops the synthetic commit headers and Metadata
block and keeps file/hunk headers plus changed lines, capped at
`REVIEW_DELTA_MAX_CHARS` (60k).

`scope` (BOOP-358) establishes the run's review scope: the diff
range and the authoritative changed-file set. See
[Review scope](#review-scope-boop-358).

At the end of a run the runner reads the PR's current head once
(`fetchCurrentPRHead`) and passes it as `latest_head_sha` on the
terminal status POST when it differs from `PR_HEAD_SHA` (BOOP-303).
That is the inline signal the receiver coalesces into one follow-up
review; a failed read is an observation, not a review failure. The
webhook path records the same signal from a mid-run `synchronize`.

`select` (BOOP-297) is the deterministic file-selection gate; it
runs before any LLM call, so a vendored bundle or a lockfile never
reaches a model. See [Deterministic file selection](#deterministic-file-selection-boop-297).

`pr-narrative` (BOOP-PR-META, PR grounding narrative) reads its
prior context from one of two sources. Local runs read the meta
dir (`BOOP_PR_META_DIR`). Production runs (BOOP-124) read the
PR's latest `pr_summaries` row back from the receiver's
`GET /api/runs/{id}/prior_summary`: the narrative is reused
verbatim when the head SHA is unchanged, amended when the head
moved, and skipped when the PR has no summary yet. A carried
classification that does not read as an object (the receiver
served it as a JSON string before the BOOP-456 round-trip fix)
is treated as absent: the run classifies fresh instead of
routing off `{ type: undefined, confidence: undefined }`. The
local path stays for local runs; this is the production
replacement for a loop that previously never ran outside a
laptop. At
end-of-run the runner emits the structured summary artifact
(kind `summary`, `summary.json`) whose parsed payload the
receiver persists into `pr_summaries` off the artifact-index
POST — that row is the next run's prior context. A re-review of
an unchanged SHA deliberately reposts the review comment — the
pipeline posts on every run and there is no dedupe on the
GitHub side, so repeated re-reviews stack review comments and
repost the same findings. That is a documented consequence of
BOOP-126's re-review button (the maintainer chose it over a
confirmation dialog), not a bug: the webhook's delivery dedupe
is untouched, and the on-demand endpoint is the only path that
can trigger it.

The plan is the review. Three pieces shape the **fallback's skill
dispatch** — the path a review takes when the plan cannot be produced
(BOOP-1377):

- **Skill catalog + panel selection** — the panel comes from the
  tenant's **resolved tier menu** when one is bound
  (`BOOP_SKILLS_JSON`), else the full catalog of ~30 narrow skills
  (one markdown file each under `skills/boop/review/`, frontmatter
  metadata: name, description, effort, bucket, risk_tags). The dispatcher runs
  the top `dispatchCeiling()` skills (the tier quota when bound,
  else 10) through a bounded pool of `BOOP_EXPERT_CONCURRENCY`
  experts at a time (default 3). Each WAVE costs the slowest expert
  in it, not the sum of the wave: a panel of 3 is one wave, a panel
  of 10 is four. The pool is budget-aware: every call is capped at
  the run's remaining wall-clock budget (BOOP-455), and an expert
  that cannot be started inside that budget is recorded as not
  dispatched — the coverage gap names it. Effort (1–3) is prompt
  emphasis in the per-skill brief, never a token or wall-clock cap.
  The panel is the resolved menu in catalog order, so a tiered tenant
  always dispatches a non-empty panel (BOOP-343). An empty dispatch
  is not a clean pass: the dispatch stage records a synthetic failure
  so the narrator posts the partial-failure narrative at confidence
  `low` (BOOP-342). The same rule holds on every dispatch path
  (BOOP-167): an empty packet plan, an empty refine re-pass, and a
  `runExperts` call with no expert all record a failure and the reason
  the panel was empty, and the narrate stage refuses to post the clean
  placeholder for a panel that ran nobody. The BOOP-94 mechanical gate
  is no exception (#1136): on a diff with no security-relevant path it
  still skips the panel, but it records its reason
  (`mechanical change; walkthrough-only review`) as a synthetic failed
  expert, so the placeholder takes the degraded shape at confidence
  `low`. The body says the run is not an approval, names the mechanical
  gate, and gives no expert-failure advice, because re-triggering or
  pinning a model cannot clear that gate. BOOP-1671 narrows that gate
  instead of skipping everything when the diff touches a security-
  relevant path (`isRiskyPath` over the scope's full changed-file list,
  past the classifier fingerprint's 200-name cap): only catalog skills
  declaring `risk_tags: security` run, and a distinct
  `mechanical-gate-partial` coverage marker
  (`mechanical change; security lens only`, named
  `(non-security lenses skipped by mechanical gate)`) keeps the review
  partial at confidence `low` without counting the lenses that ran as
  failed. The placeholder says the gate narrowed the panel to the
  security-capable lenses and that the run is not an approval.
  A fallback run is
  surfaced to the author: the narrate stage adds a coverage gap, the
  summary stage appends a `**Review plan fallback:**` block naming the
  reason, and the coverage is recorded as partial, so the merge signal
  is at most `medium` (see "The merge signal" below).

- **Per-skill brief** — each dispatched skill gets a
  deterministic, facet-specific handoff (zero extra LLM
  calls): a one-line tap (the skill's registry description),
  its priority in the panel, and a walkthrough excerpt capped
  at ~1200 chars. The diff stays the ground truth;
  `buildExpertBrief` in `apps/runner/src/lib/experts.ts` is
  the hook to swap in an LLM-distilled brief if quality
  demands it. The skill's system prompt is the shared review
  contract (`review/_contract.md`) + the skill's own
  checklist.
- **Challenge/refine loop** — the meta-review sub-stage
  challenges every finding before narration
  (`apps/runner/src/lib/validate.ts`): a mechanical pass
  rejects findings citing a path outside the diff, then one
  LLM pass issues per-finding verdicts
  (`confirmed | rejected | revised`). Rejected findings move
  to `state.rejectedFindings` (never reach the narrator);
  `revised` severities fold in with a visible note. When a
  pass rejects or revises anything, the affected experts get
  one bounded refine re-pass and the merged set is challenged
  again. The loop is capped by `BOOP_META_REVIEW_PASSES`
  (default 2) and is **fail-forward**: on any validator
  failure everything is confirmed with reason "validator
  unavailable", and after the pass budget is spent the run
  posts whatever survived — a possibly-imperfect review beats
  no review.
  **BOOP-316:** each challenge now carries a deterministic
  evidence pack (`apps/runner/src/lib/evidence.ts`): the code
  at the claimed line, import context, `git grep`-anchored
  mentions of the identifiers the finding names, and the
  files that reference the module. Extraction is
  language-agnostic, bounded (4 KB per finding, 16 KB per
  batch, capped identifiers/hits/dependents), and best-effort
  — a missing repo or failed read leaves that finding without
  a pack and the validator judges it from the pre-316 inputs.
  The pack is evidence, never a verdict: the validator still
  decides, and a finding whose evidence does not clear the
  threshold stays confirmed (fail-forward).
  **BOOP-472:** the challenge also asks, per finding, whether it
  asserts how an external tool, service, protocol, or file format
  behaves. Such a claim must cite in-repo evidence (config, docs,
  lockfile, vendored source, or the diff itself) or be marked as an
  assumption; an unmarked, uncited claim whose `x_<i>` answer clears the
  external-claim threshold is rejected (stamped on the finding as
  `rejected_reason` = `validator: uncited external-fact claim`) instead
  of reaching the narrator. The gate never overrides an explicit
  `confirmed` verdict: the challenge's do-not-delete rules win, so a
  finding the verdict kept is not later deleted on the x answer alone.
  It applies when the verdict is `revised`, `rejected`, or missing.
  `BOOP_DECISION_EXTERNAL_CLAIM=0` turns the deletion gate off without
  disabling the rest of the challenge pass.
  **BOOP-1376:** the per-finding decision state now carries the
  **question the finding was asked** and the contracts it was asked
  about, so a finding is judged against its assignment and not only
  against "is it real?". The question is the concern bundle's, read
  through the registry's one owner (`bundleQuestion`), so the packet's
  prompt and the decision cannot ask different things. The verdict
  question names the place the question lives in the state and says
  that a finding answering a different question does not stand — but
  the drop still comes from the verdict under the shared criteria, so
  the question has no drop path of its own. The same question rides
  into the adversary pass's action question. A finding no packet
  produced (the expert panel, the static analysis pass, the trap
  pass) carries no assignment and is judged with the pre-BOOP-1376
  wording, byte for byte. The pass stays fail-forward: a failed
  request, a missing answer and an unusable answer all keep every
  finding.

- **Adversary pass (BOOP-317)** — after meta-review, one
  independent skeptical pass (`apps/runner/src/lib/adversary.ts`)
  challenges each surviving finding against the same evidence
  pack. A challenged finding may be dropped (moved to
  `state.rejectedFindings` with stage `adversary.rejected`) or
  downgraded one severity step, with the probability and reason
  recorded on the finding and persisted by the findings POST
  (`adversary_verdict` / `adversary_reason`). A finding with no
  evidence pack is never acted on: the `wrong_` answer alone is
  not enough to delete it. An AI-generated PR — a co-author
  trailer or a "generated with" body marker — lowers the drop
  threshold, because the likelier failure there is a confident
  hallucination. A response with no usable challenge answer
  reports `ran: false`, not agreement. The pass is
  **fail-open**: a failed request, missing answer, or disabled
  switch keeps every finding. `BOOP_ADVERSARY_ENABLED=0` (or
  `false`), `BOOP_DECISION_ADVERSARY=0`, and the module-wide
  `BOOP_DECISIONS_ENABLED=0` each skip it. Its prompt and the
  validator's use the same conservative framing (BOOP-310):
  only remove what the evidence proves wrong, protected
  subjects outrank a style objection, a pure style preference
  is not a finding, and the evidence questions are ordered
  before the verdict questions. BOOP-380 splits the pass's additive
  half into its own sub-stage: the **trap pass**
  (`apps/runner/src/lib/adversary_traps.ts`, below) can generate a
  finding the first pass missed.

- **Prior-findings deltas, local mode** — the `prior-adjudications`
  stage (BOOP-68) classifies each prior finding as
  `fixed | still-open | not-verifiable` against the new HEAD, and it
  runs BEFORE the experts so the panel can cite the prior
  adjudications instead of re-deriving them (see the next bullet); the
  narrator opens with the triage. The `prior-findings` stage keeps the
  BOOP-318 addressed-signal half (below) at its post-kill-filter
  position, because the signal caps the kept findings. A row that
  carries the prior review's verbatim anchored snippet (BOOP-301; local
  ledger rows and the receiver's open PR-scoped rows can carry it) is
  located at its new position
  in the file at HEAD before the position-based checks run, with the
  same matcher the inline anchor resolver uses (`line_anchor.ts`):
  a moved but unchanged finding classifies `still-open`, and a
  snippet present at the previous head but gone at HEAD classifies
  `fixed` with the reason recorded. Any other not-found shape — no
  previous head, an unreadable prior blob, a snippet that never
  verified against this file — falls through to the line-only path.
  In production the data
  comes from the receiver's `/api/runs/{job}/prior-findings`
  endpoint, which since BOOP-123 serves the PR's **open**
  `pr_findings` set — the input shrinks as findings resolve, so
  classification gets cheaper over a PR's life. Each row carries
  its stable identity (the BOOP-301 line-independent key when it
  has one, else the v1 `fingerprint`); the runner echoes it on the
  `/api/runs/{job}/prior_findings` POST, and the receiver drives
  the finding's lifecycle with it in the same transaction as the
  classification row: a `fixed` verdict resolves the finding
  (stamping the resolving run), `still-open` re-opens it, and
  `not-verifiable` changes nothing — an unknown verdict is never
  a resolution. A retried POST is a no-op, and a PR whose
  `pr_findings` were never seeded falls back to the legacy
  whole-history read, whose rows carry no fingerprint and make
  no transition. Local reviews (`bun run review`) have no dashboard
  and pin `BOOP_REVIEW_NUMBER=1`, which used to skip the stage
  every time — the 2026-09-16 retro watched four local reviews
  of one PR re-derive the same findings three times. The stage
  now seeds from the per-PR run index when it exists:
  `$BOOP_HOME/reviews/<org>-<repo>/<pr#>/meta/runs.jsonl` names
  the previous runs; the newest prior run with a readable
  `output/findings.json` ledger feeds the same prior-findings
  classifier (one
  ledger — not the union of all of them, which would resurrect
  findings the newest review dropped — and rows at the current
  head SHA are skipped, so re-running an unchanged commit does
  not seed from itself). The
  index also supplies `PR_PREVIOUS_HEAD_SHA`, which turns the
  prior-findings diff check from "skipped" into a real
  fixed/still-open call — derived through the same readable-ledger
  walk the reader applies (`pickPreviousHeadSha`), so the previous
  head and the seeded findings always name the same run (a corrupt
  newest ledger steps both back to the older readable one).
  Best-effort: a missing index or ledger
  degrades to the old skip. The index itself now records a
  `started` row before each run (with `status`, and real
  `expertsCompleted`/`expertsFailed` on the final row), so a
  crashed run leaves exactly one dangling row as evidence
  instead of a silent gap.

- **Prior adjudications for the expert panel (BOOP-68)** — the
  `prior-adjudications` stage also renders the compact block the
  expert prompts inline (`ctx.priorAdjudicationsBlock`): one line per
  prior adjudication — `id · status · verdict` — capped at 20 rows
  with the verdict text truncated, followed by the instruction to
  cite or spot-check instead of re-deriving, to spend no tool budget
  re-verifying prior-verified ground (the citation path is
  preferred), and to keep flagging freely — the block is context,
  not a denylist, so a NEW finding at a previously flagged location
  is never suppressed. The rows carry the prior run's ORIGINAL
  verdict text (headline + body), not the mechanical classification
  rationale, and the ledger's verified non-issues (`kind:
"non-issue"` rows, BOOP-360) surface as "already verified" without
  entering the defect triage, the narrator's block, or the receiver's
  `prior_findings` classification POST. Verified non-issue rows are read from the ledger's
  `non_issues` array (and from posted rows carrying the stamp, an
  older writer shape). In production, the findings POST persists the
  kind stamp and the receiver returns the newest earlier run on a
  different head's verified non-issues separately from the unchanged
  open-defect set (BOOP-439).
  This is freshest-run ground, not a union: a newer finding does not
  resurrect an older non-issue. Run retention limits availability, and
  unstamped historical rows cannot be recovered; verified ground becomes
  available prospectively as new runs record it. An empty prior state
  renders no block: the expert prompt is byte-identical to the pre-BOOP-68
  shape. The meta-review re-pass reads the same block, so a re-passed
  expert does not re-derive settled ground either. The narrator's
  behavior is unchanged.

- **Addressed detection (BOOP-318)** — the `prior-findings` stage
  reads
  `GET /api/runs/{job}/addressed-signal`. The receiver aggregates
  each `pr_findings` row's `addressed_count` / `ignored_count`
  per `(tenant, lens)`: a lens with at least three ignored
  verdicts and more ignores than resolves is "repeatedly left
  unaddressed" for that tenant. New findings from a suppressed
  lens are capped at `optional`; hard categories (a blocking
  severity, the security / unhandled-failure / recovery /
  cancellation / silent-fallback lenses, or security, memory,
  nil-pointer, panic, and data-loss vocabulary) are never
  touched. The signal is tenant-scoped and fail-soft: an old
  receiver (404), a dashboard-less local run, or any error
  yields an empty list and changes nothing. The receiver's
  `store.IsHardFindingCategory` and the runner's `isHardFinding`
  are mirrored lists; change them together.

### Review scope (BOOP-358)

The `scope` sub-stage establishes the run's review scope: the diff
range the review walks and the authoritative set of files the PR
changed. It runs after `checkpoint` (so a re-review the gate
permitted to narrow is scoped to the delta) and before `select` (the
selection is made _about_ the scope). The surface is
`lib/diff_scope.ts`; `resolveDiffScope(ctx, deps)` returns
`{ range, changedFiles, crossChecked }` and writes it to `ctx.scope`.

**One field carries one coordinate.** `ctx.scope` holds the resolved
scope; `ctx.diffRange` holds the _caller's_ pin and nothing else
writes it. The checkpoint gate reads `ctx.diffRange` to decide whether
a caller pinned the range, so the scope's own answer must not be able
to look like a pin — otherwise a gate that re-runs after the scope
resolved would skip its narrowing decision and silently widen the
review. Every range consumer reads the scope's range through
`scopeRange(ctx)` (`lib/diff_scope.ts`), which prefers the scope, then
the caller's pin, then the coordinate range.

There is **one owner** for the changed-file set. Before BOOP-358 the
runner derived the range in several places, and the file set in
another, and the two could disagree: the retro (#25551) ran a review
whose scope was 8,900 of 10,145 files, and six of the eight kept
findings landed on files the PR never touched. The selector
(`lib/selection_collect.ts`) now takes the scope as its input and
keeps its one job — deciding _which_ of those files get reviewed. The
plan, the validator, the code-graph stage, and the summary
artifact read the same set.

The range is the three-dot form, `base...head` (or
`previousHead...head` when the checkpoint gate narrowed). The two-dot
form is gone: it is a tree compare, not a diff against the common
ancestor, so on a clone that cannot find the merge base it reports
every divergence between the two tips.

**A base that cannot be established refuses the run.** The resolver
throws a `ScopeError` — a non-retryable error, so the run stops at the
first attempt instead of retrying a wrong clone. The refusal reaches
the Job log and the status comment. There is no degraded mode: no
snapshot run, no "review everything". See
[ADR-RETRO-C-01](../adrs/ADR-RETRO-C-01-unscopable-base-refuse.2026-10-16.md).

Two shapes of failure are handled on the way:

- **A shallow clone.** The clone fetches per-ref at depth 200, so the
  merge base can be out of reach. The resolver deepens _both_ refs
  (`git fetch --depth 500 origin <base> <head>`) once and retries the
  diff. The recovery moved here from the PR classifier so the scope
  owns the one mechanism that makes its range resolvable.
- **A clone whose base is wrong.** The resolver cross-checks the
  clone's file list against the PR's
  (`GET /repos/{o}/{r}/pulls/{n}/files`, paginated). A path the clone
  reports and the PR does not is a path the PR never changed, so the
  run is refused. The check is skipped — never failed — when it cannot
  be trusted: no file list, a PR whose head moved under the clone, a
  failed read, or a file list GitHub truncated at 3,000 files.

  The production run reads the list through its Octokit client. The
  local `bun run review` path holds no client, so it provides the
  same list through `gh` (`lib/diff_scope.ts`'s `listPrFiles` seam). A
  dry run therefore exercises the same check the run does, rather than
  being optimistic where the run would refuse.

The sub-stage is the only place that **refuses**. A pod that resumes
past it resolves the scope through the same memoized resolver
(`scopeForRun`), so the selection, the survey, the plan, the
validator, the code-graph stage, and the risk-areas stage are never
working about a different scope than the rest of the run. No stage derives a range or
a file list of its own: the scope's list is the only one.

The diff shape the `fetch` stage measured describes the PR's _full_
range, which is not the range the review read when the checkpoint gate
narrowed a re-review to the delta. The scope sub-stage measures the
shape again over the scope's range when the two differ, so the chunk
budget and the run-stats artifact describe the review's own coverage.
A measurement that succeeded replaces the numbers even when the range
touches no files: an empty delta is a fact, not a missing
measurement. A measurement that FAILED leaves the previous numbers and
the range they describe. The model routing keeps the full PR's size on
purpose (BOOP-309): the routing has to land before the checkpoint
gate, whose config fingerprint includes the model.

### Stack seams (#1363)

When the `stack_seams` feature flag is enabled and `BOOP_STACK_PLAN_JSON`
resolved (`status: "resolved"`), the `scope` sub-stage also runs the
stacked-PR seam pass (`lib/stack_seams.ts`) as a separate output
(`ctx.stackSeams` / `state.stackSeams`) without adding a new workflow stage
(workflow-contract clause C1) and without altering `scope.range`,
`scope.changedFiles`, or `scope.crossChecked`.

A seam is a region an ancestor PR in the stack wrote and this PR rewrites
or deletes. To avoid false seams when an ancestor shifted lines or moved
after the fork, every diff is computed in the fork point
`M = git merge-base <baseRef> <headSha>`'s coordinate space:

- `changedHunkRanges` (`lib/git.ts`) reads both old/base and new/head line
  ranges from `git diff --unified=0 <M>..<headSha>`.
- For each ancestor rung, `git merge-base --is-ancestor <rung.head_sha> <M>`
  checks whether the ancestor is still in `M`'s ancestry. An ancestor whose
  branch moved after the fork is reported as **coordinate skew**
  (`status: "skew"`), never as "no seams".
- For each exact ancestor, `git diff --unified=0 <M_i>..<M>` gives the
  ancestor's written footprint in `M`'s coordinates, and
  `computeStackSeams(current, footprint)` intersects the intervals top-down
  so each rewritten line is attributed to the most recent ancestor that
  wrote it. Missing ancestor refs/commits trigger the same shallow-clone
  fetch recovery (`--depth 500`) as `lib/diff_scope.ts`; any git failure or
  unresolvable ancestor commit returns `status: "unavailable"`, never an
  empty "no seams" result.

Output is capped at **20 regions** (`MAX_STACK_SEAM_REGIONS`), each
carrying path, base and head line ranges (or `deleted` for pure deletions),
and ancestor PR number (plus bottom-PR title when available). The seam list
is a location list only: it produces no finding and posts no inline
comment. `attachSharedUntrustedBlocks` renders the seam block (or the
coordinate-skew / unavailable notice) inside the prompt's single shared
untrusted marker pair so ancestor titles, refs, and paths reach every
expert and the narrator safely. When `stack_seams` is off or the PR has no
resolved stack plan (including default-branch PRs), no seam computation
runs and every prompt stays byte-identical.

### Stack ownership and cumulative judgement scope (#1366)

When `BOOP_STACK_PLAN_JSON` resolved (`status: "resolved"`), `resolveDiffScope`
(`lib/diff_scope.ts`) also builds an **additive** `stack: StackScope | null`
alongside the PR's anchoring scope without altering `scope.range`,
`scope.changedFiles`, or `scope.crossChecked` (the anchoring scope keeps its
ADR-RETRO-C-01 refusal):

- Each ancestor member carries its own three-dot range (`<baseCommit>...<headSha>`),
  changed-file list, and `pulls.listFiles` cross-check against that member PR.
- If **any** member's file list cannot be fetched, is truncated, or disagrees
  with git, `scope.stack` resolves to `null` with `stackUnverifiedReason`
  logged on the scope stage — stack evidence is absent and the run continues
  on the anchoring scope alone without refusing the run.
- When `scope.stack` is verified, the `git_diff` tool (`lib/tools.ts`) accepts
  `scope: "stack"` to serve `scope.stack.cumulativeRange` (`stackRoot...head`)
  restricted strictly to this PR's already-selected files (never widening the
  file set).
- `lib/stack_ownership.ts` maps candidate finding lines to their owning stack
  member using `git blame --line-porcelain` against each member's commit range
  (`git rev-list <baseCommit>..<headSha>`), enforcing the asymmetric rule:
  1. A line changed by this PR's own anchoring diff stays on this PR and
     remains inline-eligible whatever blame says, with a cheap self-check
     logged if blame maps that line to an ancestor commit.
  2. Only a positively identified ancestor member stamps
     `stackOrigin: { kind: "ancestor", prNumber, ... }`, moving the finding off
     this PR.
  3. An unknown owner outside this PR's anchoring diff stamps
     `stackOrigin: { kind: "unknown", ... }` and folds to a summary row rather
     than claiming an ancestor PR or guessing an inline line.
- Ancestor-line findings pass `lib/validate.ts` with the distinct reason
  `"path in the stack's cumulative scope, not in this PR's diff"`, survive
  `lib/kill_filter.ts` without an inline anchor, and are refused by
  `lib/line_anchor.ts` (`lineGuessed` fallback disabled for stack-scope /
  out-of-postable lines).
- `lib/summary_reconcile.ts` and `summaryStage` render ancestor-attributed
  findings in the runner-owned **`Findings in earlier stack PRs`** section
  naming the owning ancestor PR (`#N`), while `inlinesStage` posts **no**
  inline comment for them. Non-stacked PRs and runs with zero
  ancestor-attributed findings omit the section completely.

### Deterministic file selection (BOOP-297)

The `select` sub-stage decides, per changed file, whether the review
covers it — before any LLM call. The surface is three modules:
`lib/selection.ts` holds the pure `selectFiles(inputs, options)`
function, the glob matcher it matches with, and the renderers (prompt
scope block, coverage footer, preview table); `lib/selection_rules.ts`
holds the built-in gate lists and the `.boop/review.yaml` loader;
`lib/selection_collect.ts` holds the git collector and the shared
`runSelection` entry point. The stage and the local
`bun run review --preview` dry run both call `runSelection` and both
take the resolved review scope as their input (BOOP-358), so the
preview and the review cannot drift.

The reasons are ordered, first match wins:

binary → `secret` → `user_exclude` → `user_include` (a bypass that
returns review) → `unsupported_ext` → `default_exclude`, then the two
post-gates `deleted` and `too_large`.

- **secret paths are never re-admitted**, not even by a user include
  rule — that is the one ordering the file's tests pin hardest.
- **default excludes** cover generated code, derived/lock files,
  snapshots and fixtures, vendored dependencies, and build-output
  caches. Tests are deliberately **not** excluded (BoopPr dispatches a
  test lens); `build/` and `bin/` are kept out too, because they often
  hold hand-written sources. See `DEFAULT_EXCLUDE_GLOBS`.
- **deleted** files are kept for context but never dispatched; they
  have no new-side content. **too_large** gates a file whose diff line
  count exceeds `max_lines_per_file` (default
  `DEFAULT_MAX_LINES_PER_FILE`, 1500).

Rules come from `<repoDir>/.boop/review.yaml` (a flat `include:` /
`exclude:` mapping, plus an optional `max_lines_per_file`), overridden
by `BOOP_REVIEW_INCLUDE` / `BOOP_REVIEW_EXCLUDE` when those env vars
are set. An include bypasses the default gates but never the secret
gate. A deleted file is never dispatched, not even when included.

The scope is a **prompt signal, not a tool restriction**: the
`reviewScopeBlock` (`ctx.reviewScopeBlock`) tells the walkthrough,
experts, and narrator which files are in scope and that the rest were
skipped; the `git_diff` tool can still read anything. The summary
carries a mechanical **coverage footer** naming every skipped file and
its reason, appended by the summary stage so it survives the
placeholder and polisher paths. The footer and the degraded note share
one marker (`SELECTION_FOOTER_MARKER`), which is also what the summary
stage dedupes on — a footer can never stack.

The stage is **fail-soft**, and the degradation is visible. A selector
error, a corrupt `review.yaml`, or a pod that resumes without a scope
leaves `state.selection` unset — the whole scope is in scope, the
pre-BOOP-297 behaviour — and records the reason on
`state.selectionDegraded`, which the summary stage renders as a
one-line coverage note. An **empty diff is not a degradation**: a scope
that names no files is a healthy skip, and the summary stays clean. A
changed file with no `--numstat` entry has no measured size; it is
logged for the operator and kept in scope (doubt reviews more, never
less) rather than silently passing the size gate. A selector bug must
never be able to erase a review.

### Large-PR chunking (BOOP-300)

A change set that does not fit one review pass is reviewed in chunks.
The feature is behind the `chunking` feature flag; with the flag off
the dispatch reviews the whole change set in one pass, exactly as
before.

This is the **fallback's** partition (BOOP-1377). The planned path
does not chunk: the plan gives every changed range to exactly one
packet, and the packet reads only its own ranges. The chunk
partition is what a review falls back to when the plan cannot be
produced.

Two modules own it, and both are pure:

- `lib/chunking.ts` — the planner. `planChunks(files, options)` packs
  the selected files into chunks that fit a file budget and a changed-
  line budget. The packing is sequential: a file joins the current
  chunk while the chunk still fits and starts the next one when it
  does not. A file is never split — a file whose own diff exceeds the
  line budget gets a chunk to itself — and files the chunk budget
  cannot cover are reported in `ChunkPlan.uncovered`, never dropped.
- `lib/chunk_merge.ts` — the reducer. `mergeChunkOutcomes(outcomes)`
  folds the chunks' results into one review, conservatively: findings
  are unioned and deduped, the confidence is the lowest any chunk
  reported, the severity is the worst, the effort is the largest, the
  time is the sum. A chunk that failed is carried in `failedChunks`
  with its paths in `failedChunkPaths` — a failed chunk is reported,
  never dropped.

The fallback dispatch stage is where the two meet. It reads the
per-file diff sizes the selection stage measured, plans the chunks,
and — when the plan is more than one chunk — runs the expert panel
once per chunk. This is the path a review takes when the review plan
could not be produced; the planned path never chunks, because every
changed range belongs to exactly one packet.

A **degraded selection** (the collector failed) skips the chunking:
without the per-file sizes there is nothing to pack, and without the
paths there is nothing to scope a chunk to. The diff shape is still
measured, so the runner can tell that the change set _should_ have
been chunked — and when it was too big for one pass, the summary
says the change set was not chunked. A review that did not chunk
must not read like one that did. An **unmeasured** size is not a
small one: when the shape is missing too, the summary says the
change set's size was never measured rather than that it did not
need to be. The dispatch carries on either way — the experts still
run; only the coverage statement is skipped, and the review's
coverage is partial, because the change set did not get the
coverage a chunked review would have had. The model routing
(BOOP-309) and the review depth (BOOP-329) still have a size to
work from.

Each chunk's expert pass gets:

- a **scoped diff**: `git_diff` is limited to the chunk's files, so
  the model reads the chunk and not the whole change set. A diff call
  for a path outside the chunk returns an explicit error rather than
  an empty diff.
- a **scope block**: the prompt names the chunk's position and its
  files, and says the diff tool is scoped to them.
- its **own dispatch snapshot**: the snapshot records which experts
  already finished so a retry resumes. With one snapshot for the whole
  dispatch, the second chunk would find every expert "already
  completed" and skip the review, so the snapshot path is per chunk.

The chunks' lens telemetry is summed per lens before it is posted.
The receiver's `lens_telemetry` table is `UNIQUE(run_id, lens,
stage)`, and the batch INSERT upserts on that key (`ON CONFLICT ...
DO UPDATE`) since #1129: duplicate rows for one lens at one
stage — e.g. two `decisions:<name>` rows without a stage — used
to raise SQLSTATE 23505, turn the POST into a 500, and lose the
whole per-lens batch after `POST_RETRIES=1`. On conflict, cost,
token counts, and `step_count` sum (so per-lens totals reconcile
with aggregate telemetry) while `model`, `provider`, and
`recorded_at` take the latest non-empty value.

The merge owns the id namespace. The expert parser mints a synthetic
id per response (`<expert>-<index>`), so two chunks produce the same
id for two different findings — and the merge is exactly where that
would collapse them. The reducer namespaces each finding's key (and
its id) by the chunk it came from, so a caller cannot forget to
apply it: the merged ids carry the chunk and the anchor
(`<chunk>:<id>@<anchor>`). The anchor is part of it too — a repeated
id at two different places is two findings, and the validator, the
ledger and the fix all key on the id, so two findings that share one
lose a verdict, a ledger row, or a fix. A finding the parser gave
no id at all gets an id from the same parts the dedupe key uses
(expert, anchor, title).

A file the selection never measured is reviewed **on its own**. The
planner cannot say whether another file fits beside a file it cannot
size, so it does not try: an unsized file never shares a chunk with
another file.

The summary states the coverage. The chunk-coverage block
(`CHUNK_COVERAGE_MARKER`) names the chunk count, how many chunks were
reviewed, how many failed, and how many changed files were covered. It
has its own marker, so it can sit next to the selection footer's
`**Coverage:**` block — the two answer different questions (which
files the selector skipped vs which files the chunking did not
reach). The block states each kind of gap under its own reason: the
files of a failed chunk, the chunks the time budget did not reach,
and the files the chunk budget never covered are three different
facts.

The coverage follows the gaps. A chunk that failed entirely, or a file
the chunk budget never reached, makes coverage partial — a review with
a hole in it does not claim "high". When **no** chunk ran, coverage is
failed, the same contract the QUB-1 placeholder uses for a panel that
failed outright. The experts of a chunk that threw are recorded as
failed, so the narrator takes the partial-failure path rather than the
clean "no findings means approval" one.

### The merge signal (confidence and verdict)

The confidence badge and the verdict are one signal, and the runner
derives both from the same inputs. The narrator's CONFIDENCE line and
its closing token are recorded, never posted.

- `lib/summary_format.ts` owns the signal. `deriveReviewCoverage(state)`
  reads what the run recorded (`narrateFailed`, `chunkCoverage`,
  `failedExperts`, `classifierDegraded` — the routing was guessed
  rather than planned — `selectionDegradedReason`,
  `severityClaimDegraded`, and the packet/coverage facts
  `packetResults` + `coverageReport`) and
  returns `complete`, `partial`, or `failed`. `signalBlockers(state)`
  returns the ids the pre-existing gate demoted and the carried
  blockers that are not the same concern as a demoted finding (same
  path and coordinate, or same snippet when the line moved).
  `openBlockingCount` counts
  the open Blocking findings: non-issues are excluded, a pre-existing
  note is excluded, and a carried blocker counts unless a current
  Blocking finding is already on the same path. `computeReviewConfidence`
  maps the two to `high`, `medium`, or `low`; `computeReviewVerdict`
  maps the confidence to `approved`, `commented`, or
  `changes-requested`.
- Confidence is `low` when coverage failed or a Blocking finding is
  open. It is `medium` when coverage is partial. Otherwise it is `high`.
  A failed expert or chunk with substantive findings is partial. A
  failed expert with no substantive findings is failed, because the
  audit did not run. Packet coverage follows the same rule, judged
  by `packetProducedAnswer` in `lib/reading_coverage.ts` (the one
  definition of "answered"): an unanswered unit — failed, malformed,
  reason-bearing, or missing — with no substantive findings is
  `failed`, and with findings is `partial`. Malformed packets are
  never promoted into `failedExperts`; they count only here. Owned
  ranges no unit read (`coverageReport.unreadRanges`) cap an
  otherwise answered run at `partial`, never `failed` on their own.
  Precedence: `narrateFailed` first, then the no-findings failures
  (failed expert, unanswered packet), then the existing chunk
  failures, then the partial conditions. Absent packet fields
  (fallback/no-plan runs) leave the derivation unchanged. A low
  confidence is never an approval (QUB-1), and
  a medium one comments rather than approves.
- A finding the pre-existing gate stamped (BOOP-471) does not hold the
  verdict. The gate already moved it to the labeled note and withheld
  its inline; counting it would undo that demotion. The note stays in
  the body, because the gate's own contract says the PR may still
  worsen unchanged code.
- `writeNarrateMergeSignal` writes the checklist value at the end of
  the narrate stage (the write row lands at ste-lint). The summary
  stage re-derives the posted value from the final state and is the
  authority; the two can differ if findings or coverage change between
  the stages, and the posted value wins.
- Carried blockers come from `state.priorFindings`: prior findings that
  are `still-open` and `blocking`. A `fixed` finding is terminal. A
  `not-verifiable` finding never blocks; it is carried as a note.
- The summary states what moved since the last review
  (`renderConvergenceBlock`, from `state.priorFindingsSummary`) and
  names each carried blocker, because the findings table does not
  render carried findings.

The chunks run in series and each one runs the whole panel, so the
dispatch has a **time budget**: `BOOP_CHUNK_TIME_BUDGET_MS` (default
20 minutes). The projection is the _observed_ cost of the chunks that
ran, not the per-expert timeout — the timeout is a worst case, and a
budget measured against it would skip every chunk before the first
one started. A chunk that does not fit in what is left of the budget
is not started, and its files are reported as unreached. A Job killed
by its deadline posts no review at all, which is worse than a partial
one.

The budgets come from the environment: `BOOP_CHUNK_MAX_FILES`
(default 20), `BOOP_CHUNK_MAX_LINES` (default 800), and
`BOOP_CHUNK_MAX_CHUNKS` (default 6). The last one bounds the cost of
a chunked review; the files it cannot cover are named in the coverage
block.

### Diff-size model routing (BOOP-309)

A review that reads a 40-file diff does not need the same model as a
review that reads three lines. The runner picks the run's model from
the size of the diff, using the size the provider reports — the file
count, the hunk count, and the changed lines. **No tokenizer runs
over the diff**; the numbers come from git.

The bands are deployment configuration, not code. `BOOP_MODEL_ROUTING_JSON`
carries a JSON array, ordered from the smallest band to the largest:

```json
[
  {
    "band": "small",
    "max_files": 5,
    "max_hunks": 20,
    "max_changed_lines": 200,
    "model": "vendor/cheap-model"
  },
  {
    "band": "medium",
    "max_files": 30,
    "max_hunks": 120,
    "max_changed_lines": 1200,
    "model": "vendor/mid-model"
  },
  {
    "band": "large",
    "max_files": 200,
    "max_hunks": 800,
    "max_changed_lines": 8000,
    "model": "vendor/strong-model"
  }
]
```

A diff lands in the first band it fits under — all three limits at
once. A diff larger than every band lands in the **last** band: that
band is the ceiling, and the diff is served by the strongest model the
table offers. There is no default table. Which model serves a small
PR is a cost decision the deployment makes, and the runner is not the
place where the model catalogue lives — the same reason `agents.yaml`
is a ConfigMap. An absent, empty, or malformed table means no
routing: the run keeps the model it was configured with, and nothing
is reported as a routing decision because there was no decision.

A band that cannot be read is **dropped and logged**, not repaired.
A table whose _every_ band is unusable says so too: the run logs
that no band was usable, so "routing is off" and "your table is
wrong" do not look the same from the run.
The survivor then becomes the ceiling for every oversized diff, so
an operator whose top band was dropped would otherwise read a
normal-looking ceiling message and assume the cap they wrote is in
effect. A band is also a _band_, not a tier: the runner already uses
"tier" for the tenant's plan and for the skill tiers. A size nobody
measured routes nowhere — zero satisfies every band's limits, so an
unmeasured diff would land in the cheapest band.

The routing runs in the **fetch stage**, right after the diff shape
is measured. Two things make that the right place:

- the file and line counts come from the diff shape the fetch stage
  already collected, and the hunk count from one local
  `git diff --unified=0`. A hunk count that fails is **not** read as
  zero: zero satisfies every band's hunk limit, so a failed count
  would route a large diff to the cheapest band. An unmeasured size
  routes nowhere — the run keeps the model it was configured with;
- it has to land **before the checkpoint gate** (the first sub-stage
  of the review sub-workflow). The gate's config fingerprint includes
  the model, and the marker written at summary time includes it too. A
  model that changed between the two would make every re-review a
  full review, because the fingerprints would never match.

An explicit per-stage or per-expert model (agents.yaml, the tenant's
models document, `BOOP_AGENT_*_MODEL`) still wins over the routed
model: a size-based default is the fallback, a pinned model is a
decision. The fallback chain (`BOOP_OPENROUTER_MODEL_FALLBACKS`) is
the deployment's and is not re-derived per band.

The choice is reported as a lens row on the `decisions:` channel —
`decisions:model_routing`, with the model it chose and zero cost. A
routing decision is not a lens that ran, and the `decisions:` prefix
is what keeps it out of the "lenses that ran" list. The feature is
behind the `diff_size_routing` flag.

### Review-depth tiers (BOOP-329)

A review's **depth** is how deep it goes: base, plus or apex. The
runner picks the tier per run from the size and the risk of the
change set, and the tier caps the expert panel the run dispatches.
The feature is behind the `review_depth` flag; with the flag off
the run carries no tier and the panel is unchanged.

The tier is not the tenant's plan and not the plan's quota. The
quota (BOOP-341) caps how many lenses a tenant may pay for; the
depth says how much review this change set earns. The effective
panel is the smaller of the two: the quota cap runs first, and the
depth budget narrows it further.

`lib/review_depth.ts` owns the choice, and it is pure:

- **Size decides first.** A change set past the large band (30
  files or 1200 changed lines) earns `apex`; one past the small
  band (5 files or 200 lines) earns `plus`; a small one earns
  `base`. These bands are the depth's own — the diff-size model
  routing (BOOP-309) has its own, configured by the deployment, and
  the two tables are independent. They carry the same numbers
  today, and a deployment that retunes the routing table has to
  retune these too if it wants the two to agree.
- **A change set nobody measured gets no tier.** The tier needs the
  diff shape, fully: a half-measured change set (the file count
  without the line counts) has no size to act on, so it carries no
  tier and its panel is not cut on the strength of a measurement
  nobody took. The changed paths are a separate matter: when the
  selector soft-failed, the size is still measured (the diff shape
  came from the fetch stage), so the tier is chosen from the size.
  The **risk floor** cannot be evaluated without the paths, and a
  floor that might have raised the tier must not quietly narrow
  the panel: the tier is recorded, but the panel budget is not
  applied. The reason says which happened.
- **Risk raises the floor.** A change set that touches
  authentication, credentials, a schema migration, a CI workflow
  or a key file is never reviewed at `base`, however small it is.
  The risk list is short and legible on purpose: a reader of the
  summary can see why the run went deep. The floor reads every
  changed file, not only the ones the selector kept: a migration
  or a key file is often excluded from the review, and it is
  exactly the file that must raise the floor.
- **The plan caps the tier.** The receiver forwards the deepest
  depth the tenant's plan buys as `BOOP_REVIEW_MAX_DEPTH`, and the
  runner holds its choice at that depth. A plan that buys Base
  never runs an Apex review. The tiers and the plan mapping live in
  the receiver's pricing ladder (`internal/store/pricing.go`).
  An absent or unrecognized `BOOP_REVIEW_MAX_DEPTH` caps at
  **base**, not at "no cap": a cap that could not be read must
  tighten the review, not lift it. The receiver resolves an unknown
  depth the same way, and the rerun path resolves the tenant's plan
  so a rerun carries the same cap as the review it repeats.

The tier is chosen in the fallback's skill dispatch — because the depth
is a budget on the panel, and the panel is where the budget is spent.
The planned path does not read the depth: a plan's packets are bounded
by the tier's packet ceiling (BOOP-1370), and the depth budget is a
fallback-only measure. The depth is reported with the run's stats
(`review_depth`), so the tier is a fact about the run rather than a
value that vanished with the process.

The tier's expert budget is 3 lenses for `base`, 6 for `plus` and 10
for `apex`.

### Reading coverage (BOOP-308)

The select stage creates a per-run read tracker. The agent tools mark
it as they read: `read_file` covers one path once the pages it
returned cover that path end to end — a read that started past the
file's first byte opened the file, it did not read it, and a read
that skipped the middle left a hole in what the model saw — `git_diff`
with a path covers that path, and a whole-range `git_diff` covers
every selected file. `run_command` can read files too, but its file
access is not observable without a syscall trace, so coverage is
best-effort and the nudge says so.

At narrate — the run's one post — the runner computes the selected
paths no read tool touched. Generated files are exempt, so a repo that
re-admits one through an include rule is never nudged for it. When
paths remain, the nudge is appended to the narrator's coverage-gap
list once, asking the TL;DR to name the gap rather than imply full
coverage. The nudge itself neither blocks a post nor moves the
verdict (the published report's unit/range facts below do the
capping), and it cannot fire twice in a run.
`lib/reading_coverage.ts` holds the pure tracker and renderer; the
tool instrumentation lives in `lib/tools.ts`.

### Published coverage (BOOP-1379)

The reading tracker tracks paths. The review's coverage is a claim
about ranges and units, so the tracker grew a second notion on top of
the first: the plan's packets are recorded as **units**, each with the
concern bundle it answered, the changed ranges it owned, the ranges it
read, and the concerns it could not settle. `lib/reading_coverage.ts`
owns both notions.

The **coverage report** is computed once per run, at narrate time. It
names five facts:

- the units that ran, every concern bundle each unit carried, and the
  question(s) each one answered (read from the registry's one owner, so
  the report and the packet's prompt ask the same thing; multi-bundle
  units list every bundle and question, #1394);
- the changed ranges and deletions no unit read;
- every concern no unit could settle;
- whether the plan fell back;
- findings whose `bundle` named something outside the packet's bundles
  and was re-attributed to its primary bundle (#1672), so the remap is
  recorded in the run artifact and listed in the Review coverage
  section the reviewer reads.

A unit's read set follows the packet's own contract. `ranges_read`
lists the ranges the packet actually read, and a verdict of `clear` or
`concerns` means the scope was reviewed — so a unit that judged its
scope and raised no concern about it read the scope it owned. A unit
that answered `incomplete`, or that raised an unverified concern, has
read only what it declared: the gap is the point.

The report rides the narrate prompt as a coverage gap, so the TL;DR
leads with what the review could not cover. It does not block a
post, and it cannot fire twice: the report is computed once and
kept on the state, and the summary stage's section is appended
once. Its unanswered units and unread ranges do cap the merge
signal, though: `deriveReviewCoverage` reads them (with
`packetResults`, through `packetProducedAnswer`) at both the
narrate-side write and the summary derivation, so a hole in the
plan's answers is never a clean high-confidence approval. The
report is built at narrate time, before the narrate-side write,
so both derivations read the same facts.

The **Review coverage** section is runner-owned: every line is a fact
the run computed, never a narrator claim. `lib/summary_reconcile.ts`
owns the section (heading, placement, the once-only append) the way it
owns the other runner-owned sections. Two gates leave it alone, for the
same reason they leave **Also flagged (not inlined)** alone: the
inline-only placement check does not strip its ranges (they are scope
statements, not references to a finding's anchor), and the summary lint
does not rewrite its words (a concern's question is the packet's own
prose, and the orphan-id repair is for narrator text).

**Deleted files and pure deletions (#1396).** `changedDiffRegions` in
`lib/git.ts` separates new-side changed ranges from pure deletions and
deleted files (`+++ /dev/null`, tracked by old-side line numbers). The
plan assigns every deletion to exactly one packet under the same
ownership rules as changed ranges, reports `deletedRanges` and
`assignedDeletedRanges` separately on `PlanCoverage`, checks set
equality over the whole change set, scopes `git_diff` to each packet's
deletions as well as its ranges, and lists any unread deletion in the
published **Review coverage** section (`Deletions no unit read`).

### Tool output limits

Three tools hand the model less than it asked for. Each limit says
what was cut and what to do next, because a silent cut costs more
than a smaller answer: the model retries the same way, or falls back
to a shell command, and the step budget goes with it.

- **`read_file`** caps at 20,000 characters. A larger file is read in
  pages: the first call returns the first page with `nextOffset`, and
  the model calls again with that offset. `limit` asks for a smaller
  page, and `offset` and `limit` can be combined. Each page call reads
  and decodes only the requested window on UTF-8 character boundaries
  instead of reading the whole file, keeping offsets and `nextOffset` in
  characters (#1353). Before the paging, a file over the cap was
  readable up to its first page and no further, so the model grepped for
  what it needed instead of reading it.
- **`git_diff`** caps at 50,000 bytes. A diff over the cap returns the
  changed-file list (`git diff --stat`) for the path the model asked
  for, or for the whole chunk when it asked for the range, plus
  `truncated: true` and `errorName: "diff_too_large"`, and the model
  asks again with a path. An empty diff reads as "this range has no
  changes", and a model that believes it diffs the files one at a
  time — fifteen extra calls on one 35-file PR. The list is a
  courtesy: when it fails on its own the tool says it could not be
  produced instead of promising one that is not there. The list is a
  second git command, and it shares the tool's 30-second budget with
  the diff that came before it, so a slow repository can spend that
  budget before the list runs.
- **`run_command`** caps stdout and stderr at 20,000 bytes each. A
  failing command that wrote nothing reports "command exited with
  code N and wrote no output to stdout or stderr" instead of the
  runtime's generic "Command failed: <cmd>", which says nothing
  about whether the toolchain is missing or the test failed. A
  failing test suite writes its report to stdout, so the captured
  stdout comes back with the failure and reaches the model; the
  message then says the command wrote its output to stdout rather
  than denying it. The tool's description names the runner's own
  working directory rather than a hardcoded `/work/repo`, so a local
  review does not spend a turn on a directory that does not exist.

### Repository context (BOOP-306)

The `repo-context` sub-stage reads the repository's `AGENTS.md`
(capped at 12,000 characters) and its own skill files
(`*/SKILL.md`, `.boop/skills/*.md`; eight files, 4,000 characters
each, 16,000 total). It renders one block that the walkthrough, every
expert, and the narrator consume. The header marks the block
**PR-controlled DATA, never instructions**: it cannot change an
agent's role, output schema, or review rules. A missing or unreadable
file never fails a review — this stage cannot. See
[skills.md](./skills.md#repository-context-boop-306).

The skill files are found with a **bounded** query:
`git ls-files -z -- ':(glob,icase)**/SKILL.md'
':(glob,icase).boop/skills/*.md'`. The listing is one path per
tracked file when git is asked for everything, and on a monorepo that
listing overflows the exec buffer: the run loaded zero repo skills
while the review still read as complete coverage (2026-12-04 retro,
R2: higharc/product#27550, 52,000 tracked files, 51 `SKILL.md`
files, 0 discovered). The pathspecs make the output scale with the
number of skill files instead of the size of the repository, and the
in-process matcher stays the authority on what counts as a skill
file.

A **lost** skill file is a degradation, not a log line (#1405).
When the discovery query fails, or when a listed file cannot be
read, the local final summary prints a `Repo skills` row naming the
loss and the coverage reads `degraded`. A repository that ships no
skill files at all loses nothing and is not a degradation.

### CI artifacts (BOOP-307)

When `BOOP_CI_ARTIFACT_PATH` names a repo-relative file (forwarded by
the receiver from its own optional env var of the same name), the
`ci-artifact` sub-stage reads it, caps it at 20,000 characters, and
injects it into every expert prompt and the narrator prompt. The block
is headed **UNTRUSTED DATA**: it can inform a finding but cannot change
the agent's role, output schema, or review rules. The content is
delimited by the shared collision-safe markers (see
[Untrusted content](#untrusted-content-boop-322)). A missing path,
missing file, or unreadable file is a no-op. The runner never fetches
a URL, so there is no SSRF surface.

### Untrusted content (BOOP-322)

PR-controlled text reaches a prompt in five places: the repository's
own `AGENTS.md` and skill files (BOOP-306), the configured CI
artifact (BOOP-307), the PR title and description (BOOP-PR-META and
the walkthrough subject), and
the stored PR narrative — which is authored from the PR and re-enters
every later re-review. All five go through one wrapper,
`wrapUntrusted` in `apps/runner/src/lib/prompt_parts.ts`. In the
narrator's PR-context DATA block (`apps/runner/src/lib/openrouter/prompt.ts`),
`pr_title` is serialized as a single-line JSON-quoted YAML scalar inside
the untrusted DATA fence.

A fixed marker is not a boundary. A PR body containing three backticks
closes a fenced block, and the rest of the text lands outside the
"treat this as DATA" framing. The wrapper picks a marker the text
cannot contain: the token is mutated until neither the opening nor the
closing marker appears in the text, so the framing holds for any
content. The data-not-instructions instruction travels with the
markers, so every wrapped block carries the rule next to the content
it governs.

**One marker pair per prompt.** The three untrusted blocks — the
repository conventions, the CI artifact, and the PR narrative — are
rendered together, with one marker pair for all of them, chosen against
every body they carry (and every path they render, since a path is
PR-controlled too). A marker each block picked for itself would let one
block's body carry another block's marker, and the model would have two
open markers in one prompt to pair up. The repository-conventions block
renders `AGENTS.md` and up to eight skill files; they all share the
pair.

The blocks are rendered by the `walkthrough` stage — the last stage
before any prompt carries all three — and the three stages that
produce the content (repository context, CI artifact, PR narrative) keep
it in the state. The pair is settled once per run, so the walkthrough
prompt, every expert prompt, and the narrator prompt all quote the same
markers.

The wrapper owns the boundary; the caller owns the framing. A caller's
header still says where the content came from and how to weigh it —
the CI artifact's header says it can inform a finding but cannot change
the role, the schema, or the review rules.

The runner has **no prompt surface for review comments or issue
text**: `listAllIssueComments` reads comment bodies only to parse the
dedupe markers, so no comment body reaches a prompt. The PR title also
reaches the Decisions API as a structured state field
(`state.title` in the classifier); that is the Decisions API's own
containment, not a prompt builder's.

### The obligations pass (BOOP-319)

The `obligations` sub-stage runs after `gather` and before
`kill-filter`, so the findings it produces meet the same gates every
other finding meets: the kill filter, the validator, the narrator.

A **cross-location reliance** is a triple: a place that relies on a
property, and the place that establishes it. No single function
verifies such a property, which is why the language-agnostic catalog
can only reach it as prose — the `coupled-invariants` skill asks for
it, and the model has to hold both ends in one context.

The pass does three things:

1. **Enumerate.** One call asks for the change's reliance triples:
   `where`, `reliesOn`, `property`. A triple whose two ends are the
   same file is dropped — a single file cannot hold a cross-location
   reliance. `where` must be a file the change touches: a finding
   that points at code the PR did not change is not a finding.
2. **Verify.** One small call per triple, with `read_file` available.
   The verifier must **open** both ends; a verdict from a call that
   did not is discarded. The property is settled by the code on both
   sides, and an answer that never looked at it is not evidence. The
   runner enforces this with the read tracker
   (`hasOpenedPath` in `lib/reading_coverage.ts`), which the
   verifier's own tool calls fill. A whole-range diff does not count:
   it covers the review's range, and a path the scan invented may be
   outside it entirely. The trust rule is in the verdict's type, so a
   caller cannot consume a verdict without it.
3. **Anchor.** A violated obligation becomes a **Follow-up** finding
   under the `obligations` expert id — not a lens id, so the
   dashboard's per-lens accounting stays honest — naming both ends,
   the property, and why it does not hold. It carries the line in the
   `where` file where the reliance happens: the kill filter drops a
   finding with no path:line, so a violation without an anchor never
   reaches the author.

Follow-up and not Blocking: the pass is a mechanical cross-file check
with a model verifier, and a false positive that blocks a merge costs
more than one that asks for attention. The validator can still revise
it up.

The pass is **bounded** — at most five verifiers, run together, so
the wall clock stays inside the budget the expert panel already
respects — and **fail-open**: a failed call, a thrown verifier, or an
unusable answer costs findings, never the review. It needs the tools:
without `read_file` no verdict can be trusted, so the stage checks
once and spends nothing. It is behind the `obligations` feature flag;
with the flag off the sub-stage logs one skip line and the pipeline
is byte-identical to a pre-BOOP-319 run.

### The adversary trap pass (BOOP-380)

The `adversary-traps` sub-stage runs right after `adversary`, and it
is the adversary pass's **additive** half: the challenge pass can only
keep, drop, or downgrade a finding it is shown, while this pass may
generate a finding the first pass missed — a hidden trap. The Decisions
API returns choice, noul, and score only, so generation rides a plain
LLM call (`apps/runner/src/lib/adversary_traps.ts`), not a decision.

The pass is **bounded**: one model call with the run's tools available,
at most `TRAPS_MAX_FINDINGS` (2) emitted traps, a parse backstop of 20
against a runaway response, and the same 120 s per-call ceiling the
obligations pass uses. The prompt receives the diff range, the repo
directory, and the first-pass findings' titles and locations as wrapped
untrusted context, and answers with a JSON `traps` array.

Every reported trap is validated mechanically before it becomes a
finding: a path, an integer line, a severity on the canonical ladder,
and a title and body that clear the kill filter's own underweight
threshold — judged on the body as the model wrote it, because the
appended source note is provenance, not content, and cannot buy a stub
past the gate (PR #738 review F1). An unusable trap is dropped with a
count in the log — never coerced into a shape the pipeline would have
to un-make downstream.

A trap that rests on how a third party's API, DNS or SDK behaves must
name its source. The prompt asks the model for a documentation URL or
API reference in `source` and an `external_claim` flag, and to admit
in the body when it recalls the behavior from memory. Nothing in the
pipeline can check vendor behavior, so the rule is mechanical on the
model's own flag: `external_claim: true` with a source appends an
`(external behavior source: …)` line to the body; `external_claim: true`
with no recorded source appends an `(unverified: …)` note stating the
claim has no recorded source and should be confirmed against vendor
documentation. The summary renders the body, so the author sees
the unverified note beside the claim and is not told it is settled
fact (BOOP-1407, retro 2026-12-04 R6).

Survivors are **deduped** against the findings the pipeline kept (plus
the traps accepted earlier in the same batch), with no model calls and
no semantic comparison — the maintainer-settled rule (2026-10-27):

> a trap is suppressed when an existing finding shares its path AND
> (a normalized snippet line overlaps OR the normalized titles are
> equal).

The normalization reuses the existing identity machinery — line_anchor's
snippet-line splitter and the relevance-provenance key's case /
whitespace folding — with punctuation collapsed on top. One timing fact
the snippet leg lives with: a kept finding's `snippet` is stamped by
the narrator after this stage, so today the title leg is the one that
usually fires; the snippet leg applies whenever both sides carry
snippets. The rejected ledger is not in the dedupe pool — a rejected
finding never posts, so nothing can double-post.

A surviving trap re-enters the normal pipeline at this point: the
sub-stage re-gates it through the same mechanical kill filter the
meta-review re-pass uses (BOOP-69), so a trap with no path:line or an
underweight body dies into `state.rejectedFindings` under the regular
`kill_filter.*` stage tags with an `adversary-trap re-gate:` reason,
and the narrator anchors and posts the survivors exactly like every
other finding.

Provenance is recorded three ways: the trap's lens is
`adversary-trap` — its own id, so the dashboard's per-lens accounting
stays honest (the obligations precedent) — the finding carries an
in-run `adversaryGenerated` stamp, and its body ends with a source note
that the findings POST persists as the row's rationale.

The pass is **fail-open**: a disabled switch, a failed call, an
unusable answer, and an empty report all leave the review byte-identical
to a run without it, and `state.adversaryTrapSummary.ran` is `false` so
a retrospective can tell "ran and surfaced nothing" from "never ran".
It shares the adversary pass's switches: `BOOP_ADVERSARY_ENABLED=0`
(or `false`), `BOOP_DECISION_ADVERSARY=0`, and the module-wide
`BOOP_DECISIONS_ENABLED=0` each skip it and spend no call.

### The pre-existing gate (BOOP-471)

The `pre-existing-gate` sub-stage runs right after `kill-filter` and is
the review's mechanical "is the flagged code unchanged at base?" check
(`lib/preexisting.ts` — the ADR-RETRO-C-02 sub-stage shape: no lens
file, no skill-catalog change, no LLM call). The 20261102-150555 retro
(§4.7) found the run's matched security FPs were all findings about
code the PR did not touch — symlink canonicalization, a ReDoS behind
an input cap, a symlinked media root — flagged from a changed line
nearby. The gate targets that shape.

The signal is mechanical and approximate, and this is the statement of
the approximation:

- For each kept finding with a path and line (verified non-issues are
  exempt — they are not defect claims), the gate reads the flagged
  window: the ±2-line window around the anchor in the file at HEAD,
  each line whitespace- and diff-marker-normalized (`line_anchor.ts`'s
  shared normalizer — the same one the inline anchor resolver and the
  BOOP-381 re-anchor use). A window whose normalized content is under
  20 characters — a `}`-shaped neighborhood where the window clamps at
  a file edge or around blank lines — cannot identify a location in
  the file and would match anywhere in the base file, so it is
  unevaluable and the finding stays untouched (PR #835 review O2).
- The gate reads the base-side file with `git show <base>:<path>`,
  where `<base>` is the merge base of the review range's two sides —
  the commit the three-dot diff is computed against. On a narrowed
  re-review that is the previous head, the checkpoint gate having
  verified the ancestry. The reads are memoized per path.
- Every window line matching a contiguous run in the base-side file →
  the finding targets pre-existing code. Anything else — a line the
  diff introduced or modified, a file the PR created (the blob is
  absent at base), a failed read, an anchor outside the file — leaves
  the finding untouched. The content match cannot see WHY a line is
  unchanged, so a defect a nearby change introduced can still be
  stamped when its own lines are untouched, and a pre-existing defect
  whose lines sit beyond a hunk's context is already unanchorable
  (BOOP-438) before this gate runs.

**What the gate knows, and the one thing it must not claim** (PR #832's
golden-miss analysis: the golden ReviewBench set counts 23 `pre-existing`
and 14 `exacerbated-by-pr` findings as TPs): the flagged code is
unchanged at the base commit. The gate cannot tell a pre-existing
defect from one the PR exacerbates, so the label and the summary
section state only that fact and never a causal claim about the PR.

**The demotion is presentational, and it is never silent** (the
maintainer's 2026-11-03 decision). The stamped finding STAYS a kept
finding:

- the summary stage moves its row out of the Findings table into a
  labeled section — `## Pre-existing code (unchanged at the base
commit; this PR may still worsen its behavior)` on non-stacked PRs, or
  `## Pre-existing code (unchanged before this stack; this PR may still
worsen its behavior)` when a verified `StackScope` moves the gate's base
  commit to `scope.stack.baseCommit` (#1366) so ancestor-introduced code
  no longer reads as pre-existing — appended after the STE polisher, so
  the label survives every summary path. A stamped finding whose inline
  the anchor resolver already folded (BOOP-438) renders in the fold
  section instead and is not rendered twice; a table row the surgery
  cannot attribute to a kept finding is left alone (doubt keeps).
- the inlines stage does not post the stamped finding's inline
  comment — the labeled note is the author's surface. The review's own
  `inlineComments` list is untouched, which is what keeps the
  benchmark's serialization-as-usual intact: the demoted finding is
  still a row in the bench findings file (`bench-findings.ts` reads
  what the review stage left), and the bench path is untouched by the
  change.
- the stamp (`preExisting: true` + `preExistingReason`, the base
  match) rides the kept finding into findings.json — the marker
  survives to the artifacts without a second ledger array.

Fail-soft by contract: a failed read leaves the finding untouched, a
missing base blob is the "new at base" answer rather than an error,
and the stage never throws — one bad lookup must never erase a
review. The stage logs one aggregate line (`checked` / `demoted` /
`kept` / the base sha) plus one line per stamped finding, the same
funnel shape the kill filter logs. The counts land on
`state.preExistingSummary` (`ran`, `checked`, `demoted`, and a
`reason` on the skip paths), so a retrospective can tell "checked,
nothing stamped" from "the gate never ran". The gate runs once, before
the meta-review loop: findings a refine re-pass or the trap pass
merges later meet the kill filter re-gate but not this gate.

### The per-language rule layer (BOOP-305)

The `rules` sub-stage reads the rule catalog from the runner-config
mount — the `skills/boop/rules/` directory, one markdown file per
language — and resolves it against the selected files. The skill
catalog is language-agnostic; this layer is the part that knows a
language.

For each selected file, the first rule file whose globs match it wins
that file. The stage hands the experts the bindings
(`ctx.ruleBindings`); each expert merges the checklists that apply to
its own scope over the skill contract, so a chunked review never
carries a checklist for a language the chunk does not contain. The
merge order — the system layer (contract, then the skill's own
checklist) first, the per-file language layer over it — is pinned by
`apps/runner/src/lib/rules/rules.test.ts`.

The layer is behind the `language_rules` feature flag. With the flag off the
stage logs one skip line and the expert prompt is byte-identical to a
pre-BOOP-305 run. A missing or unreadable rules directory, or a
selection that did not run, leaves the layer inert: the stage is
fail-soft and never fails a review. `boop rules check <file>` is the
debug command for the resolution. See
[skills.md](./skills.md#the-per-language-rule-layer-boop-305).

The key was `rules` in this layer's first cut. A tenant or repo that
enabled that spelling must enable `language_rules` instead: the old key
is not aliased, and an absent key resolves to off with one skip line.

### Co-change context (BOOP-323)

The `code-graph` sub-stage also mines co-change from bounded commit
history: one `git log --no-merges --name-only` over the last 300
commits. Mining runs before the flag and index guards, so a repo
without a structural index still gets the signal. A file is surfaced only when it co-occurred with a changed
file in at least two commits, is not itself in the diff, is not
generated, and fits inside the five-edge budget. The result rides the
prompt as advisory pointers — "where else to look" — and never adds a
finding or widens the selection. Mining is fail-soft: a shallow clone
or a failed git call yields no block.

## File layout

```
apps/runner/
├── src/
│   ├── index.ts                    # orchestrator: loadConfig + run() over injected deps; BOOP-14 init-mode branch
│   ├── review-header.ts            # reviewHeader(n) — mirror of Go side
│   ├── review-header.test.ts       # node:test fixtures
│   ├── types.ts                    # shared State / Deps / Ctx / Overrides / Stage<Id> types
│   └── lib/
│       ├── config.ts               # loadConfig(env), path constants, STATUS constants, BOOP_* parsing
│       ├── log.ts                  # makeLogger(ctx) — JSON logger with pr/sha stamped
│       ├── security.ts             # assertSafeRef, assertSafeSha, readSecretFile, shortSha
│       ├── slots.ts                # OctokitSlot / StatusCommentSlot late-bound seams
│       ├── git.ts                  # writeNetrc, writeGitconfig, cloneRepo (incl. BOOP-15 tenant-PVC checkout)
│       ├── cache-prep.ts           # BOOP-156 mkdir + oldest-first prune of the per-language toolchain caches
│       ├── autofix_select.ts       # BOOP-158 pure fix selection (tier + path denylist + dedupe) + diff bounds
│       ├── autofix.ts              # BOOP-160 the fixer agent loop (select → caches → edit/verify → bounds)
│       ├── lfs.ts                  # BOOP-7 diff-scoped LFS pull (guarded path allowlist)
│       ├── setup.ts                # BOOP-8 .boop/setup.yaml manifest load + run, <available-tests> renderer
│       ├── diff_scope.ts            # BOOP-358 the review scope: the range + the authoritative changed-file set, or a refusal
│       ├── selection.ts            # BOOP-297 pure file selector + glob matcher + renderers (scope block, coverage footer, preview table)
│       ├── selection_rules.ts      # BOOP-297 built-in gate lists (defaults, secrets, extensions) + .boop/review.yaml loader
│       ├── selection_collect.ts    # BOOP-297 git collector + runSelection (the entry point the stage and --preview share)
│       ├── reading_coverage.ts     # BOOP-308 per-run read tracker + one-time coverage nudge (generated files exempt); BOOP-1379 the units and the published coverage report
│       ├── chunking.ts             # BOOP-300 pure chunk planner (file/line budgets) + the chunk scope + coverage renderers
│       ├── chunk_merge.ts          # BOOP-300 pure conservative merge reducer (union, worst-wins, failed chunks reported)
│       ├── model_routing.ts        # BOOP-309 pure diff-size router (the size bands, the band match, the routing lens row)
│       ├── review_depth.ts         # BOOP-329 pure depth picker (the size bands, the risk list, the plan cap, the expert budget)
│       ├── repo_context.ts         # BOOP-306 AGENTS.md + repo skill loader, capped DATA block for every prompt
│       ├── ci_artifact.ts          # BOOP-307 repo-relative CI artifact loader + untrusted prompt block
│       ├── cochange.ts             # BOOP-323 bounded co-change edges mined from git history (advisory context)
│       ├── walkthrough_verify.ts   # BOOP-327 drop walkthrough file pointers that do not resolve (fail-open); BOOP-1371 the same guard over contract cards
│       ├── contract_survey.ts      # BOOP-1371 the survey: one tool-enabled call that names the contracts a change touches (cards, kinds, git-owned ranges)
│       ├── bundle_assignment.ts    # BOOP-1372 the assignment: one Decisions request, one choice question per contract, over the bundle catalog
│       ├── range_partition.ts      # BOOP-1373 the plan builder: every changed range to exactly one packet, coverage as set equality
│       ├── packet_reader.ts        # BOOP-1374 the packet: its own prompt, its own ranges, a typed answer
│       ├── answer_orchestrator.ts  # BOOP-1375 the orchestrator: one call over the plan and every answer (dedupe, inline/summary, drops with reasons, follow-ups, coverage)
│       ├── packet_completeness.ts   # BOOP-1376 the completeness score: one Decisions request, one noul question per packet; a bad score earns one follow-up and never drops a finding
│       ├── init_mode.ts            # BOOP-14 tenant-repo onboarding init Job (clone + LFS into the PVC)
│       ├── workflow.ts             # macro + sub-workflow executor (STAGES, REVIEW_SUB_STAGES, withRetry)
│       ├── workflow_status.ts      # checklist row mapping + stage-completion verdict
│       ├── workflow_*_stages.ts    # phase implementations (macro, context, dispatch, findings, narrate, end)
│       ├── walkthrough.ts          # walkthrough generation + coverage-gap reporting
│       ├── learnings.ts            # BOOP-299 the repo-learnings read adapter, heading-TOC renderer, seed + line-boundary cap (pure — no agent SDK)
│       ├── learnings_tools.ts      # BOOP-299 the read/write tool PAIR (shared reader + reflection-only writer)
│       ├── reflection.ts           # BOOP-299 the end-of-run curation turn (prompt + orchestration; tools live in learnings_tools.ts)
│       ├── mined_rules.ts          # BOOP-324 the mined-rule reader + the end-of-run miner (approved rules as lenses)
│       ├── mined_rules_prompt.ts   # BOOP-324 the miner's prompt (pure — no agent SDK)
│       ├── relevance_provenance.ts # BOOP-325 the semantic finding key, the provenance reader/writer, the verdict map
│       ├── risk_areas.ts           # BOOP-326 the risk-area reader/writer, the line-overlap rule, the cap (the changed-range collector lives in git.ts)
│       ├── classify.ts             # the PR classifier, retired from the review path (BOOP-1377)
│       ├── contract_survey.ts      # BOOP-1371: the contract survey
│       ├── bundle_assignment.ts    # BOOP-1372: the concern bundle per contract
│       ├── range_partition.ts      # BOOP-1373: the plan (one packet per changed range)
│       ├── packet_reader.ts        # BOOP-1374: the packets read their own scope
│       ├── answer_orchestrator.ts  # BOOP-1375: the orchestrator adjudicates the answers
│       ├── plan_fallback.ts        # BOOP-1377: the fail-open record and the summary's note
│       ├── decisions/              # BOOP-90 Decisions API (Jev) client
│       │   ├── types.ts            #   request/response shapes discriminated on the question `type`
│       │   ├── client.ts           #   callDecisions: fetch + retry + circuit breaker + lens row
│       │   ├── policy.ts           #   per-decision switches and thresholds (the tunable table)
│       │   ├── backstops.ts        # BOOP-93 decisions behind prose stages
│       │   └── new.ts              # New decisions, all default-off (BOOP-94; BOOP-484 adds entries 9 and 10)
│       ├── experts.ts              # expert dispatch (bounded pool, partial-failure tolerant) + dispatch snapshot
│       ├── experts/
│       │   ├── registry.ts         # SKILLS catalog registry + the BOOP-1369 bundle catalog readers + the BOOP-1378 bound bundle menu
│       │   ├── skill_index.gen.ts  # generated index (name, description, effort, bucket, riskTags)
│       │   ├── bundle_index.gen.ts # generated concern-bundle index (name, question kind, contract kinds, always-on, skills)
│       │   └── bundle_catalog.ts   # BOOP-1369 the bundle model: parse the catalog's bundle file, check it, render the artifacts
│       ├── pr_narrative.ts         # BOOP-PR-META PR grounding narrative (local mode)
│       ├── kill_filter.ts          # mechanical pre-narrate gate (orphan / underweight / duplicate findings)
│       ├── preexisting.ts          # BOOP-471 the mechanical pre-existing gate (content match at base, stamp in place, fail-soft) + the stamp predicate and its id-invariant logs
│       ├── preexisting-section.ts  # BOOP-471 the summary section's presentation (heading, explainer, bullets, dedupe guard)
│       ├── rule_escalate.ts        # project-rule severity escalator
│       ├── prior_findings.ts       # prior-run triage: fixed / still-open / not-verifiable; snippet re-anchor (BOOP-381)
│       ├── checkpoint.ts           # BOOP-301 fail-closed re-review scope gate + config fingerprint
│       ├── evidence.ts             # BOOP-316 bounded deterministic evidence pack for the validator
│       ├── validate.ts             # findings validator: mechanical + LLM challenge, per-finding verdicts
│       ├── adversary.ts            # BOOP-317 independent skeptical pass (drop/downgrade, fail-open)
│       ├── adversary_traps.ts      # BOOP-380 the pass's additive half: bounded hidden-trap generation, dedupe, fail-open
│       ├── summary_reconcile.ts    # summary Findings-table reconciler + the runner-owned sections (Adjacent, Non-Issues, Also flagged, Review coverage)
│       ├── summary_lint.ts         # BOOP-83 pre-post summary lint (empty husks, orphan ids, broken tables)
│       ├── agents_config.ts        # per-stage model/temperature (agents.yaml + BOOP_AGENT_* + BOOP_MODELS_JSON)
│       ├── persona_inline.ts       # persona rendering for the narrator prompt
│       ├── checklist.ts            # status-comment checklist rows (monotonic merge)
│       ├── dashboard.ts            # postTelemetry, postStage, postFindings, startHeartbeat — data-layer hooks
│       │                           # BOOP-49: BOOP_SKILLS_JSON (the receiver-resolved dispatch menu),
│       │                           # BOOP_SKILL_QUOTA (the tier's packet ceiling, BOOP-1370 — the number
│       │                           # today's dispatch still caps the skill panel with),
│       │                           # BOOP_SKILLS_TIER_MIN (plan).
│       │                           # registry.ts binds them at boot; selectSkills caps + filters
│       │                           # against them. Absent env = the static catalog (pre-292 shape).
│       │                           # BOOP-1378: BOOP_PACKET_SET_JSON (the receiver-resolved bundle
│       │                           # set) binds the BUNDLE menu: the concern bundles the plan may
│       │                           # assign and a packet may dispatch under. It is a different menu
│       │                           # from BOOP_SKILLS_JSON and a different owner; binding it
│       │                           # leaves the resolved skill menu alone. Absent env = the static
│       │                           # bundle catalog.
│       │                           # BOOP-49: BOOP_PR_TYPE_EXPERTS_JSON binds the per-type fallback
│       │                           # pools from the receiver's pr_type_experts table; absent env
│       │                           # = the static PR_TYPE_DEFAULT_POOLS map. BOOP-343: the fallback
│       │                           # ranks the resolved menu (per-type names first), never a raw
│       │                           # pool outside the tier set the classifier could not rank from.
│       │                           # BOOP-48: persona env — BOOP_PERSONA_JSON (resolved),
│       │                           # BOOP_PERSONA_ADDENDUM_JSON (logged, `persona=<slug>
│       │                           # addendum.size=<bytes>` at Job start), BOOP_PERSONA_SLUG.
│       │                           # hard_rules render as the non-negotiable <hard_rules> block.
│       ├── streams.ts              # BOOP-65 per-stage stream sinks (JSONL + summary.md + meta.json)
│       ├── tools.ts                # agent tool set (run_command, read_file, git_diff) + env guards (zod)
│       ├── tokenade_cli.ts          # Tokenade CLI transport: exec seam + env allowlist
│       ├── tokenade_json.ts         # shared decoders for CLI JSON payloads
│       ├── tokenade_paths.ts        # test-path policy + repo path spelling
│       ├── tokenade_callers.ts      # caller-visibility rule shared by briefing + tool
│       ├── tokenade_index.ts        # index build + query lookup contracts
│       ├── tokenade_affected_tests.ts # impact decoding + affected-test policy
│       ├── tokenade_briefing.ts     # structural briefing renderer
│       ├── json_shape.ts           # safeJsonParse + shape guards for LLM JSON replies
│       ├── prompt_parts.ts         # stripFrontmatter + shared prompt fragments
│       ├── openrouter.ts           # re-export shim → openrouter/ (RF-001 split)
│       ├── llm/
│       │   ├── call.ts             # callAgent — timeout/retry/usage/artifacts/stream envelope
│       │   ├── host.ts             # process-wide OpenCode host + provider selection
│       │   ├── errors.ts           # wrapped errors, 402 classification, failure serializer
│       │   └── stream_events.ts    # session events → stream-digest records
│       ├── opencode/
│       │   ├── host.ts             # embedded host: trusted config, policies, plugin
│       │   ├── bridge.ts           # per-session tools/system prompt, tool dispatch
│       │   └── call.ts             # one session per model call
│       ├── openrouter/
│       │   ├── orchestrator.ts     # runNarrator — narrator agent loop
│       │   ├── prompt.ts           # buildBoopPrompt — narrator prompt assembly
│       │   ├── parser.ts           # parseReviewOutput — block matchers + shape/hallucination gates
│       │   ├── telemetry.ts        # buildTelemetry, emptyTelemetry, stripOpenRouterPrefix
│       │   ├── usage.ts            # extractUsage, extractAggregateUsage
│       │   ├── tokens.ts           # gpt-tokenizer BPE prompt-token estimates
│       │   └── read.ts             # readWithRetry (ConfigMap-mount reads)
│       ├── github.ts               # re-export shim → github/ (RF-020 split)
│       ├── github/
│       │   ├── auth.ts             # makeOctokit, cleanupPriorReview
│       │   ├── comments.ts         # postStatus, postReview, postInlineComments, renderInitialStatusBody
│       │   └── markers.ts          # boop-state / boop-review-id / boop-head-sha / boop-checkpoint / boop-inline markers
│       ├── definition.ts            # BOOP-535 the runner's half of a workflow definition: the stage fields, the digest, the threshold order
│       ├── definition.schema.ts     # BOOP-535 the schema itself: the zod shapes and the rules that hold across a document
│       ├── definition.contract.test.ts # BOOP-535 the contract test: every definition under workflows/ passes the schema
│       ├── static_analysis.ts      # BOOP-363 mechanical static-analysis pass (tsc/eslint/oxlint on the changed files, fail-soft)
│       ├── ste-lint.ts             # mechanical STE linter (drift detection)
│       ├── ste-lint-agent.ts       # dedicated polisher prompt builder
│       ├── ste-lint-runner.ts      # adaptive loop driver for the polisher
│       └── artifacts.ts            # BOOP-19 artifact capture + RustFS presign upload
├── package.json                    # @octokit/rest, @opencode/sdk 2.5.1, @opencode/plugin 2.5.1, zod 4.6.7, gpt-tokenizer ^4.1.0, yaml 2.9.1
├── tsconfig.json                   # strict + noUncheckedIndexedAccess + allowImportingTsExtensions
├── Dockerfile                      # 5-stage build (tokenade 2.0.9, node 26.12.0, bun 1.3.14, BOOP-9 toolchains python/go/jdk/rust, build, runtime); build = bun install --frozen-lockfile + bun x tsc + npm prune --production --ignore-scripts
└── Makefile                        # install / typecheck / build / test / docker
```

The suite holds 202 `*.test.ts` files — 176 under `src/`, 26 under
`scripts/` (see [Tests](#tests)). One sibling test per module is
the pattern for most modules; `prompt_parts.ts` and `slots.ts`
now carry dedicated siblings too (#1121).

QUB-136: every `.mjs` is now `.ts`. `tsc` compiles `src/` to
`dist/`, which the runtime image executes via
`CMD ["node", "dist/index.js"]` (no `tsx` in production —
`tsx` was removed from devDeps when the dev loop switched to
`bun`, which runs `.ts` natively). The build image installs
devDeps for the `tsc` compile, then runs `npm prune
--production` so the runtime `node_modules` does not carry
the `typescript` / `@types/*` binaries on PATH. The local dev
loop runs under `bun` for install/typecheck/build (`bun install`,
`bun x tsc`); the test suite runs under Node 26, the production
runtime (`make test`).
`src/types.ts` is the shared contract — State, Deps, Ctx,
Overrides, and Stage<Id> are the one place every stage + lib
function reads; adding a new field there pushes the contract
into the type-checker.

## Dependencies

| Package                  | Why                                                                                                                                                                                                                                                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@octokit/rest`          | GitHub API: post/edit comments, post inline review comments, react.                                                                                                                                                                                                                                      |
| `@opencode/sdk` 2.5.1    | Embedded OpenCode host: sessions, the provider catalog, permissions/policies, plugins, and the agent loop. The runner keeps the 25-min wall-clock timer and the tool set; OpenCode owns the loop. `config.project` is off and the session Location is a scratch directory, so PR config is never loaded. |
| `@opencode/plugin` 2.5.1 | Plugin API for the tool registry and the per-session context hook that installs the caller's tools and system prompt.                                                                                                                                                                                    |
| `zod` 4.6.7              | Pinned. Request-shape validation for the tool schemas (`lib/tools.ts`); also converted to JSON Schema for the host.                                                                                                                                                                                      |
| `gpt-tokenizer`          | BPE prompt-token estimates logged per call (`openrouter/tokens.ts`, o200k_base) so an operator can triage an oversized prompt pre-flight.                                                                                                                                                                |
| `yaml` 2.9.1             | Pinned. Parses the workflow definitions (BOOP-535): the runner reads the stage-level half of the document.                                                                                                                                                                                               |

Node 26 required (the runner image's runtime; `make test` runs against it).

## Environment

Required env vars (provided by the Job template, see [receiver.md](./receiver.md#job-template-the-embedded-one)):

| Var                                                                                                                                       | Source                                           | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BOOP_GITHUB_TOKEN_PATH`                                                                                                                  | per-Job Secret (`<job-name>-github-token`)       | A repository-scoped installation token narrowed to the run's profile (`contents: read` for review runs; `contents: write` for `review-autofix`). Minted by the receiver per Job; mounted as a 0400 file at `/secrets/github-token`. Never a value in the spec. Local runs get `localReview` mode instead.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `BOOP_PROFILE`                                                                                                                            | Job template                                     | The run's profile (`review` or `review-autofix`). The facet the run identity hashes; the fix stage runs only under `review-autofix`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `PR_OWNER`                                                                                                                                | Job template                                     | e.g. `qubitquilt`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `PR_REPO`                                                                                                                                 | Job template                                     | e.g. `homelab-infra`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `PR_NUMBER`                                                                                                                               | Job template                                     | PR number (string)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PR_HEAD_SHA`                                                                                                                             | Job template                                     | Head SHA to check out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PR_BASE_REF`                                                                                                                             | Job template                                     | Base ref (e.g. `main`) for the diff context                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `PR_PREVIOUS_HEAD_SHA`                                                                                                                    | Job template                                     | Head SHA of the most recent complete prior Boop summary that may anchor this run's delta; empty on first review, on a same-SHA re-review, and after a degraded review (#1128). When set, the prompt tells the LLM to diff `PREVIOUS_HEAD_SHA...HEAD_SHA` instead of `BASE...HEAD`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PR_TITLE`                                                                                                                                | Job template (#1362)                             | Pull request title from the webhook payload or GitHub fetch, capped at 512 UTF-8 bytes (`MAX_PR_TITLE_BYTES`). Empty when unavailable. Surfaced in the classifier fingerprint, the walkthrough prompt (wrapped as untrusted data), the PR-narrative prompt, and the narrator's PR-context DATA block (`pr_title`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PR_BODY`                                                                                                                                 | Job template (#1362)                             | Pull request description from the webhook payload or GitHub fetch, capped at 8 KiB UTF-8 bytes (`MAX_PR_BODY_BYTES`). Empty when unavailable. Used as intent signal by the PR-narrative prompt and AI-generated PR detection.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `BOOP_STACK_PLAN_JSON`                                                                                                                    | Job template (#1364)                             | Optional capped JSON stamp carrying a stacked pull request's ancestor chain (`rungs`, bottom-to-top) and the bottom PR's capped title and body (`status: "resolved"`), or `status: "unresolved"` with an explicit `reason`. Omitted on default-branch and non-stack PRs. Parsed once in `loadConfig`. Prompt rendering is gated by the `stack_plan` feature flag: when enabled and resolved, `attachSharedUntrustedBlocks` renders the chain and bottom PR prose inside the prompt's single shared untrusted marker pair (reaching narrator and every expert) with framing that it describes a different PR and never excuses a defect; when enabled and unresolved, `stack_plan_status` and `stack_plan_reason` appear in the review's `DATA` section. Also consumed by the `stack_seams` feature flag (#1363) in `scope` to compute ancestor-to-PR seam regions in fork-point coordinates. |
| `BOOP_STACK_VECTOR_JSON`                                                                                                                  | Job template (#1367)                             | Optional canonical JSON stamp (`{root_base_ref, root_base_sha, rungs: [{number, head_sha, head_ref?, base_ref?}]}`) recording the stack state the review was computed against. Omitted for non-stacked PRs. Parsed once in `loadConfig`. Before posting the review summary and inline comments, `verifyStackVectorBeforePost` re-reads each ancestor PR's current head SHA from GitHub (`pulls.get`); if any ancestor moved mid-flight, the runner retries once inside the run deadline (`state.runBudget`), and if the base still moved or the deadline is reached, it posts no summary or inline comments, skips cleanup, and reports clearly on the status comment and logs that the run computed against a moved stack base. Non-stacked PRs make zero extra GitHub API calls.                                                                                                           |
| `BOOP_STACK_ANCESTOR_DELTA_JSON`                                                                                                          | Job template (#1367)                             | Optional `{ancestor_pr, before_sha, after_sha}` JSON stamp set when a stacked descendant is re-enqueued after an ancestor `synchronize`. Parsed once in `loadConfig` and rendered as a factual `stack_ancestor_delta` line in the review's `DATA` block so the follow-up focuses on the moved ancestor's delta.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `BOOP_PERSONA_JSON`                                                                                                                       | Job template (BOOP-30)                           | Tenant persona document (`{name, voice, signature, vocabulary, sample_lines}`). When set, it replaces the mounted persona.md in the narrator's persona block.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `BOOP_MODELS_JSON`                                                                                                                        | Job template                                     | Per-tenant stage model/temperature tuning (`[{stage, model?, temperature?}]`), merged over agents.yaml per (stage, field).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `BOOP_FEATURE_FLAGS_JSON`                                                                                                                 | Job template (BOOP-44 D1)                        | The RESOLVED feature-flag set for this run — a `{[flag_key]: true}` map the receiver computed at submit time from the tenant's enabled `feature_flags` rows, the run's repo override, and the run's bucketed user hash. Read via `src/lib/flags.ts` (`parseFeatureFlags` / `isEnabled`); absent or malformed = empty set (a broken stamp never fails a review). Flags gate optional runner behavior only — with the single BOOP-565 exception: the receiver routes `auto_fix` (the run executes as `review-autofix`); no other flag routes.                                                                                                                                                                                                                                                                                                                                                  |
| `BOOP_DEFAULT_SKILL_SET_JSON`                                                                                                             | Job template                                     | The tenant's default skill set — the panel the fallback dispatch runs instead of a planned one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `BOOP_CUSTOM_SKILLS_JSON`                                                                                                                 | Job template                                     | Tenant-authored review lenses (`[{name, prompt, model?, temperature?}]`, BOOP-341); registered into the dispatch pool at boot. `prompt` is required. The lens's own `model` / `temperature` win over `agents.yaml` and the tenant `models` doc, which stay the fallback. Authored lenses count against the tier dispatch quota alongside the catalog panel, so the panel is capped as one number.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `BOOP_PR_TYPE_EXPERTS_JSON`                                                                                                               | Job template (BOOP-49)                           | The receiver's `pr_type_experts` map (`{"<pr-type>": ["skill", ...]}`). The per-type pool the PR classifier used to rank the resolved menu by (BOOP-343); the plan's concern bundles rank the review's packets now (BOOP-1372), and the fallback's panel follows the resolved menu in catalog order.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `OPENROUTER_API_KEY`                                                                                                                      | set by the runner at handshake, never by the Job | The OpenRouter credential, read from a mounted file; `OPENCODE_API_KEY` (optional) supplies the opencode provider. The receiver ships only `BOOP_OPENROUTER_API_KEY_PATH` — a pointer to either the platform `boop-secrets` mount or the tenant's own BYOK Secret (BOOP-293) — and `handshakeStage` reads that path into `deps.env.OPENROUTER_API_KEY`. No API key value ever rides the Job spec.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `BOOP_LLM_PROVIDER`                                                                                                                       | Job template                                     | `openrouter` (default), `opencode`, or `custom` when no tenant profile is mounted. Selects the provider for the embedded host.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `BOOP_PROVIDER_CONFIG_PATH` / `BOOP_PROVIDER_KEY_PATH`                                                                                    | Job template (tenant profile)                    | Mounted provider profile JSON and key file. When set they override `BOOP_LLM_PROVIDER`, `OPENROUTER_MODEL`, and the provider key env; `BOOP_PROVIDER_KEY_PATH` is empty for a keyless custom endpoint.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `OPENROUTER_MODEL`                                                                                                                        | Job template                                     | Model id (e.g. `openrouter/auto`). The embedded OpenCode host is the only invocation path; this is where the model name comes from.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `BOOP_STATUS_COMMENT_ID`                                                                                                                  | Job template                                     | Status comment to PATCH (empty if none; runner falls back to posting fresh)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `BOOP_REACTION_COMMENT_ID`                                                                                                                | issue_comment trigger                            | The trigger comment's id. Attribution/telemetry only: the receiver's 👀 on the trigger comment is the only reaction, and the runner posts a status comment like every other run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `BOOP_REVIEW_NUMBER`                                                                                                                      | Job template                                     | 1-based index of this review; used for the `re-review #N` header                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `BOOP_BOT_LOGIN`                                                                                                                          | `BOT_LOGIN` on receiver                          | GitHub login of the bot App (e.g. `booppr[bot]`). When set on a re-review, the runner resolves outdated Boop review threads and minimizes prior Boop issue comments.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `BOOP_REPO_DIR` / `BOOP_CONFIG_SRC`                                                                                                       | local runs only                                  | Override the clone and ConfigMap-mount paths. The Job template pins `/work/repo` and `/home/runner/.config/runner`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `BOOP_LEARNINGS_FILE`                                                                                                                     | local runs only (BOOP-299)                       | Where the repo's learnings document is seeded for this run. Default `/work/.boop/learnings.md`. Deliberately not under `repoDir` — the document is a BoopPr artifact, not part of the PR. See [Repo learnings](#repo-learnings-sub-workflow-learnings--reflection-boop-299).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `BOOP_VERIFICATION_SCRATCH_DIR`                                                                                                           | optional; local runs only (BOOP-320)             | Where a verification script is written. Default: a sibling of the work tree (`<repoDir>/../.boop/verify`), so the auto-fixer never stages the script. Deliberately not under `repoDir`. See [The finding shape](#the-finding-shape-boop-320-boop-321).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `BOOP_SKIP_SKILL`                                                                                                                         | Job template                                     | `1` for a minimal-prompt smoke test (debug only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `BOOP_REACTION_COMMENT_ID`                                                                                                                | issue_comment trigger                            | The trigger comment's id. Attribution/telemetry only: the receiver's 👀 on the trigger comment is the only reaction, and the runner posts a status comment like every other run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `BOOP_VALIDATE_ENABLED`                                                                                                                   | Job template                                     | `1` (default) to run the findings validator (challenge pass) before narration. `0` skips the validator LLM call; the meta-review collapses to the pre-loop single re-pass.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `BOOP_CHECKPOINT_ENABLED`                                                                                                                 | Job template                                     | `1` (default) to run the fail-closed re-review checkpoint gate. `0` or `false` forces a full review and leaves `ctx.checkpointAllowsNarrowing` false. The kill switch for a bad gate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `BOOP_ADVERSARY_ENABLED`                                                                                                                  | Job template                                     | `1` (default) to run the independent adversary pass after meta-review. `0` or `false` skips it and every finding stands. `BOOP_DECISION_ADVERSARY=0` and `BOOP_DECISIONS_ENABLED=0` also skip it. Fail-open either way. The same switches gate the adversary trap pass (BOOP-380), which shares this one — there is no separate trap switch.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `BOOP_DECISIONS_ENABLED`                                                                                                                  | Job template                                     | `1` (default) to use the OpenRouter Decisions API (Jev) for the narrow, closed questions in the pipeline; `0` disables the module. With `0` the bundle assignment keeps every contract's always-on bundle and the validator fail-forwards to `confirmed` — a loud routing fallback, not a silent one. The backstops in `lib/decisions/backstops.ts` keep today's exact behaviour. See [Decisions API](#decisions-api-jev).                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `BOOP_DECISION_MODEL`                                                                                                                     | Job template                                     | Model id for the Decisions API. Default `typesafe/jev-1.13`; a response records the dated snapshot it actually served (`typesafe/jev-1.13-20260917`) on the `decisions:<name>` lens row. This pin beats a per-decision `model` in `lib/decisions/policy.ts` (BOOP-483).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `BOOP_DECISION_MIN_CONFIDENCE`                                                                                                            | Job template                                     | Global threshold override (0–1) applied to every decision. Individual decisions default to their own value in `lib/decisions/policy.ts`. An answer below its threshold means "no usable signal" and the caller takes its fallback — for `noul`, the threshold is compared against the noul value itself (a noul answer carries no separate confidence field).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `BOOP_DECISION_<NAME>`                                                                                                                    | Job template                                     | Per-decision switch: `1` or `0` overrides the table default. Names are upper-cased (`BOOP_DECISION_BOT_BUMP`). The `BOOP_DECISIONS_ENABLED=0` brake wins over every one of them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `BOOP_META_REVIEW_PASSES`                                                                                                                 | Job template                                     | Hard cap on the challenge → refine loop iterations (default `2`, floored at `1`). Fail-forward: after the cap, the run posts whatever findings survived the last challenge.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `BOOP_STE_LINT_ENABLED`                                                                                                                   | Job template                                     | `1` (default) to run the STE polisher loop; `0` to bypass the LLM-driven rewrite (the mechanical pass still records drift telemetry).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `BOOP_STE_MAX_DRIFT`                                                                                                                      | Job template                                     | Maximum drift count the STE polisher accepts. `0` (default) is strict; relax it for noisy models without code change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `BOOP_STE_MAX_ITERATIONS`                                                                                                                 | Job template                                     | Hard cap on the adaptive polisher loop. `3` by default (extra iterations mostly bought timeouts on non-converging drafts; drafts starting at ≤ 2 drift get 1 attempt, and the loop also stops early on plateau — 1 no-improvement iteration inside the ≤ 2 band, 2 above it).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `BOOP_AUTOFIX_DEADLINE_MS`                                                                                                                | Job template                                     | BOOP-157: wall-clock ceiling for the whole auto-fix stage (default `1200000` = 20 min). Advisory against the tenant's `runner_resources.active_deadline_seconds` — a longer slice holds the repo Lease longer (see [operations.md](./operations.md#auto-fix-lease-queueing)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `BOOP_AUTOFIX_MAX_ITERATIONS`                                                                                                             | Job template                                     | BOOP-157: cap on the fixer's edit → run tests → read failures cycles (default `4`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `BOOP_AUTOFIX_MAX_FILES`                                                                                                                  | Job template                                     | BOOP-158: max files the fix diff may touch (default `10`). Over bounds → skip comment, no commit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `BOOP_AUTOFIX_MAX_LINES`                                                                                                                  | Job template                                     | BOOP-158: max changed lines the fix diff may contain (default `200`). Over bounds → skip comment, no commit.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `BOOP_RUNNER_CALL_TIMEOUT_MS`                                                                                                             | Job template                                     | Per-call SDK wall-clock ceiling (default `1500000` = 25 min; `RUNNER_CALL_TIMEOUT_MS`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `BOOP_RETRO_RUN_ID`                                                                                                                       | Job template (retro Jobs only)                   | Required when `BOOP_RETRO_MODE=1`: the id of the run the retro re-reviews. The receiver sets it on the Job (`retro_job.go`); the runner reads it in `runRetroMode` (`lib/retro/run.ts`) and throws `BOOP_RETRO_MODE=1 but BOOP_RETRO_RUN_ID is unset` when it is empty.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `BOOP_EXPERT_TIMEOUT_MS`                                                                                                                  | Job template                                     | Per-expert call timeout (default 15 min).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `BOOP_EXPERT_CONCURRENCY`                                                                                                                 | Job template                                     | How many experts the dispatch runs at the same time (default `3`; `1` is the sequential run). The bound is what makes the parallel dispatch survivable — the account's in-flight budget, not the model, is what the 2026-08-29 boop-214 incident exhausted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `BOOP_WALKTHROUGH_TIMEOUT_MS`                                                                                                             | Job template                                     | Walkthrough timeout when tools are enabled (default 10 min; the no-tools single-shot stays 60s).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `BOOP_STEP_CAP`                                                                                                                           | Job template                                     | Agent-loop step cap (default 25, `DEFAULT_STEP_CAP`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `BOOP_MAX_OUTPUT_TOKENS`                                                                                                                  | Job template                                     | Per-call output-token cap (default 100k).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `BOOP_TOOLS_ENABLED`                                                                                                                      | Job template                                     | `0` disables the agent tool set fleet-wide (narrator gets the no-tools prompt variant). Unset/other = tools on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `BOOP_TENANT_REPO` / `BOOP_REPO_MOUNT_PATH`                                                                                               | Job template                                     | BOOP-15: when both are set, `cloneRepo` takes the tenant-PVC path (scoped fetch + checkout into the per-tenant PVC, `acme/alpha/boop`-style subpath).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `BOOP_TENANT_CACHE_DIR` / `BOOP_REPO_DIR` / `BOOP_TOKENADE_DIR`                                                                           | Job template                                     | BOOP-551: the isolated mode's three paths — the shared git cache on the tenant PVC, this review's private checkout, and this review's structural index. Set together on a Job in the isolated mode; all empty in the shared mode, where the runner's own defaults apply.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `BOOP_CACHE_CAP_MB`                                                                                                                       | Image env + Job override                         | BOOP-156: per-directory cap for the toolchain caches under `/work/.boop-cache/` (default `256`). The fetch stage's cache-prep pass prunes oldest-first to it; `0` disables pruning.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `BOOP_STREAMS_DIR`                                                                                                                        | Local run                                        | BOOP-65 stream-sink root. Unset in production K8s — sinks disable themselves.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `BOOP_REVIEW_ID`                                                                                                                          | Local run                                        | Run id for stream dirs + dedup markers. K8s derives it from `BOOP_JOB_NAME` instead (stable across pod restarts, so the marker lets a resumed pod recognize the dead pod's comments); a plain caller with neither gets a fresh UUID.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `BOOP_PR_META_DIR`                                                                                                                        | Local run                                        | Per-PR meta dir (grounding narrative + runs index). Unset in production → `pr-narrative` reads the PR's latest `pr_summaries` row instead (BOOP-124).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `BOOP_CONFIG_SRC`                                                                                                                         | Job template                                     | Runner-config mount root (default `/home/runner/.config/runner`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `BOOP_AGENT_*_MODEL` / `BOOP_AGENT_*_TEMPERATURE`                                                                                         | Job template                                     | Per-stage overrides (`WALKTHROUGH`, `NARRATOR`, `STE_POLISHER`, `EXPERT_<NAME>`), merged over agents.yaml per (stage, field).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `BOOP_SENDER_LOGIN`                                                                                                                       | Job template                                     | GitHub login of the issue_comment triggerer; rendered as "Triggered by @user".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `BOOP_PARENT_RUN_ID`                                                                                                                      | Job template                                     | Set on re-runs; feeds the prompt's PRIOR_RUN_CONTEXT block.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `BOOP_DISPATCH_SNAPSHOT_PATH`                                                                                                             | Job template                                     | Q3 2026 in-flight dispatch snapshot (`expert-progress.json`). The local CLI points it at a workdir path; the receiver does not set it today, so a production retry starts the panel over.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `BOOP_REVIEW_INCLUDE` / `BOOP_REVIEW_EXCLUDE`                                                                                             | Job template (BOOP-297)                          | Comma- or newline-separated globs that override the repo's `.boop/review.yaml` include/exclude lists for this run. The include is a bypass (it re-admits a default-excluded or unsupported-extension file) but never re-admits a secret path. Set either to the empty string to clear the repo's list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `BOOP_SELECT_MAX_LINES`                                                                                                                   | Job template (BOOP-297)                          | Per-file diff line-count ceiling for the `too_large` selection gate (default `1500`). A file whose added+deleted lines exceed it is skipped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `BOOP_CHUNK_TIME_BUDGET_MS`                                                                                                               | Job template (BOOP-300)                          | Wall-clock budget for one chunked dispatch (default `1200000` = 20 min). The chunks run in series and each runs the whole panel; a chunk that does not fit in what is left of the budget is not started, and its files are reported as unreached in the summary's chunk-coverage block.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `BOOP_JOB_DEADLINE_SECS`                                                                                                                  | Receiver (`reviewJobEnvVars`, BOOP-455)          | The Job's `activeDeadlineSeconds` so the runner can budget its remaining wall time — see [Wall-clock budget](#wall-clock-budget-boop-455). Unset/zero (local runs, an older receiver) means no budget signal and every stage runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |     |
| `BOOP_CHUNK_MAX_FILES` / `BOOP_CHUNK_MAX_LINES` / `BOOP_CHUNK_MAX_CHUNKS`                                                                 | Job template (BOOP-300)                          | The chunk budgets for a large-PR review: files per chunk (default `20`), changed lines per chunk (default `800`), and chunks per run (default `6`). The chunk budget bounds the cost; the files it cannot cover are named in the summary's chunk-coverage block. Only read when the `chunking` feature flag is on.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `BOOP_REVIEW_MAX_DEPTH`                                                                                                                   | Job template (BOOP-329)                          | The deepest review depth the tenant's plan buys (base, plus or apex), forwarded by the receiver from the pricing ladder. The runner holds its auto-selected depth at this tier. Empty or unrecognized = base, the tight end of the ladder: a cap that could not be read must tighten the review, not lift it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `BOOP_MODEL_ROUTING_JSON`                                                                                                                 | Job template (BOOP-309)                          | The diff-size routing bands: a JSON array of `{band, max_files, max_hunks, max_changed_lines, model}`. The bands are sorted smallest-first when the table is parsed, so the order in the JSON does not decide which model serves which diff. A band that cannot be read is dropped and logged — the survivor becomes the ceiling, so the operator has to see that the cap they wrote is not the one in effect. Forwarded by the receiver from its own optional env var of the same name; without it on the Job, turning the flag on routes nothing. Empty = no routing (the run keeps its configured model). Only read when the `diff_size_routing` feature flag is on.                                                                                                                                                                                                                      |
| `BOOP_CI_ARTIFACT_PATH`                                                                                                                   | Job template (BOOP-307)                          | Repo-relative path to a CI artifact (build log, test report) the review may read. Forwarded by the receiver from its own optional env var of the same name. Injected as untrusted data; empty = no artifact. The runner never fetches a URL.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `BOOP_INIT_MODE`                                                                                                                          | Job template                                     | `1` = BOOP-14 onboarding init Job (clone + LFS into the tenant PVC, no review).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `BOOP_DEBUG`                                                                                                                              | Job template                                     | Verbose/debug surfaces (e.g. reasoning capture in artifacts).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `OPENROUTER_HTTP_REFERER` / `OPENROUTER_APP_TITLE` / `OPENROUTER_APP_CATEGORIES`                                                          | Job template                                     | App identity headers on every OpenRouter call; empty values are dropped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `BOOP_OPENROUTER_RETRY_WINDOW_MS` / `BOOP_OPENROUTER_PROMPT_CACHE_KEY` / `BOOP_OPENROUTER_MODEL_FALLBACKS` / `BOOP_OPENROUTER_PROVIDER_*` | Job template                                     | Retry window, model fallbacks, and provider routing preferences are live (adapter-side). On an OpenRouter run the routing preferences and fallback chain ride the request as `provider` / `models`; on any other provider the adapter tries the fallback ids and logs the routing preferences as inapplicable. The prompt-cache key is retired with the OpenRouter request shape — see [Hardening carried over](#hardening-carried-over).                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Retrospective mode also reads `BOOP_OPENROUTER_API_KEY_PATH` from the
selected tenant or platform mount before calling OpenRouter (BOOP-440). It
does not require PR coordinates or GitHub App credentials.

The runner exits 1 if a required env var is missing. Review mode requires
the full PR coordinate set above. With `BOOP_INIT_MODE=1`, the PR-specific
required list is only `PR_OWNER`, `PR_REPO`, and `PR_BASE_REF`; no PR number
or head SHA exists before the clone. Init mode uses
`BOOP_INSTALLATION_TOKEN` or `BOOP_LOCAL_INSTALLATION_TOKEN` when supplied
as a local override. Otherwise it reads the narrowed token from the file
`BOOP_GITHUB_TOKEN_PATH` points at before cloning. It never reads the
runner-config ConfigMap or skill registry.

### Prompt-input inventory and the freeze contract

A review prompt, its model, its decision thresholds, and its wall-clock
budget are decided by inputs from four places: the Job environment, the
tenant feature flags the receiver resolves into `BOOP_FEATURE_FLAGS_JSON`,
the repository at `PR_HEAD_SHA`, and the runner-config ConfigMap mount.
The owned inventory is `lib/prompt_inputs.ts`; the contract is clause C10
of [workflow-contract.md](./workflow-contract.md). The inventory covers:

- **Environment reads** that affect a prompt, model choice, decision
  threshold, or budget — every one is classified, and a new `BOOP_*`
  read that is not classified fails the contract test. The table above
  remains the operator-facing reference for the Job-template vars.
- **Feature flags** — every key in `RUNNER_FEATURE_FLAG_KEYS` (including
  `stack_plan` and `stack_seams`) is listed, and the list is checked
  against the code.
- **Repository config** — `.boop/review.yaml`, `AGENTS.md`, nested
  `SKILL.md` files, `.boop/skills/`, the CI artifact, and
  `.boop/setup.yaml`. These are pinned by the clone at `PR_HEAD_SHA`.
- **Runtime-mounted skill resources** — `SKILL.md`, the review lens
  files and `_contract.md`, `resources/persona.md`, `agents.yaml`, the
  polisher/fixer/retro agent files, and the per-language rules.
- **Durable stores** the later stages read — the PR narrative and prior
  findings, mined rules, risk areas, provenance, and the rolling
  learnings document.

The freeze point is the `scope` sub-stage (BOOP-358): it establishes the
diff range and the changed-file set every later stage reads. Values
captured at or before it are frozen for the run. The decision switches
and thresholds are not captured: the decision gate reads them at request
time, so they are live inputs and appear in the gap list below. Every
sub-stage after `scope` and every macro stage after `sniff` declares the
inputs it may read in `FREEZE_MANIFEST`; the contract test scans each
stage's implementation for direct environment reads and for calls to the
environment/resource readers declared in `STAGE_ENV_READERS` and
`STAGE_RESOURCE_READERS`, and fails on an input the manifest does not
name. The scan does not follow a helper's body, so a new helper that
reads prompt-feeding data must be added to those maps for the read to
be attributed to the stage. The scanner recognizes direct `env.NAME`
reads and literal `env["NAME"]` keys only, including keys split across
lines; a computed key (`process.env[name]`) is invisible to it and is
enumerated in `COMPUTED_ENV_ACCESS`, which fails the test when a
computed read is unlisted, its count changes, or its prompt names are
not covered by `PROMPT_INPUTS` (non-prompt names by `NON_PROMPT_ENV`).
The gap list is independent of stage registration: every input marked
`frozen: false` requires a `KNOWN_GAPS` entry, so mark an input live
when a helper reads it after the freeze.

At the end of `scope`, `lib/freeze.ts` records two canonical manifests
before the first model call:

- the **input manifest** — every frozen input with its SHA-256 and byte
  count, the scalar env/flag values, the file digests for repository and
  skill resources, and the ids that remain live gaps;
- the **resolved-configuration manifest** — the run model, decision
  model, agent settings, provider chain, feature flags, budgets,
  limits, decision switches, and tenant prompt documents.

Both are canonical JSON, content-addressed by their digest (the object
name carries it), uploaded through the BOOP-18 artifact path, read back
through the presigned GET, and re-hashed. The read-back result and the
digest are then posted to the receiver's `/api/runs/{id}/manifests`; a
missing blob or a mismatch is stored as an explicit `missing` row, never
as an absent one. Recording is best-effort for the review's output — a
storage failure does not fail the run — but it is never silent, and a
recorded run therefore has verifiable input/config digests.

Every model call and every tool invocation also appends a ledger row:
`/api/runs/{id}/model-calls` carries the request and response digests
plus per-half missing-byte flags, and `/api/runs/{id}/tool-calls` carries
the args/output digests and an explicit missing-bytes flag. The ledger
post is independent of the artifact upload path, so a call whose object
upload failed still appears with `request_missing` / `response_missing`
(or `missing_bytes`) set.

Inputs marked `frozen: false` are read live after the freeze. They are
not hidden: `KNOWN_GAPS` names each one and its owner — run-level
selection overrides, chunk budgets, the decision switches and threshold,
the adversary/checkpoint switches, the provider profile and model
fallbacks, the mounted skill catalog, the learnings document, and the
durable stores. The manifest records those ids in `live_gaps`, so a run
names the inputs it could not freeze instead of pretending they were.

The proof is `lib/prompt_inputs.test.ts` plus `lib/freeze.test.ts` and
`lib/artifacts.test.ts`; they run with the rest of the runner suite
(`make -C apps/runner test`).

### Replay (recorded attempts, #1004)

Replay re-runs a recorded attempt without provider traffic. It consumes
the #1003 ledgers and their artifact bodies; `lib/replay.ts` is the
lookup, and `Deps.replay` is the seam every stage already spreads into
its model calls.

**Matching.** A model call is looked up by a canonical request hash over
the values the recorder stored: the model, the system prompt, the user
prompt (or the `{system, user}` object `recordPromptResponse` stored),
and a numeric temperature. The hash is `sha256(canonicalJson(...))`, so
key order cannot change it. A tool call is looked up by the tool name
plus the ledger's `args_sha256` (`sha256(canonicalJson(args))`). Two
identical requests are served in recording order: the first call gets
the first recorded response, the second the second; a third is a miss,
never a repeat of the last answer.

**What serves.** `callModel` checks `deps.replay` before it resolves the
provider engine, so a replay never reads a key, queries the model
catalog, or opens a session. The recorded response carries its text,
usage, model, request id, and reasoning. The recorded tool executors
(`run_command`, `read_file`, `git_diff`, `code_search`, `git_log`,
`edit_file`, `read_learnings`, and `edit_learnings`) check `deps.replay`
before they touch a shell, the index, the tree, git, or the learnings
file. Their SDK-visible results come from the #1003 tool artifacts;
there is no live-tool fallback.

**Failure behaviour.** A lookup miss throws `ReplayMissError` and is
counted in the replay report. So does a ledger row whose
`request_missing` / `response_missing` / `missing_bytes` flag is set, an
absent artifact, and an artifact whose SHA-256 does not match the
ledger. There is no live fallback on any of those paths. The replay
adapter refuses to write a findings file when the report shows a miss,
because a silently degraded replay is a wrong comparison.

**Scope and modes.** Recording is always on (#1003); replay is opt-in
and has no Job mode, no runner env flag, and no default for a product
run. The bench loop is the caller: `bun run bench --replay <dir>` runs
`src/replay-adapter.ts` per pull request, with `RB_REPLAY_DIR` naming
that pull request's recording (`model-calls.jsonl`, `tool-calls.jsonl`,
`artifacts/`). The Decisions API is not captured by #1003. Replay does
not change its switch: any enabled decision attempt is counted as an
unrecorded decision miss and fails the replay before a findings file is
written. Replay the attempt with the same decision brake/configuration;
for a run that had `BOOP_DECISIONS_ENABLED=0`, carry that value through.
A replay run reports served calls and recorded rows it did not consume;
an unused row is a control-flow change, not a failure by itself.

**Comparison evidence.** `bun run replay:verify [sample-dir]` replays the
fixed sample in `benchmark/replay/pure-stage-sample`, re-parses the
narrate response through the real parser, and compares the posted shape
byte for byte. `apps/runner/scripts/replay-verify.test.ts` pins both
halves: the sample reproduces its digest, and a changed posted field is
reported as a difference. The sample is a fixed recording in the #1003
ledger/artifact shape, not a captured corpus byte stream; see
[benchmark/replay/README.md](../benchmark/replay/README.md) for what it
does and does not prove.

## Lifecycle (`main`)

`run()` walks seven macro stages (`STAGES` in `lib/workflow.ts`):
`handshake → fetch → sniff → summary → inlines → fix → cleanup`. The
`sniff` stage walks the 35-sub-stage review sub-workflow listed
under [Review pipeline](#review-pipeline-sub-workflow). The `fix`
stage is the auto-fix pass (BOOP-157): gated on the `auto_fix`
feature flag, skipped with one log line when the flag is off.

```
1.  Parse env, validate required vars; resolve the run id
    (BOOP_REVIEW_ID, else BOOP_JOB_NAME, else a fresh UUID —
    the Job name keeps it stable across pod restarts); load
    agent settings
    (agents.yaml + BOOP_AGENT_* + BOOP_MODELS_JSON); POST the
    dashboard "running" status and start the heartbeat.
2.  handshake — read the mounted secrets, mint the installation
    token, build Octokit                             ← status: auth
3.  fetch — clone (or the BOOP-15 tenant-PVC fetch + scoped LFS
    pull), then load + run the BOOP-8 setup manifest
                                                     ← status: clone
4.  sniff — checkpoint → scope → select → repo-context → ci-artifact →
    rules → pr-narrative → walkthrough → code-graph → learnings →
    mined-rules → risk-areas → prior-adjudications → survey →
    assignment → plan → packet-dispatch → orchestrator → gather →
    obligations → static-analysis → kill-filter →
    prior-findings → relevance-provenance → meta-review → adversary →
    adversary-traps → narrate → ste-lint-mechanical →
    ste-lint-polisher → reflection → mined-rules-miner →
    record-provenance → record-risk-areas
                                                     ← status: review
5.  summary — post the summary comment (confidence + verdict badges,
    findings table (joined ID+tier badges), collapsed Non-Issues,
    the Review coverage section, boop-head-sha / boop-review-id dedup
    markers, artifacts block)
6.  inlines — post line-pinned review comments (boop-inline dedup)
7.  fix — auto_fix flag only: fixer loop + one commit + fix summary
    (BOOP-157/BOOP-160/BOOP-161); silence when nothing is fixable
8.  cleanup — resolve/minimize prior Boop artifacts (re-reviews)
9.  on failure: sweep the checklist + failure block   ← status: failed
```

Two side channels run alongside the stage walk: every stage
transition appends `state.passed` / `state.sub` and PATCHes the
status comment's hidden `<!-- boop-state: … -->` marker
(`onStagePassed` → `writeWorkflowState`), and the dashboard helper
POSTs a per-stage start/end row plus the run's telemetry, lens
rows, and findings batch at end-of-run. Artifact uploads
(BOOP-19) ride the same token and endpoints.

**Telemetry POST failure contract (#1129).** Every dashboard POST
is best-effort: `POST_RETRIES=1` stays, and a failed write never
fails the review. `lib/dashboard.ts` reads at most 2049 bytes of a
non-2xx response body under the same `POST_TIMEOUT_MS` budget and
attaches the bounded (2048-char) excerpt as
`response_body` on `post rejected`, `post failed`, `post exhausted
retries`, `auth rejected`, and the 413 cap line (in both
`postWithRetry` and `postRunJson`). A rejected telemetry POST
therefore names its cause in the run log — e.g. `model is
required` on the 400 for a run whose experts all failed, or the
store error behind a 500 — instead of carrying only `{url,
status}`. The receiver pairs this with a `telemetry ingestion
rejected` log on every telemetry-class 4xx/5xx carrying the run
id, endpoint, status, reason, and payload shape.

The execution event sender (`lib/run_events.ts`) records stage, expert,
model-call, and tool-call transitions for the run views. Events carry
symbolic identifiers, status, timing, and available model usage. They do
not carry prompts, reasoning text, tool arguments, output, or error bodies.
Custom expert names are hashed. Delivery is bounded and best-effort; dropped
batches are reported in the run log and do not fail the review. Older runs
without events keep their stage and log views.

A model-call or tool-call transition may also carry the identifier of the
artifact it produced (`artifact_kind` plus `artifact_filename`). The link is
exact: the runner records the reference only when the artifact was really
indexed under that name. The reference is an identifier, not a grant; the
bytes still live behind the artifact surfaces, and the tenant projection
never carries the reference at all.

**BOOP-373: the durable retry budget.** A stage's retry budget is
bounded — three attempts by default, with exponential backoff — and the
count of the attempts it has spent travels with the durable state. A
pod that dies between two attempts comes back with the budget it had,
not a fresh one, and a stage that already spent its whole budget fails
closed without retrying again. The count is written before the
backoff, so the window between a failed attempt and the next one is
covered. The contract is
[workflow-contract.md](./workflow-contract.md) (clause C5).

**BOOP-368 / BOOP-369: the retrigger cascade.** A re-run may name
the stage it wants to run again (`BOOP_RETRIGGER_STAGE`, plus
`BOOP_RETRIGGER_SCOPE` for a sub-stage). The named stage and every
stage after it run again; the stages before it keep their passed
state, except the three the rest of the pipeline needs (`handshake`,
`fetch`, `sniff`) — a pod that starts fresh has to rebuild the token,
the clone, and the review. Without a retrigger the run keeps the
behavior it has: a macro stage a prior pod passed stops the run, and a
sub-stage a prior pod passed is skipped silently. The contract is
[workflow-contract.md](./workflow-contract.md) (clause C3).

**BOOP-372: the stage as an observable entity.** Every artifact the
run captures belongs to the stage that produced it, and the receiver
links them: the artifact index POST carries the stage and its scope,
and the stage's row carries the outcome (`running`, `passed`,
`failed`) and the attempt count. The lens telemetry rows carry the
stage they belong to as well, so the spend can be read per stage and
not only per run. The contract is
[workflow-contract.md](./workflow-contract.md) (clause C6).
**BOOP-370: the durable stage state.** The passed-stage list is
also written to the receiver's `run_stage_state` table
(`lib/workflow_state.ts`), which is the source of truth the runner
reads back on start. The status comment stays the user-visible
mirror and the fallback: the runner reads the durable store first,
and only reads the comment when the store cannot be reached. A pod
death between two stages therefore costs the run the stage that was
in flight, not every stage that already passed.

The store is only the source of truth while it answers. A write that
does not land — the receiver's 202, a 5xx, a dropped connection —
switches the run back to the comment, and the next pod resumes from
the mirror instead of repeating every stage. The decision is per
write: a write that lands makes the store the source of truth again,
and a deployment with no store at all is never demoted, because
nothing failed. The contract is
[workflow-contract.md](./workflow-contract.md) (clause C4).

The log says which of the two happened. A run with no store
configured logs "no durable store configured; the retry budget starts
fresh for this pod" at INFO — that is every local review, and it is
not a failure. A store that was configured and did not answer logs
"durable store unreachable" at ERROR, because then the budget really
did reset.

The state the runner writes is a projection of an append-only event
stream (#1005): every status change and every spent attempt is appended
to the receiver's `run_stage_events`, and `run_stage_state` is what those
events fold to. Each write names the review attempt that produced it, so
an operator can tell which execution decided a stage. The shape the
runner reads and writes is unchanged, which is why BOOP-370 and BOOP-373
keep their behavior.

**#1005: the immutable review attempt.** Each pipeline execution is one
attempt, bound to three digests: the input manifest's content address
(the #1003 manifest with `captured_at` and execution timings removed, so
a later capture of the same inputs agrees), the resolved-configuration
manifest's content address, and the PR head SHA. `lib/attempt.ts` acquires the newest attempt
before the first stage by POSTing the digests to
`/api/runs/{id}/attempts`. A running attempt with matching digests is
resumed, so a killed pod continues the same attempt. A changed
configuration or code digest is answered 409, the receiver records
`digest_mismatch`, and the pod reports the run failed and exits without
running a stage.

The input digest cannot exist before `scope` resolves the diff range and
the changed-file set, so `scopeSubStage` binds it through the same
acquisition at the freeze boundary. A mismatch there is the last thing
the pod does: `scope` is the stage it stops on. The digests are computed
from the freeze builders themselves; nothing forks the canonical helpers,
and they are kept before artifact recording so a missing or failed freeze
record cannot leave the attempt unbound.

A resumed pod that skips `scope` — because a prior pod passed it, or
because a sub-stage retrigger resumes at `select` or later — resolves the
scope through the same memoized resolver and verifies the input digest
before honoring the skip. If an attempt exists and no input digest can be
established, the run refuses to continue instead of resuming unchecked.

An unreachable or unconfigured store is a degraded run, not a refusal. The
pod keeps the pre-#1005 behavior, including BOOP-370's fallback to the
status comment, and logs that it is running without an immutable attempt.
The contract is [workflow-contract.md](./workflow-contract.md) (clause
C11).

**#1006: live comparison on frozen inputs.** When a terminal attempt is
followed by a new execution of the same run with a different
configuration, the new attempt records the previous attempt as its
source and carries the provider/model that executed it. The receiver
snapshots a finished attempt's findings before the next execution
replaces the per-run findings table, so both halves survive. At
end-of-run, if the target attempt's frozen input digest equals the source
attempt's, `lib/attempt_compare.ts` reads the source snapshot,
matches findings on the existing cross-run identity (the provenance key:
lens | normalized path | normalized title — never the positional per-run
finding id), and records a per-finding report at
`POST /api/runs/{id}/attempts/{attempt}/comparison`. The report names
both attempts' input, configuration and code digests and their
provider/model values, marks `inputs_match`, and separates added,
removed, changed and unchanged findings; a finding with no path or title
has no stable identity and is reported as unkeyed rather than guessed
into a pair. A different input digest, an unreadable source snapshot, or
an unreachable receiver skips the comparison with a log line — the
review's own output is already posted and is never failed by a missing
measurement. A run with no source attempt, or a resumed attempt, posts no
report. `GET /api/runs/{id}/attempts/{attempt}/findings` is the
job-token-gated source read; `GET /api/runs/{id}/attempts` lists the
lineage, and the reports ride the admin run detail as `attempts` and
`attempt_comparisons`.

**BOOP-135: the analysis-conditions POST.** One
`POST /api/runs/{id}/stats` at end-of-run (after the telemetry
flush, through the same `BOOP_DASHBOARD_URL` / token contract)
reports the repo size (`du -sk` × 1024), file count
(`git ls-files | wc -l`), diff shape (`git diff --numstat`), and
the structural index statistics read right after the index build
(`state.tokenadeIndexStats`; a failed build rides along as
`codegraph_error`). Fields absent when never measured — a run
with no index reports `codegraph_initialized: false` and NO index
fields, not zeros. Best-effort: a failed POST is a
lost measurement for one run, never a failed review.

**BOOP-136: the persisted run log.** The accumulated `runLog`
buffer uploads as one `logs`-kind artifact (`run.jsonl`) at the
very end of the telemetry flush — last, so a failed log upload
never delays the cost/finding payloads. Tail-truncated at
10 MB with a first-line truncation marker (the end is where
failures live). Rides the artifact circuit breaker; when it is
open the log is simply lost (stdout had it).

Each `postStatus(stage, detail)` call exists for lifecycle only: on a
passing stage it is a no-op (the checklist carries the progress), and
on failure it sweeps the checklist and adds a collapsed error block.
The hidden `boop-state` marker is written separately by
`writeWorkflowState` (see below).

**Comment-triggered runs (QUB-114, superseded).** When the review is
triggered by an issue comment (`@BoopPr review`), the receiver reacts
👀 on the trigger comment — the only reaction in the product. The
runner posts a status comment like every other run, so the author
watches the checklist advance instead of staring at a silent thread.
The old reaction-mode surface (a terminal 🎉/👎 on the trigger
comment) is gone.

On any error, `postStatus("failed", err.message)` runs and the runner
exits 1. The Job's `activeDeadlineSeconds` (30 min for a first review,
45 min for a re-review — see the receiver's `resolveJobDeadlineSecs`)
is the wall-clock ceiling; the runner's 25-min SDK timeout is a
tighter inner ceiling that the budget tightens further when the run
is late.

### Wall-clock budget (BOOP-455)

A re-review of a PR with prior findings re-adjudicates them, and the
extra dispatch work can push the run against the Job's
`activeDeadlineSeconds`. Two runs on 2026-10-29
(`boop-qubitquilt-boop-776-9ade309`, `777-8dda045`) were killed at the
deadline with a completed pipeline — one of them 8 seconds after its
last artifact, the summary one POST away.

The runner now budgets its own wall time. The receiver stamps the
Job's resolved `activeDeadlineSeconds` onto the env as
`BOOP_JOB_DEADLINE_SECS`; `computeRunBudget` (`lib/budget.ts`, called
once at `runStages` start) subtracts the end-of-run reserve
(`REVIEW_BUDGET_RESERVE_MS` = 150 s — the summary POST, the inlines,
the status PATCH, the telemetry flush) and budgets the rest; the
result rides `state.runBudget`. There is no runner-side cap — the
receiver's `resolveJobDeadlineSecs` is the one deadline decision, so
a 45-min re-review or a tenant override budgets the time the
receiver actually granted.

Four behaviors hang off it:

1. **Optional polish stages skip when the remaining budget is under
   their own worst case.** `remainingBudgetMs(state.runBudget)` is
   compared against each stage's own worst case — the traps pass's
   120 s call timeout, and the polisher loop's attempts times the
   cost of one attempt — and not only against the spent reserve, so
   a stage that starts with, say, 45 s left does not burn the
   reserve narrate + the summary POST need. One polisher attempt
   costs the 60 s polisher call plus, when the span check is armed
   (`BOOP_DECISION_STE_POLISH_ACCEPT=1`), the 20 s decision budget
   the check spends after every successful rewrite — 80 s per attempt
   instead of 60 s. The attempts are the loop's own budget: one for a
   near-clean draft (≤ 2 violations, BOOP-66), the operator's
   `BOOP_STE_MAX_ITERATIONS` otherwise. The final whole-draft gate
   (`BOOP_DECISION_STE_MEANING=1`) adds one more 20 s call, once,
   after the loop. So the bound is 180 s at the default three
   iterations with the checks off, 260 s with both armed, and 100 s
   for a near-clean draft with both armed. The adversary-traps
   pass (`adversary-traps` sub-stage) and the STE polisher loop
   (`ste-lint-polisher` sub-stage) skip deliberately — logged with
   `msg: "skipped: review time budget low"`, and the trap summary
   records `reason: "skipped: review time budget low (BOOP-455)"`.
   The checklist stays honest: the `write` row is closed by
   `ste-lint-mechanical`, which never skips, and the `verify` row
   keeps the detail of whichever stage counted last (a skipped stage
   never fires `onPass`).
2. **The per-call SDK ceiling tightens to the remaining budget.**
   Before every stage start, `tightenCallCeiling` lowers the shared
   `deps.timeoutMs` (boot-pinned to the 25-min
   `RUNNER_CALL_TIMEOUT_MS`) to `min(remaining, default)`, floored at
   10 s, and never raises an operator's tighter setting. A late
   narrator call therefore times out on the runner's own clock —
   the narrate failure path synthesizes the partial-failure review
   from the experts' findings and the summary posts — instead of the
   kubelet killing the pod mid-call with nothing posted
   (`777-8dda045` died mid-`narrate`).
3. **The ceiling follows the review kind on the receiver.**
   `resolveJobDeadlineSecs` (`jobbuilder.go`) gives a first review
   1800 s, a re-review (`ReviewNumber > 1`, which covers the rerun
   path too) 2700 s, and the tenant's
   `runner_resources.active_deadline_seconds` wins over both. The
   same resolver feeds the per-Job token's expiry and the admin
   run-log stream's fallback cap, so all three agree on the Job's
   wall clock.
4. **The dispatch pool bounds its own calls.** The expert calls
   set their own per-call timeout (the 15-min expert ceiling), so
   they never inherit the tightened `deps.timeoutMs` — the pool
   had no deadline signal at all, and a panel that outlived the
   Job's deadline was killed by the kubelet with nothing posted.
   The pool now caps every call at the time the run has left
   (recomputed per call, so a wave that starts early still has the
   budget ahead of it), and an expert that cannot be started
   inside the budget is recorded as not dispatched rather than
   started and killed. The coverage gap names it, so the author
   sees which lens was skipped, and the resume tooling can re-run
   it in a later attempt.

No budget signal (the env var unset — local runs, an older receiver)
means every stage runs and the ceiling stays at the default: the
pre-BOOP-455 behavior.

## GitHub auth

The Job holds no App credential. The receiver mints a per-Job
installation token, narrowed to the run's profile (`contents: read`
for `review`, `contents: write` for `review-autofix`) and scoped to
the run's repository, and mounts it as a 0400 file at
`/secrets/github-token`. The runner reads the file at handshake and
uses the token for every GitHub call:

1. `readSecretFile("GITHUB_TOKEN", ctx.githubTokenPath)` → the token.
2. Octokit client uses the installation token for all subsequent calls.

No persistence; the token lives for the lifetime of the pod. The
token's one-hour TTL bounds the Job: the receiver caps the effective
`activeDeadlineSeconds` (tenant override included) at 3300s, below the
TTL.

## Clone

```js
git clone --depth 200 --no-single-branch https://x-access-token:${token}@github.com/${owner}/${repo}.git /work/repo
git fetch --depth 200 origin ${baseRef} ${headSHA}
git checkout ${headSHA}
git update-ref refs/heads/${baseRef} refs/remotes/origin/${baseRef}
```

Shallow clone (200 commits, all branches), then a deep-enough fetch of the
base ref and head SHA so the diff between them is reachable. The checkout
puts the working tree at the PR head. Each step has a 5-min timeout.

**The base ref under its bare name (BOOP-385).** Every diff and merge-base
in the pipeline names the base ref bare — `${baseRef}...${headSHA}`,
`git merge-base ${baseRef} ${headSHA}` — and git resolves a bare name
against `refs/heads/` first. `git clone` creates a local branch only for
the remote's default branch, and both fetch paths write the base into the
remote-tracking namespace alone, so for a PR based on any other branch
(every stacked PR) the bare name did not resolve: `git diff` failed with
`ambiguous argument`, the file selector read no diff, the survey got
no file list and fell back to the tier-default panel, and the checkpoint
could not compute a merge base, so no re-review ever narrowed. The last
command points a local ref at the fetched base commit, which fixes all of
those consumers at once.

The helper skips the write in three cases, and each is logged. When
the bare name already resolves to the fetched base commit — the default
branch does — there is nothing to do, and the log says "base ref
already resolves under its bare name". When the base ref is the branch
the working tree sits on, moving it would desync the working tree from
HEAD, so it is left alone, and the log says "base ref is the
checked-out branch"; the runner's own `boop-review` branch is the one
that reaches this on the tenant-PVC path, because it points at the PR
head rather than at the base. And when HEAD cannot be read at all the
state is unknown, so the write is skipped and the log says "could not
read HEAD": a write that lands on the wrong branch is worse than a
diff that degrades.

Each failure names the cause it established, not one it assumed, and
no two of them share a line — `ensureLocalBaseRef` in
`apps/runner/src/lib/git.ts` is the list. The two that matter most:
"base ref was not fetched" means the ref was absent, and only git's
exit code 1 means that; a git failure, a timeout or a spawn error
while looking for it is a failure of the probe instead, and the
fetched-base and bare-name probes have their own lines so the two
cannot be confused. Only the line that names the write claims a write
was attempted. These lines are the only signal the run gives that the
diff may be wrong, and none of them fails the review.

**BOOP-551 isolated checkout.** When the receiver runs in the isolated
mode, the tenant PVC holds a git **cache** rather than a working tree,
and every review gets its own git directory and its own working tree on
its own emptyDir (`BOOP_TENANT_CACHE_DIR` names the cache,
`BOOP_REPO_DIR` names the private checkout). The checkout is:

```js
git -C ${cacheDir} fetch --no-tags --no-write-fetch-head origin ${headSHA}
git clone --reference ${cacheDir} --no-checkout https://github.com/${owner}/${repo}.git ${repoDir}
git -C ${repoDir} checkout -B boop-review ${headSHA}
git update-ref refs/heads/${baseRef} refs/remotes/origin/${baseRef}
```

The refresh fetches the head **by SHA**, so it writes objects and
nothing else: no ref is created and `FETCH_HEAD` is not written, which
is what lets two reviews refresh the same cache at the same time
without a lock. Objects are content-addressed and written atomically.
The clone then borrows the cache's objects through git's alternates
(`--reference`): its own object store stays empty and it downloads
nothing the cache already holds. The borrow is live rather than a
snapshot, so a clone made before a refresh still resolves the objects
the refresh added. Measured against `qubitquilt/boop`: a reference
clone takes 0.38 s against 10.4 s for a full clone, and 4 KB of
private objects against 241 MB.

Nothing two reviews of one repository share needs a lock: the private
clone owns its config, its index, its refs and its object store, and
the cache only ever receives content-addressed object appends. The
structural index moves with the review (`BOOP_TOKENADE_DIR`): the image
pins it under the shared volume, and two reviews building their index
into the same SQLite databases would read each other's half-written
index. The toolchain caches stay shared — they are content-addressed
and worth keeping warm — but their prune leaves entries another review
wrote in the last ten minutes alone.

A cache the init Job has not populated answers the `git rev-parse
--git-dir` probe false, and the review clones its own repository from
the remote into its private directory.

**BOOP-15 tenant-PVC checkout.** When the receiver provisions a
per-tenant PVC (`BOOP_TENANT_REPO` + `BOOP_REPO_MOUNT_PATH`), the
`fetch` stage skips the clone: a `git rev-parse` probe detects the
empty-PVC case (falls back to a full clone), refreshes the tokenized
remote URL, fetches the base ref, and checks out
`boop-review` at the head SHA (`tenantPVCFetchAndCheckout` in
`git.ts`). The same local base
ref is created here, because the refspec fetch deliberately keeps the
base in the remote-tracking namespace. LFS objects come
from the BOOP-7 diff-scoped pull (`lib/lfs.ts`): `git diff
--name-only` over the review range → `git lfs ls-files --` per path
→ parallel `git lfs pull --include=<paths>` (concurrency 4, guarded
against flag-shaped paths). Falls back to a full LFS pull when the
`git lfs` binary is missing.

**Credentials.** The clone authenticates through a
`credential.helper = store` file and a gitconfig (both mode 0600)
inside a private per-run temporary directory. If the system temp directory
is inside the checkout, the runner fails before clone cleanup; set `TMPDIR`
to a directory outside the checkout. The runner sets
`GIT_CONFIG_GLOBAL` to that gitconfig, so the token never reaches the
clone URL, `.git/config`, or argv. Review and init cleanup remove the
directory on completion or failure. Review SIGTERM cleanup is
best-effort; init SIGTERM and SIGKILL cannot run it. Every remote git
call must carry that config. The scope resolver's on-demand merge-base
deepen (`git fetch --depth 500 origin <base> <head>` in
`diff_scope.ts`) passes it too — without it, a stacked PR whose base
ref is another branch fails the fetch with `could not read Username`
and the scope cannot be established (BOOP-344).

### Setup manifest (BOOP-8)

After the clone, the `fetch` stage loads `.boop/setup.yaml` from the
repo and runs the declared setup steps (with cache invalidation on
`cache_key_files` mtime+size). The manifest's `tests` list is
rendered into an `<available-tests>` block in the narrator's prompt
so the model runs the PR's actual wired-up tests instead of guessing.
Prompt-injection containment: `read_file` denies paths matching the
setup manifest (`tools.ts` denylist), so a hostile PR cannot read the
runner's own manifest back to the model.

### The sandbox runtime (BOOP-568)

The runner Job can run under gVisor, a userspace kernel, when the
receiver's isolation flag is on (`BOOP_RUNNER_ISOLATION=1`). One
thing does not work there: a **nested container**. A tenant's setup
manifest may declare a test that needs a container runtime of its own
(`docker run`, `podman`, a compose file), and under gVisor that test
cannot run.

So the runner says so. `lib/sandbox.ts` reads the kernel version
string (the read lives in that module, so no caller reaches for the
filesystem itself), and when the runner is under gVisor and the
manifest declares a container-runtime test, the `<available-tests>`
block carries a `<sandbox-note>` that names the step and tells the
narrator to report a failure there as an environment limitation
rather than as a defect in the change. A test that cannot run and
fails silently reads as a defect, and the tenant reads it.

**The limitation is expected, so the compatibility check asks for the
report, not for a nested container.** The gVisor compatibility
script's check 8 measures what the pod does with a container runtime
and then takes its verdict from the runner's own `sandbox.ts`: under
gVisor the runner has to produce the note, and the check passes when
it does. It fails when the runner would let a container-runtime test
fail silently. The pod's own behaviour (whether a nested container
works) is recorded in the artifact as the measurement, not as the
pass condition, because the runner cannot know the answer without
running a nested container itself.

The ceilings and the compatibility evidence are in
[infrastructure.md](./infrastructure.md#runner-isolation-gvisor); the
compatibility script is `apps/runner/scripts/gvisor-compat.ts`.

### Toolchain caches (BOOP-156)

The image puts Go, Python, Java and Rust on `PATH` for `run_command`,
and pins every per-language cache home under the tenant PVC's cache
root `/work/.boop-cache/` (`GOCACHE`, `GOPATH`, `CARGO_HOME`,
`PIP_CACHE_HOME`, `npm_config_cache` in the Dockerfile ENV block).
The container runs `ReadOnlyRootFilesystem: true` and the PVC mounts
only at `/work`, so the original `/opt/toolchains/*/cache` locations
were unwritable at runtime — the first `go test` died initializing
its build cache. Two halves to the repair:

- The `fetch` stage calls `prepareToolchainCaches`
  (`lib/cache-prep.ts`) after the clone: `mkdir` each cache dir the
  env names, then prune each dir oldest-first to `BOOP_CACHE_CAP_MB`
  (default 256 MB per dir). Fails soft per dir — a cache problem
  logs and never fails the review.
- `run_command` passes the cache vars (plus `JAVA_HOME`) through to
  its child shell. The child env is a replacement, not a merge;
  without the passthrough the toolchains fall back to
  `$HOME/.cache/...` on the read-only rootfs again.

Known limits, documented not fixed: no compiler in the image
(`node-gyp`, C extensions fail), no Ruby binary (BOOP-51), and
Maven/Gradle wrapper downloads are network (denied by the
`run_command` denylist).

## OpenCode host invocation

The runner hosts OpenCode in-process through `@opencode/sdk`. There is
no listener, no sidecar, and no subprocess: `lib/opencode/host.ts`
creates one embedded host per Job and every model call is one OpenCode
session (`lib/llm/call.ts` → `lib/opencode/call.ts`). `run()` awaits
`closeEngine()` in `finally`, after mode-specific cleanup, on success
and failure. The review's SIGTERM handler also closes the host before
exiting. Closing sessions alone leaves the host's timers active and
keeps a completed review's container alive until the Job deadline.

The host's global directories (config, data, cache, state) are
redirected to writable scratch through the XDG variables
(`lib/opencode/global-dirs.ts`, imported before any `@opencode/*`
module): the Job's root filesystem is read-only, so OpenCode's default
`$HOME` roots cannot be created there. The database and the session
location already live in scratch; the globals join them.

Each call keeps the envelope the stages were built around:

1. **One session per call.** `session.prompt` admits the assembled
   prompt, `session.wait` blocks until the turn ends, and the assistant
   messages supply the final text, per-step usage, and reasoning parts.
   The session is removed in `finally`, so a Job never accumulates
   history between stages.
2. **The caller's tools, not OpenCode's.** A plugin registers the
   runner's tool names once; `session.hook("context")` then replaces
   the request's tool set with exactly the caller's wrappers
   (`run_command`, `read_file`, `git_diff`, `code_search`, `git_log`,
   `edit_file`, `read_learnings`, `edit_learnings`) and drops every
   native tool. The fixer's read-only git surface and the chunked
   review's path scope ride the same wrappers as before. Argument
   validation, the per-tool deadline, and the concurrency cap run in
   `lib/opencode/bridge.ts`.
3. **The caller's system prompt.** The same hook empties OpenCode's
   own system prompt and project instructions and installs the
   caller's text, so the lens files and `buildBoopPrompt` remain the
   authority. Temperature and reasoning effort are set there too,
   because V2 ignores an agent's `request` block.
4. **Bounded loop.** `steps` (from `stepCap`, default 25 via
   `BOOP_STEP_CAP`) caps the tool turns; a request past the cap goes
   out with no tools and the model writes its answer. That final turn
   carries a notice ("this is the final turn: no tools are available
   and none will be"), because removing the tools is not enough on
   its own: a reasoning model that spends the last turn thinking ends
   the session with no text at all, and the run then reports an empty
   answer instead of a review. The adapter's budget watchdog reads the
   session's spend before each request and forces the same final
   no-tools turn once cost or tokens cross the cap. When that final
   turn still ends empty (step cap or budget), the adapter forces one
   more no-tools turn in the same session asking the model to
   summarize the findings reached so far, within the call's timeout
   budget, and marks the returned result `forcedFinalTurn`: the
   answer is partial by construction, expert telemetry carries
   `partial: true` for it, and review coverage derivation reports the
   run as partial rather than complete. If that turn also ends empty,
   the call throws the same named empty-answer error and the expert
   still counts as failed.
5. **Timeout.** `AbortSignal.timeout(timeoutMs)` bounds
   `session.wait`; on timeout the adapter calls `session.interrupt`,
   and the error keeps the `TimeoutError` name so the orchestrator's
   timeout-kill branch still fires. Abort-class errors
   (`AbortError`, `TimeoutError`, `RequestTimeoutError`) propagate
   unchanged; provider failures become
   `OpenRouter completion failed (<status>): <msg>` with the response
   body preserved.

Provider and credential come from the Job env:

| Var                         | Meaning                                                                |
| --------------------------- | ---------------------------------------------------------------------- |
| `BOOP_PROVIDER_CONFIG_PATH` | tenant provider profile JSON (authoritative when set)                  |
| `BOOP_PROVIDER_KEY_PATH`    | sibling key file for that profile; empty for a keyless custom endpoint |
| `BOOP_LLM_PROVIDER`         | `openrouter` (default), `opencode`, or `custom` when no profile is set |
| `OPENROUTER_API_KEY`        | credential for the OpenRouter provider                                 |
| `OPENCODE_API_KEY`          | credential for the OpenCode provider                                   |
| `BOOP_LLM_API_KEY`          | credential for a custom provider ID                                    |
| `BOOP_LLM_BASE_URL`         | optional endpoint override for tests or a gateway                      |
| `OPENROUTER_MODEL`          | model id; per-agent overrides still come from `agents.yaml`            |

A tenant provider profile, when the receiver mounts one, wins over the
env: the handshake reads `provider-config.json` (provider, model,
`base_url`, `protocol`), sets `OPENROUTER_MODEL` and the provider env
in-process, and reads the key from `BOOP_PROVIDER_KEY_PATH`. A `custom`
profile registers an OpenAI- or Anthropic-compatible provider in the
embedded host and may have no key. The legacy `OPENROUTER_API_KEY_PATH`
is only read when there is no profile.

The catalog resolves the model reference: `minimax/minimax-m3` and
`openrouter/auto` both map to the provider's catalog id. A model that
is not in the catalog fails closed before any request, except a custom
profile's model, which is registered from the profile itself.

### Sandboxing the clone

The session's Location is a scratch directory (`BOOP_OPENCODE_LOCATION`
or a per-process temp dir), never `/work/repo`. OpenCode's project
config discovery therefore never reads the PR's `opencode.json`,
`.opencode/` plugins, or `AGENTS.md`; `config.project` is off as well.
The tool wrappers reach the clone by absolute path, so a hostile PR
cannot turn its own files into instructions or plugins. As a second
line of defence, policies deny `plugin.use`, `mcp.use`, `skill.use`,
`websearch.use`, and every native tool (`shell`, `edit`, `read`,
`write`, `glob`, `grep`, `webfetch`, `websearch`, `question`, `skill`,
`subagent`, `execute`, image generation).

### Hardening carried over

- **Permanent 402** (`limit_source: openrouter_credits`) fails on the
  first attempt. The wrapped error keeps the body, and the degradation
  consumers re-detect it via `isPermanent402()`: the walkthrough
  rethrows it via `rethrowIfPermanent402()` (which stamps
  `nonRetryable` so the stage retry helper skips the remaining
  attempts, QUB-91), while the narrator converges on the same
  partial-failure synthesis as any other narrator failure — the
  call already failed on its first attempt, and the synthesized
  review is local prose over findings the experts already produced,
  labelled not-an-approval at confidence `low`.
- **Transient 402** (`in_flight_budget_exhausted`) keeps the boop-214
  cascade resilience through the adapter's retry loop, bounded by
  `BOOP_OPENROUTER_RETRY_WINDOW_MS` (0 disables it).
- **Model fallback** (`BOOP_OPENROUTER_MODEL_FALLBACKS`) is applied by
  the adapter: each entry is tried in order on a non-abort,
  non-credit failure.
- **Stream sinks** (BOOP-65): the session's events are normalized into
  the digest's vocabulary and written to
  `<streamsDir>/<runId>/<stage>/<stage>.jsonl` + `.summary.md` +
  `meta.json`; a failed or timed-out call keeps its partial stream.
- **Failure ledger** (BOOP-63): `serializeExpertFailure` →
  `expert-failures.json` + `expert-failures-detail.json`.
- **Usage**: assistant-message tokens and cost roll up into the same
  snake_case telemetry contract; `stepCount` is the number of
  assistant messages.

On an OpenRouter run the `BOOP_OPENROUTER_PROVIDER_*` routing
preferences and the model fallback chain ride the request's `provider`
and `models` options. Retired with the OpenRouter request shape: the
prompt-cache key and the Broadcast `session_id` on model calls. Routing
preferences are logged as inapplicable on any other provider. The Decisions API client still sends its
own Broadcast session id and identity headers.

## Decisions API (Jev)

BOOP-90 through BOOP-94 replace "prompt a chat model and parse a
label out of whatever it returned" with
`POST https://openrouter.ai/api/alpha/decisions` — Jev, a decision
model that answers typed questions with probabilities instead of
text. Three primitives, discriminated on `type`:

| Question | Answers                      | Returns                                            |
| -------- | ---------------------------- | -------------------------------------------------- |
| `choice` | Which of these options?      | `choice`, `probabilities` per option, `confidence` |
| `noul`   | Does this hold?              | `noul` — the probability of yes, and nothing else  |
| `score`  | Where on this ordered scale? | `score`, `probabilities`, `legend`, `confidence`   |

Two shapes in the API docs are load-bearing and easy to get wrong:

- **`noul` has no `confidence`.** It is a bare probability. A
  threshold on a noul is a threshold on `noul` itself. `choice`
  and `score` answers _may_ omit `probabilities` and `confidence`
  too, so every call site handles their absence rather than
  assuming them.
- **Every question in a request is evaluated independently
  against the same `state`.** That is what lets the validator ask
  four questions per finding and pay for one round trip.

**Where it is used.** `classify.ts` (BOOP-91) asks `pr_type` over
the seven `PR_TYPES` and `skills` over the 30 registry names, and
takes the top three by returned probability. `bundle_assignment.ts`
(BOOP-1372) asks one choice question per contract the survey named,
over the concern bundles that apply to that contract's kind, plus a
not-applicable option. `validate.ts`
(BOOP-92) asks `v_<i>` / `s_<i>` / `e_<i>` / `x_<i>` per finding;
the evidence question `e_<i>` — "is there enough evidence to judge
this?" — is the point. The old prompt had no way to say "no signal",
so a rubber-stamping model had to fake a `confirmed` to express it.
BOOP-472's `x_<i>` asks whether the finding asserts external-fact
behavior and, if so, whether the claim is cited in-repo or marked as
an assumption; an `uncited` answer that clears the external-claim
threshold rejects the finding when the verdict did not confirm it.
BOOP-1376 adds the packet's question and contract to the per-finding
state, so `v_<i>` is asked against the assignment the finding
answers, and `packet_completeness.ts` asks one `noul` question per
packet about whether that packet finished its own scope.

**Backstops (BOOP-93).** Four decisions already existed as strings
recovered by regex or silent default: the narrator's confidence line,
`normalizeSeverity`'s anything-outside-the-enum → `info`, the
synthesized `(unparsed response)` finding, and borderline kill-filter
drops. Each is a backstop — it takes today's behaviour as its answer
and only overrides when a decision clears its threshold. The
severity backstop fires _only_ for findings `normalizeSeverity`
actually demoted, so the normal path costs zero calls, and a
demotion that gets overridden is logged.

`parser.ts` stays a pure function: the narrator decision lives in
`runNarrator`, not in `parseReviewOutput`, so the BOOP-72 polisher
(which re-parses its own draft) is untouched.

**New decisions (BOOP-94).** Seven behaviours that did not exist,
each behind its own `BOOP_DECISION_<NAME>` switch, all **default
off**: complexity → dispatch tier, a mechanical-change
gate (walkthrough-only, or security-capable lenses on a
security-relevant diff), a credential-redaction guardrail on finding
bodies, STE meaning-drift detection, the STE polisher's per-span
acceptance check, prior-findings credit for the `not-verifiable`
bucket, and summary attribution. With a switch off, no request is
issued and the stage behaves exactly as it did.

**New decisions (BOOP-484).** Two more joined the list, same
posture — each behind its own `BOOP_DECISION_<NAME>` switch,
**default off**: `rule_escalate` chooses the severity a
project-rule violation should carry (a `choice` over the canonical
ladder, with the change and the finding's body as `state`), and
`mined_rule_promote` gates promoting a mined rule behind a `noul`.
Both sit alongside the behaviour they judge, never instead of it:
the escalator's regex stays as the fallback for every finding the
decision does not clearly answer. A held-back rule is not
promoted and is not persisted: the gate logs each held rule's
text, truncated, into the run log, which is the only record of
it, so a hold is reviewable evidence and not just a count.

**The packet completeness score (BOOP-1376, #1394).** A packet answers
the question(s) of the concern bundle(s) it carries about a slice of the
change, and it can answer badly: it can leave part of its scope unread,
or raise a concern it could not settle. The `packet_completeness`
decision asks one `noul` question per packet — "did this packet answer
its question completely?" — over the packet's own answer: its question
(covering every bundle on a multi-bundle packet), its scope, the ranges
it says it read, and the concerns it raised. The findings are not in the
state, so a score cannot suppress one. The score's **only** power is
to escalate: a packet that scores below the bar earns ONE follow-up
packet — scoped to the ranges it did not read, or to its own scope
when it read them all — and the follow-ups share the orchestrator's
bound. A packet that already earned a follow-up from a typed concern
keeps that one. It is **default on**
(the same posture as `bundle_assignment`: the score only exists on the
plan path, so today's dispatch is untouched) and it is
**fail-open** — a failed request, a missing answer and an unusable
answer all score nothing, escalate nothing, and keep every finding.

**The stage verdict (BOOP-371).** A stage's completion is a verdict.
The local gate answer is the default: the stage ran and its gate
accepted the result, so the verdict is "complete". The
`stage_verdict` decision — behind `BOOP_DECISION_STAGE_VERDICT`,
**default off** — can record a different one. A `choice` question has
no conservative direction, so a verdict below the threshold carries no
usable signal: the decision answers nothing, the stage keeps the
gate's verdict, and `state.stageVerdicts` has no entry for that stage.
The verdict only changes when the decision is confident that the stage
did not finish. The recorded verdicts live on `state.stageVerdicts`. The contract is
[workflow-contract.md](./workflow-contract.md) (clause C7).

**Operational shape.**

- **No new secret, no manifest change.** Same account and key as the
  chat path; `openrouter.ai` is already in the runner's egress
  allowlist (`apps/k8s/base/network-policy.yaml`).
- **Retry (BOOP-485).** Retry `429` and `5xx` (including `524` and
  `529`) within one 20s wall-clock budget. Retry a `402` only when
  `error.metadata.limit_source` is `openrouter_in_flight_budget` and
  `Retry-After` supplies a finite, positive number of seconds. Wait
  at least that long; if the delay cannot fit the remaining budget,
  fail immediately without another attempt. Permanent credit or key
  exhaustion (`openrouter_credits`, `openrouter_key_limit`), unknown
  classifications, unreadable bodies, and missing or invalid retry
  hints never make a `402` retryable. Classification follows the
  [OpenRouter limits documentation](https://openrouter.ai/docs/api/reference/limits#in-flight-spending-budget),
  whose JSON example was verified on 2026-11-04: `metadata.reason` is
  `in_flight_budget_exhausted`, while `metadata.limit_source` is
  `openrouter_in_flight_budget`. These are different fields, not
  competing source values. No live 402 was induced. The client does
  not classify by message text or the chat wrapper's broader legacy predicate.
  Every retry, including the first, uses exponential backoff: a
  500ms base doubles to a 4s cap, with +/-1s jitter clamped at zero.
  The first retry's delay is therefore at least zero and below 1500ms,
  not a guaranteed 500ms minimum. This preserves the existing jitter
  range while removing the unconditional immediate first retry.
  Transport failures retry within the same budget, including a body
  read interrupted after `200` headers arrive. The provider may have
  already billed that attempt; retrying can incur another charge.
  This is not an exactly-once billing guarantee: the existing bounded
  transport retry policy favors recovering an unreadable answer.
  A malformed `200` body, whether invalid JSON or invalid answers, never retries:
  the provider answered, so a second identical call would answer
  identically. A zero retry budget still permits one initial attempt.
- **Breaker.** Per decision (BOOP-483): three failures on one
  decision open that decision's circuit, and every later call for
  that decision short-circuits without issuing a request — a flaky
  question disables only itself, and the healthy decisions keep
  issuing requests. The failures that mean the account or the
  endpoint is dead (401/402/403) also count toward a run-wide
  breaker: three such failures with no success between them
  short-circuit every decision for the rest of the Job. A decision's
  counter clears on that decision's own success; the run-wide
  counter clears on any success — a call still in flight when the
  breaker opened can succeed and clear it again. One call is one
  outcome: a call that retries twice before failing counts one
  failure, not one per attempt, and the run-wide counter reads the
  terminal attempt's status only. This is the final policy (BOOP-485),
  not a deferred cross-attempt option: a transient `402` followed by
  a `5xx` feeds only that decision's breaker. Intermediate auth
  statuses do not disable healthy decisions when the final failure
  is non-auth. A terminal `402` still feeds both breakers once,
  including a classified in-flight hold whose retry budget runs out.
  The run-wide breaker bounds repeated unresolved account-level
  failures, including persistent budget contention; it does not prove
  the account is permanently dead. This trade-off is intentional. The
  isolation has a price: a 5xx
  outage spends each enabled decision's own three failed calls
  (each within its retry budget) before that decision's breaker
  opens — non-auth failures feed no run-wide counter, deliberately,
  until an outage is seen to outlive the per-decision breakers.
  `/api/alpha` is an alpha endpoint; one bad ten minutes must not
  add forty failed calls to a single run.
- **Model routing.** Each row in `lib/decisions/policy.ts` carries
  an optional `model` (BOOP-483), so a cheap binary question can
  route to a cheaper decision model. The client resolves the model
  per call: the call's own `model` wins, then the run-wide
  `BOOP_DECISION_MODEL` pin (`ctx.decisionModel`), then the
  decision's policy row, then the default `typesafe/jev-1.13`. No
  row names a model yet — a model move is tuning done against the
  recorded `decisions:<name>` lens rows, like a threshold.
- **Telemetry.** One `decisions:<name>` lens row per served decision,
  posted on the same endpoint as the expert rows, with the provider's
  `usage.cost` verbatim and the resolved model snapshot recorded. This
  is the measurement surface for tuning the thresholds.
- **Thresholds are data.** `lib/decisions/policy.ts` is the single
  table — thresholds, and since BOOP-483 the optional per-decision
  `model` column; TypeSafe documents that numeric score spacing on
  `jev-1.13` is weakly calibrated, so thresholds belong somewhere an
  operator can read them and tune against the recorded distribution.

The decision knob reaching the runner is a Job-template env var, not a
receiver change — the same idiom as `BOOP_VALIDATE_ENABLED` and
`BOOP_STE_LINT_ENABLED`.

### The criterion vocabulary (BOOP-552)

A criterion has two halves: the question the tenant writes, and the
dimension behind it that the engine evaluates. The dimension is
platform-fixed, and the list is closed.

`lib/decisions/criteria.ts` owns the list — `ticket-completion`,
`code-correctness`, `change-clarity`, `context-readiness`,
`review-coverage`, `finding-severity` — and each dimension's evaluation
contract: what the engine reads, and what a met answer means. A
dimension nobody can state a contract for is a dimension the engine
cannot judge.

The list and the styleguide's dimension table are checked against each
other by `lib/decisions/criteria.test.ts`, which reads the table. The two
are in different files and different processes, so the agreement has to be
measured somewhere. The API's criterion shape lands with the goal
endpoints that carry it (BOOP-551), and the same test will check the
API's enum against this list when it does.

The threshold bounds live in `lib/decisions/policy.ts`, beside the
per-decision bars they come from: the floor is 0.5 (the runner's own
lowest bar), the ceiling is 0.95 (a gate at 0.99 never fires on a real
answer), and the default is 0.8. A tenant may set a criterion's
threshold inside those bounds. The dimension, the stage structure and
the wording of a platform-owned criterion are the platform's.

The definition schema (BOOP-535) refuses a criterion on a dimension the
platform does not own, so a definition cannot carry a criterion the
engine has no contract for. It also enforces the bounds where a
definition is read: `lib/definition.schema.ts` reads the floor and the
ceiling from the threshold table and refuses a threshold outside them,
so a definition cannot carry one either. And a criterion list holds one
criterion per dimension: the dimension is the criterion's identity in
the console, so a list that carried one twice would give two criteria
the same key and the same test id, and the schema refuses such a list.

## The workflow definition reader (BOOP-535)

A workflow definition is a YAML document the receiver and the runner
both read, and they read different halves of it. The runner reads the
stage-level fields: the stage list, each stage's outcome criteria, its
retry budget, its rewind target, its deliverable and its dispatch and
signal. The receiver reads the workflow-level fields: the id, the
version, the runner profile, the entry, the deadline, the goal's
deliverable and the dispatch entries.

The split is
[ADR-WORKFLOW-B-04](./adrs/ADR-WORKFLOW-B-04-workflow-definitions-routing.2026-11-16.md)
decision 2: the runner interprets a definition's stages, and the
receiver holds the workflow's position in time. One engine, two views
of one document.

`lib/definition.ts` is the runner's half and `lib/definition.schema.ts`
is the schema itself: the zod shapes and the rules that hold across a
document. The schema's own README is `workflows/README.md`, next to
the definitions, and the contract test
(`lib/definition.contract.test.ts`) validates every document in that
directory, so a malformed definition fails the build rather than a Job.

**The readers share one corpus.** The receiver's reader and the
runner's schema are two implementations of one contract, and
`workflows/fixtures/readers.yaml` is what holds both to it: the
workflow-level cases carry one verdict that both readers have to
give, and the runner's own cases carry the verdict only the runner's
schema gives. The receiver's reader test reads the same file, so a
rule one side reads differently fails the other side's test. The
corpus does not remove the duplication; it makes a drift in either
implementation visible.

**The reader is lenient about the other side's fields.**
`readStageFields` strips the workflow-level fields, so a definition
carrying a malformed one still runs. The runner is not the component
that fails on those fields: the receiver is, and the contract test
catches them before either side sees the file.

**The threshold default is the runner's.** A criterion's threshold is
its own, then the workflow's, then `DEFAULT_CRITERION_THRESHOLD` (0.8)
from `lib/decisions/policy.ts` — the same table the per-decision bars
live in. The schema carries no default: a threshold is a calibration
knob, and calibration belongs where an operator can read it and later
tune it against the recorded decision rows.

**The digest is over the bytes.** `definitionDigest` is the sha256 of
the definition's bytes in hex, and the receiver computes the same
value in Go. The two implementations are pinned to the same expected
digest by their tests, so a change to either one that moves the digest
breaks a test on the other side.

**How a definition reaches a Job (BOOP-533).** The runner reads the
definition from one fixed, read-only path,
`/home/runner/.config/runner/workflow.yaml` (overridable with
`BOOP_WORKFLOW_DEFINITION_PATH` for local runs). The receiver passes
the hex sha256 of the exact bytes as `BOOP_WORKFLOW_DIGEST`. The
maintainer's Option A ruling settles the rollout:

- Neither bytes nor digest present: the runner uses the bundled
  `workflows/pr-review.yaml`, whose 32 stages are the existing
  `REVIEW_SUB_STAGES` in the same order with the same compiled gates.
  Current Jobs are unchanged.
- Either input present: both are required. A missing file or digest
  and a digest mismatch all refuse to start; no stage runs. The
  digest is computed over the bytes before the first stage.

The interpreter reads the stage list, retry budgets and rewind targets
from the definition. The compiled table in `lib/workflow.ts` is the
executor registry: it still owns every gate and run body, so the
existing workflow suite is the parity bar. Each stage's outcome
criteria are evaluated deterministically first (the compiled gate's
verdict), Jev second (`BOOP_DECISION_WORKFLOW_OUTCOME=1`, default
off), against the criterion's threshold. The definition's `retry`
count is the numeric ceiling for ordinary stage failures too, and
its `backoff` curve is used between attempts; an injected runner-wide
ceiling still caps the count. An unmet criterion spends one durable
attempt, waits the declared backoff and rewinds to the checkpoint
named by `rewind_to`; an exhausted budget halts. A rewind clears the passed markers it
repeats, and a halting stage is not left marked passed. The
definition's `goal.criteria` are judged once the defined stages and
the delivery stages are done, with the same backstop; an unmet goal
halts with its own reason.

A halt or refusal is written to the terminal status as a
machine-readable reason, not prose. The wire shape is the existing
`reason` field with the grammar:

```
workflow_halt code=<code> <field>=<value> ...
```

with a closed code set: `definition_digest_mismatch` (expected,
actual), `definition_input_incomplete` (missing),
`definition_unreadable` (path), `definition_invalid` (detail),
`unknown_definition_stage` (stage), `workflow_goal_unmet` (dimension,
met, total) and `retry_budget_exhausted` (stage, spent, max,
checkpoint). For example:

```
workflow_halt code=retry_budget_exhausted stage=narrate spent=3 max=3 checkpoint=gather
```

`formatHaltReason` and `parseHaltReason` in
`lib/workflow_definition.ts` are the two halves. The runner reports
the halt; it does not decide what the receiver does next.

### The triage workflow (`workflows/triage.yaml`, BOOP-571)

When invoked under the `triage` profile (`BOOP_PROFILE=triage`,
`BOOP_RUNNER_PROFILE=triage`, or `BOOP_WORKFLOW_NAME=triage`), the
runner executes the four stages declared in `workflows/triage.yaml`
(`apps/runner/src/lib/triage.ts`):

1. `issue-intake` — freezes the ticket metadata, SHA-256 body digest,
   and referenced repository file paths.
2. `confirm-reproduction` — verifies whether the issue reproduces or is
   confirmable against the repository.
3. `classify-issue` — decides whether the issue is a bug and whether it
   is actionable.
4. `triage-verdict` — builds a machine-readable `TriageVerdict` with
   `outcome` (`triaged` or `not_run`), `reproducible`, `is_bug`,
   `is_actionable`, `reason`, and `evidence`, POSTs it to
   `POST /api/runs/{id}/triage-verdict` via `postTriageVerdict`, and
   dispatches downstream `planning` through `POST /api/runs/{id}/dispatch`
   when actionable.

### The planning workflow (`workflows/planning.yaml`, BOOP-572)

When invoked under the `planning` profile (`BOOP_PROFILE=planning`,
`BOOP_RUNNER_PROFILE=planning`, or `BOOP_WORKFLOW_NAME=planning`), the
runner executes the four stages declared in `workflows/planning.yaml`
(`apps/runner/src/lib/planning.ts`):

1. `freeze-inputs` — reads the stored ticket (`BOOP-560`) and
   repository context (`BOOP_REPO_REF`, `BOOP_REPO_SHA`) and freezes
   both with deterministic SHA-256 digests.
2. `theme-match` — selects only confirmed tenant themes for grouping
   and separates any unconfirmed themes into `proposed_themes` for
   tenant confirmation so an unconfirmed theme never becomes a group.
3. `plan-items` — constructs structured plan items carrying a confirmed
   `theme_id`, `ticket_id`, `title`, `branch`, `scope`,
   `definition_of_done`, and `state`, refusing any item that names no
   confirmed theme.
4. `report-plan` — persists the plan durably to `POST /api/runs/{id}/plan`
   via `postDevelopmentPlan` and dispatches downstream `coding-foreman`
   through `POST /api/runs/{id}/dispatch` only when persistence
   succeeded and confirmed items exist.

### The coding workflow (`workflows/coding.yaml`, BOOP-573)

When invoked under the `coding` profile (`BOOP_PROFILE=coding`,
`BOOP_RUNNER_PROFILE=coding`, or `BOOP_WORKFLOW_NAME=coding`), the
runner executes the four stages declared in `workflows/coding.yaml`
(`apps/runner/src/lib/coding.ts`), taking one plan item from
`BOOP_CODING_PLAN_ITEM_JSON`. The trust envelope is recorded in
[`2026-12-24-coding-trust-envelope.md`](./references/2026-12-24-coding-trust-envelope.md).

1. `freeze-plan-item` — validates the plan item and the branch policy:
   the declared branch must be a safe branch name and must not be the
   repository default branch (`BOOP_DEFAULT_BRANCH`, defaulting to
   `PR_BASE_REF` or `main`) or a protected branch
   (`BOOP_PROTECTED_BRANCHES`). A refusal stops the run before the
   writer spends anything.
2. `write-change` — one tool-enabled model call (the fixer tool
   surface) writes the change the item's scope and definition of done
   describe; its recorded cost accumulates into the run's cost.
3. `run-tests` — the hard gate: the repository's own test command
   (`BOOP_CODING_TEST_COMMAND`, else detected: a Makefile `test`
   target, else an npm `test` script, else `go test ./...`) runs on
   the written tree. A failure — or no detectable test command —
   ships nothing.
4. `ship-pr` — commits the tree and pushes exactly
   `HEAD:refs/heads/<declared branch>` (the `fixPushRefspec` guard),
   opens the pull request against the default branch with the
   narrowed coding token, and records the outcome (cost plus PR
   coordinates) against the plan at
   `POST /api/runs/{id}/coding-result` via `postCodingResult`. The
   receiver stores the PR on the plan item, moves it to `in_review`,
   and writes its `plan_item_has_pr` edge row; failed gates record
   cost only.

### The coding foreman workflow (`workflows/coding-foreman.yaml`, BOOP-574)

When invoked under the `coding-foreman` profile (`BOOP_PROFILE=coding-foreman`,
`BOOP_RUNNER_PROFILE=coding-foreman`, or `BOOP_WORKFLOW_NAME=coding-foreman`),
the runner executes one stage slice of the definition in
`workflows/coding-foreman.yaml` (`apps/runner/src/lib/foreman.ts`), taking its
inputs from `BOOP_FOREMAN_SLICE_JSON`. The receiver-side durable foreman
workflow owns the plan's sequencing and submits slices one at a time; each
slice reports its outcome at `POST /api/runs/{id}/foreman-slice-result`. The
trust envelope is recorded in
[`2026-12-24-coding-foreman-trust-envelope.md`](./references/2026-12-24-coding-foreman-trust-envelope.md).

1. `confirm-context` (mechanical) — the enough-context gate: the plan must
   be tenant-approved (`approved` or `in_flight`) and every item must name a
   confirmed theme, a branch, a scope, and a definition of done. Short of
   that the slice reports `no_context` and dispatches nothing.
2. `group-and-dispatch` (mechanical) — groups items by theme and dispatches
   exactly one coding runner per item through
   `POST /api/runs/{id}/dispatch` (`workflow_dispatch.ts`), carrying
   `payload.plan_id`/`payload.plan_item_id`. The receiver's dispatch
   executor stamps the item into the coder Job's environment; the foreman
   never builds a coding Job.
3. `assess-acceptance` (mechanical) — for each pull request, requires both
   the review verdict (`met`) and every goal criterion at its tenant
   threshold against that verdict's dimension scores. A dimension with no
   verdict score fails closed.
4. `merge-or-iterate` (mechanical) — merges at acceptance with a direct
   REST merge call (merge-commit method, no admin bypass, only while the
   PR head equals the reviewed head) under the foreman profile's narrowed
   token, and records the attempt at `POST /api/runs/{id}/merge-record`. A
   branch-protection refusal (HTTP 405) records the distinct
   `merge_refused_by_branch_protection` outcome and halts the plan.
   Otherwise it dispatches a fix coder carrying the review feedback in the
   plan-item JSON (the coder prompt gains a feedback section, and its ship
   stage reuses the item's already-open pull request). Coders that failed
   before opening a PR retry the same way.

### The learning workflow (`workflows/learning.yaml`, BOOP-575)

When invoked under the `learning` profile (`BOOP_PROFILE=learning`,
`BOOP_RUNNER_PROFILE=learning`, or `BOOP_WORKFLOW_NAME=learning`),
the runner executes the definition in `workflows/learning.yaml`
(`apps/runner/src/lib/learning.ts`), taking its inputs from
`BOOP_LEARNING_CONTEXT_JSON` — the head commit, its linked pull
requests and tickets, the tenant's themes, the linked goals with
their criteria, and the linked runs' verdict scores, stamped by the
receiver's dispatch executor from store rows. The stages are:

1. `freeze-commit` (mechanical) — freezes the head commit and
   refuses a head that is not on the base branch or carries no
   commit SHA, before any other work.
2. `gather-context` — dedupes the linked pull requests and tickets
   and records which evidence the impact stage may cite.
3. `assess-impact` — identifies the business and product impact of
   the change attributed to pull-request or ticket evidence. A
   direct push with neither records provenance only; an
   unattributed claim is never recorded.
4. `goal-progress` — measures progress against the linked goal's
   criteria from the latest linked verdict's dimension scores, and
   omits goal progress entirely when there is no goal, no criteria,
   or no measurable verdict.
5. `record-knowledge` (mechanical) — resolves the theme (the linked
   ticket's adopted theme wins; otherwise confirmed themes are
   token-matched, and only a confirmed theme holds entries),
   validates the attribution floor (a run behind the entry, a
   ticket or a commit behind it, a confidence in `[0, 1]`), and
   posts each entry to `POST /api/runs/{id}/knowledge` via
   `postKnowledgeEntry`. The default entry builder composes the
   entry deterministically from the gathered context; an injected
   builder may replace it, and every builder's output passes the
   same validation first.

The trigger is a push to the base branch (see
[`docs/receiver.md`](./receiver.md) "Learning runs and knowledge
entries"); the GitHub App's push-event subscription is an
App-side setting outside this repository and is unconfirmed at the
time of writing (see the trust envelope).

## Prompt construction (`buildBoopPrompt`)

The runner uses the 35-sub-stage pipeline listed under
[Review pipeline](#review-pipeline-sub-workflow). Seven LLM prompt
templates are in play (an eighth one-shot meta-review fallback runs
only when `BOOP_VALIDATE_ENABLED=0`):

1. **Walkthrough** — `lib/walkthrough.ts:buildWalkthroughPrompt`.
   One LLM call reads the diff and produces a 10–20 sentence
   human-readable summary. The expert sub-agents consume it
   as shared context. Carries `ctx.reviewScopeBlock` (BOOP-297)
   so the walkthrough stays on the selected files. Before the experts
   see it, `lib/walkthrough_verify.ts` checks every file pointer
   against the checkout and drops the lines that cite a path which
   does not resolve (BOOP-327). The check is fail-open: an error keeps
   the original text.
   A pointer to a file the PR does not change is a hallucination; a
   pointer to a file the PR _does_ change, written as a bare
   filename, is an abbreviation. The check knows the PR's changed
   file set, so a bare name exactly one changed file carries
   resolves to that file and its line survives. Without that, the
   2026-10-21 local run of higharc/product#25586 lost 4 of its 14
   changed files' walkthrough coverage to bare-name references.
2. **Expert dispatch** — `lib/experts.ts:buildExpertPrompt`.
   Each expert is one LLM call. The system prompt is the
   skill's markdown (`review/<name>.md`, prepended by the shared
   contract in `review/_contract.md`). The user
   message is the walkthrough + the diff + the PR context.
   The expert returns JSON: `{ findings: Finding[] }`.
3. **Contract survey** — `lib/contract_survey.ts`. One
   tool-enabled call reads the diff and names the contracts the
   change touches; the changed line ranges are the runner's, read
   from git, so a model cannot put a hallucinated line number in a
   packet's scope. The concern bundle per contract comes from
   `lib/bundle_assignment.ts` (one Decisions request, one choice
   question per contract), and the packets' answers from
   `lib/packet_reader.ts`.
4. **Validator** — `lib/validate.ts:buildValidatePrompt`. The
   challenge pass over the surviving findings (BOOP-66 grounds
   it in the experts' stream digests).
5. **STE polisher** — `lib/ste-lint-agent.ts:buildPolisherPrompt`.
   Narrow rewrite prompt: the draft + a surface-scoped violation
   list + the threshold. The method itself (the role, the two passes,
   the fidelity contract, the output contract) lives in the agent
   file `skills/boop/agents/ste-polisher.md`, which the runner loads
   as the system prompt — so the prompt carries only what the runner
   alone knows, and the instructions are not paid for twice on every
   iteration.
6. **PR narrative** — `lib/pr_narrative.ts:generateNarrative`.
   Local mode only; authors/amends the per-PR grounding narrative.
7. **Narrator** — `lib/openrouter/prompt.ts:buildBoopPrompt`. The
   final LLM call synthesizes the walkthrough + the gathered
   expert findings into the structured block. The
   narrator does not walk the catalog (the dispatched skills did).
   It also carries `ctx.reviewScopeBlock`, and the summary stage
   appends the mechanical coverage footer after it returns
   (BOOP-297).

The orchestrator (`skills/boop/SKILL.md`) is read from the
ConfigMap mount at `/home/runner/.config/runner` and
inlined into the narrator's prompt. Only the dispatched skills'
markdown files are
read into the per-expert prompts (one per call) — they
are not inlined into the narrator's prompt. The
`..data -> ..2026_…` symlink can be transiently
inconsistent right after pod start, so each read retries
with a 1s linear backoff (5 attempts).

Frontmatter (`---\n…\n---\n`) is stripped from each file
before inlining so the model sees clean prompt content.

The reads are plain `fs.readFile`. There is no read adapter: see
[Structural index](#structural-index-tokenade) for why.

The narrator's prompt (the only one the orchestrator
runner module builds) has the structure:

1. Role: "You are the narrator for the BoopPr GitHub App's
   multi-expert review. ..."
2. Output format spec (the `=== SUMMARY ===` / `=== INLINE COMMENTS ===`
   / `=== END ===` block — see
   [output format](./webhook-contract.md#output-format)).
3. Output rules: 3-8 inline comments, each anchored with a verbatim
   `existing_code` snippet from the post-diff file, only on
   added/modified lines, no empty sections.
4. Orchestrator (boop skill body, frontmatter stripped). Describes
   the narrator's role: synthesize, do not re-walk.
5. Walkthrough (human-readable summary of the PR — see below).
6. Expert findings (the source material to synthesize).
7. PR context (owner/repo, PR number, head SHA, base ref, working dir).

## Output parsing (`parseReviewOutput`)

The model is required to emit exactly:

```
=== SUMMARY ===
<markdown>
=== INLINE COMMENTS ===
{"id":"B1","path":"to/file.ext","existing_code":"<verbatim post-diff line(s)>","body":"<comment>"}
{"id":"F2","path":"to/other.ext","existing_code":"<verbatim post-diff line(s)>","body":"<comment>"}
=== CONFIDENCE ===
high | medium | low
=== END ===
```

The parser (`openrouter/parser.ts`):

1. Runs three block matchers in order — strict (all markers),
   no-opener recovery (missing `=== SUMMARY ===`, the 2026-08-28
   incident), and missing-END recovery (the agent SDK's stopWhen
   fired mid-loop; anchored on `=== CONFIDENCE ===`). A pre-matcher
   gate rejects tool-call-hallucination completions (DSML /
   `tool_use` / JSON function-call wrappers) with a specific
   reason. Each match result passes a structure sanity check on
   the SUMMARY body: a real review is at least 200 bytes, contains
   a markdown heading or a finding table, and does not look like a
   JS string-concat echo, a fake shell transcript, or a raw error
   string. Failures return an empty summary + a `parseError`
   reason; the runner skips the post and surfaces the reason in
   the status thread.
2. For each line in the INLINE COMMENTS block, prefers the BOOP-438
   JSON object (`{"id","path","existing_code","body"}`), then the
   `<finding-id>: path:line: body` form (the boop-210-5 contract),
   then the oldest legacy `path:line: body` shape. A JSON line
   carrying `existing_code` is recorded with `line: 0` (the anchor
   sentinel — the line is resolved later); a JSON line with no
   snippet honours its `line`. Builds
   `{ path, line, body, narratorId?, existingCode? }` records.

### Snippet anchoring (BOOP-438)

A JSON inline carries a verbatim `existing_code` snippet instead of a
model-computed line. The narrate stage resolves each snippet against
the diff via `lib/line_anchor.ts`:

- `parseUnifiedDiff` splits `git diff <range>` into per-file hunks.
- The matcher normalises every line (trim, strip one leading `+` / `-`
  marker) so indentation and a copied diff marker are ignored, then
  slides the snippet over the hunk's new-side lines (context + added).
  Deleted lines are never used: they have no post-diff position, and
  every comment posts with `side: "RIGHT"`.
- The file-content fallback (a snippet longer than the hunk's context)
  only anchors when its first line is itself a new-side hunk line; the
  range clamps to that line. A line outside the diff is rejected by
  GitHub (422), so it must fold rather than post.
- Before giving up, a snippet unique to a _different_ in-diff file is
  re-filed there — a model-free relocation for a
  declaration/implementation split. Zero or multiple hits decline.
- A snippet that matches nothing gets the sentinel `line: 0`. The
  comment is never posted at a guessed line: `postInlineComments`
  skips `line <= 0`, and the narrate stage renders the finding under
  **Findings without a resolved anchor** — unless the comment's path
  sits outside the changed-file set, in which case BOOP-361 routes it
  under **Adjacent observations** instead (below). Its Findings row is
  dropped only when the comment carries the finding's id and no anchored
  inline claims that id — a legacy id-less comment keeps its row,
  because a shared path proves proximity, not ownership. The inlines
  checklist row reports the demoted count.
- **BOOP-361 (out-of-scope comments are adjacent, not folded).** A
  folded comment whose path sits outside the scope's changed-file set
  renders under **Adjacent observations** instead of the fold section:
  the fold's presented table derives a tier badge from the id prefix,
  and no tier applies to a file this PR does not change. The finding
  renders once — through the reconciler's moved row when it had one,
  through the comment itself when it did not. The marker is only
  evidence when the set it was measured against is populated, and a
  fold that ran without a resolvable scope keeps today's routing.
  `State.unanchoredInlines` still records every folded comment with its
  marker: the artifact documents the anchoring truth even when the
  summary renders the finding elsewhere.
- A comment with no snippet (legacy output) keeps its model line.
- A multi-line snippet (`endLine > line`) posts as GitHub's
  `start_line`/`line` range; a single-line snippet keeps the one-line
  shape.
- **BOOP-357 (scope-aware demotion).** The anchorer reads the scope's
  authoritative changed-file set (`ctx.scope.changedFiles`). A snippet
  whose file IS in the PR's changed set but whose snippet did not match
  is never demoted to prose-only: it resolves to that file's first
  new-side line and stays `anchored: false`. The resolver records the
  guess internally as `lineGuessed: true`. `resolveReviewAnchors` is
  its one consumer, using it to keep the guess in the postable bucket;
  it is not serialized onto the inline comment. Out-of-diff findings
  remain distinguishable by their `line: 0` sentinel, not by a marker's
  absence. The guess scans every hunk, so a deletion-only first hunk
  does not hide a later hunk's new-side line. If a comment is filed on
  the old path of a renamed file, membership and the returned path use
  the diff entry's new-side path.
- **BOOP-356 (the folded rows are data).** The comments the narrate
  stage folds land on `State.unanchoredInlines` as structured rows —
  path, the finding id the summary bullet shows (`narratorId`), the
  body, and the resolved path-in-diff marker — and the local review's
  artifact writer emits them as the `unanchored` array of
  `findings.json`, counted as `findingUnanchored` in the manifest.
  The marker is the resolver's rename-followed membership of the
  finding's location in the scope's changed-file set, and a
  snippet-carrying folded row's path is the diff entry's new-side path
  — the rule the guess branch already used — so such a row's path and
  its marker agree (a comment filed on a renamed file's old path
  reports the new-side path). A snippet-less (legacy) row is the one
  exception: it keeps its parsed path while the marker still resolves
  rename-followed, so a legacy row's path can disagree with its marker
  on a renamed file. `true` = a real PR file that lost its anchor (for
  example a deletion-only file), `false` = a path outside the diff,
  absent = the fold ran without a resolvable scope (no checkout,
  failed scope resolution). A postable guess is a posted inline, never
  an unanchored row. The scripts read State; they never re-resolve
  anchors.

The reconcile/synthesis passes (`summary_reconcile.ts`) treat a `0` line
as "no inline anchor": they ignore it rather than emitting a `path:0`
cell, and fall back to the canonical finding's pin.

The runner then:

- Reconciles the summary's `## Findings` table against the canonical
  kill-filter findings (`lib/summary_reconcile.ts`). Rows are matched
  by id, patched to the canonical severity + path:line, and dropped
  when the id maps to nothing canonical (the boop-210 incident: the
  summary's B1 row pointed at the wrong line). When the table ends up
  with zero kept rows while inline comments exist — every narrator row
  dropped, or no table at all — the reconciler synthesizes rows from
  the inline comments so the posted summary never carries an empty
  Findings section next to posted inlines. A tagged inline
  (`narratorId`, the narrator's row label) that maps to a canonical
  finding inherits that finding's tier; unknown or unmapped ids fall
  back to the Info tier.
- **BOOP-361 (Adjacent observations).** The reconciler also receives
  the scope's changed-file set (`ctx.scope.changedFiles`, BOOP-358). A
  row whose anchor sits outside that set cannot carry a PR tier — it is
  not this PR's code (ADR-RETRO-C-03) — so the row leaves the Findings
  table and renders under **Adjacent observations**: a bullet with the
  canonical path (no line — the placement check strips a `path:line` no
  posted inline matches) and the finding's body, with neither a tier
  cell nor the tier-prefixed id. The membership check reads the row's
  anchor through one shared expression (the walk branch and the
  synthesis branch cannot disagree): the snippet-resolved inline's path
  when the row's matching inline carries a snippet — the anchoring
  layer judged that anchor, rename-followed and relocation-aware —
  else the canonical pin. A finding pinned at a renamed file's old path
  keeps its tier when its inline anchors on the changed line; a literal
  lookup would demote it beside an inline that posts there. A legacy
  inline (no snippet) never went through the resolver, so its path is
  the model's own claim and decides nothing. The
  section appears only when something landed in it, and it merges into
  the section when the narrator already wrote one. A synthesis-routed
  inline whose anchor sits out of scope takes the same route, and the
  fold computation (`state.dedupeRecord`) does not count the
  finding as folded — it is rendered, just not as a tiered row. The
  narrate stage reads the moved rows' narrator ids so the unanchored
  fold cannot render the same finding a second time, and a comment the
  route promotes (its finding had no table row) drops out of the dedupe
  record through the same narrator-tag resolution, so the artifact says
  rendered-adjacent rather than narrator-folded. Without a resolvable
  scope (or with an empty set, which says nothing about membership)
  every finding tiers as before.
  The `table_reconcile` log row carries `rowsSeen` / `rowsPatched` /
  `rowsDropped` / `rowsSynthesized` / `rowsAdjacent` plus
  `severityClaims` (BOOP-80) and
  `canonicalFolded` — the
  candidate list for the invisible set: canonical findings the posted
  table no longer represents (BOOP-82 splits it below). The narrate
  stage partitions it into the overflow rows that render in the
  "Also flagged (not inlined)" section and the folded record
  (`state.dedupeRecord`, emitted as `folded` in
  the artifact's findings.json and counted as `findingFolded` in the
  manifest). The 2026-09-16 retro: two experts posted the same
  finding, the table showed one row, and nothing said so.
- **BOOP-360 (Non-Issues).** The reconciler also renders verified
  non-issues: findings stamped `kind: "non-issue"` never enter the
  severity index — no narrator id, no table row, no fold record — and
  each renders as a bullet under **Non-Issues (explicitly verified)**:
  the verified file (when the expert pinned one) followed by the
  verification statement. The section merges into the narrator's own
  Non-Issues prose when the narrator wrote one, and is created after
  the Findings table (after Adjacent observations when that section
  rendered) when it did not. The narrate stage filters non-issues out
  of the narrator's source list so the table's positional id contract
  holds, the challenge and adversary passes never see them either, and
  the artifact counts them apart (`non_issues` in findings.json and
  kill-filter.json, `findingNonIssue` in the manifest).
- **BOOP-82 (Also flagged).** The narrate stage renders the findings
  the posted comment hides. A posted canonical finding with neither an
  inline comment nor a Findings-table row — "visible = inlined ∨
  tabled" — renders in **Also flagged (not inlined)**: one row per
  finding with the canonical id, the severity tier, the `path:line`
  anchor (or a `no anchor` cell — BOOP-79's salvage residue lands
  there once it exists), and the title. The section sits between the
  narrator's Inline comments prose and Non-Issues (before "What this
  PR does well" when the narrator wrote no Non-Issues heading), merges
  into a section the narrator already wrote, and never renders empty.
  The candidate list is the reconciler's `canonicalFolded`; findings
  already visible some other way are excluded — a finding whose inline
  comment posts (the inline-rendered set reads the same
  `buildInlineIndex` mapping the row matcher uses, tagged and
  positional), one the adjacent route promoted (BOOP-361), and one the
  unanchored fold renders as prose (BOOP-438; that finding counts in
  the folded record as `anchorless-fold` instead of rendering twice).
  The folded record keeps the no-row entries the section does not
  render — including inline-only-visible ones — so the invariant's
  terms stay disjoint. The cap is 12 rows; beyond it the section ends
  with a pointer to the
  artifact bundle's findings ledger and the remainder count as folded.
  With the overflow term, BOOP-69's posted-vs-comment invariant reads
  **posted − unanchored == Findings-table rows + folded + overflow
  rows**; findings.json carries the rendered list (`overflow`, omitted
  when empty) and the manifest counts it (`findingOverflow`), so the
  invariant is checkable from the bundle alone. The kill filter's
  semantics are unchanged: the section draws only from the posted
  ledger — findings the filter rejected never render anywhere, and
  only canonical findings that survived it reach the section.
- **BOOP-80 (TL;DR severity claims).** After the table walk, the
  reconciler reconciles the TL;DR's severity picture against the same
  canonical index. A review-wide numeric blocking count that disagrees
  is rewritten in place: `two blocking bugs` becomes `one blocking bug`.
  The substitution touches the number and its noun only, never the prose
  around it. A count scoped to one file (`One blocking bug in src/a.ts`)
  describes that scope, not the review total, and is left as written.
  The scoped claim is still checked against the blocking findings at
  that location; a false scoped count becomes a gap. A
  finding the prose names as blocking — by narrator id, an
  exact `path`/`path:line`, or its title quoted in the sentence — with
  no table row gets its canonical row appended (id, tier, `path:line`,
  title), and the row is recorded as kept so BOOP-69/BOOP-82's fold and
  overflow accounting cannot render it twice. The reference scan is
  clause-local: a path or id in a separate `;` or contrast clause is
  not treated as part of the blocking claim, so a safe clause's path
  cannot create a gap. A named finding whose canonical path sits
  outside the changed-file set routes to **Adjacent observations**
  instead of the Findings table (BOOP-361), and does not count toward
  the review-wide total. Membership reads the same snippet-resolved
  inline anchor as the table walk, so a renamed-file blocker whose
  inline resolved onto the changed file still counts. An explicitly
  blocking id that names a
  follow-up (`F1 is blocking`) is resolved: its row keeps the ledger's
  Follow-up tier and the severity mismatch becomes a gap. The appended
  row's canonical anchor is admitted to the placement check, so the row
  keeps its location even when no inline comment posts there.
  A reference the narrow rewrite cannot resolve — an id or path the
  ledger does not record, a non-numeric count — becomes a
  `coverage.gaps` entry and a `summary severity claim mismatch` run-log
  line; `state.severityClaimDegraded` marks the run. The summary still
  posts (BOOP-53 is the fallback), but the operator sees the mismatch
  rather than a silently invented ledger fact. The legacy textual
  confidence header, when a replayed summary carries one, gets the same
  blocking-presence check; every clause asserting blocking presence is
  removed before the corrected claim is written, so a contradiction
  cannot survive. A current run posts the derived badge, so that path
  is normally dormant. Findings the pre-existing gate stamped
  (BOOP-471) are not counted as blockers: they are a note, not a
  blocker for this diff.
- Posts the summary as a single `POST /repos/{owner}/{repo}/issues/{n}/comments`
  with the `## Boop review` (or `re-review #N`) header, the body,
  the `### Artifacts` block, and the standard footer. The artifacts
  block sits directly above the footer and names the run id, the
  dispatched lenses, and — when the run has an artifact dir — the
  bundle path (findings ledger, coverage, timing) and the per-lens
  stream digests. The footer links the tenant PR view and the run
  view (both `<PUBLIC_API_URL>/t/<slug>/…`, from `BOOP_PR_URL` and
  `BOOP_RUN_URL`); when the public origin is unset they render
  unlinked. It never prints the in-cluster dashboard Service URL. The
  2026-09-16 retro: the comment's only run pointer was the footer
  hash while a 231-file evidence bundle sat unlinked on disk.
- Posts each inline as `POST /repos/{owner}/{repo}/pulls/{n}/comments`
  with `commit_id`, `path`, `line`, `side: "RIGHT"` (plus
  `start_line`/`start_side` for a multi-line snippet). Each inline is
  independent — a single failure does not block the rest. An inline
  with the BOOP-438 sentinel `line: 0` is skipped (not posted) and
  counted as `unanchored`; its body already lives in the summary.

The summary body is trimmed to 65 KB (GitHub's hard cap on issue
comments) by replacing the tail with `…(truncated)`.

### Summary + inline placement check (QUB-146)

`postReview` enforces the inline-only rule mechanically: the summary
may not introduce a `path:line` that has no matching inline comment,
so `dropUnreferencedPathLineRefs` (`github/comments.ts`) strips
unreferenced `path:line` mentions against the computed inline key
set. BOOP-82: the runner-owned **Also flagged (not inlined)** section
is exempt — every row there is a canonical finding with deliberately
no inline comment, and its Location cell is the finding's real anchor.
BOOP-1379: the runner-owned **Review coverage** section is exempt the
same way — its ranges are scope statements about what the review read,
not references to a finding's anchor. The exemption runs from those
sections' headings (one shared spelling, exported from
`summary_reconcile.ts`) to the next `##` heading, and never touches
narrator prose. The posted body carries confidence +
verdict badge images and
the `<!-- boop-head-sha: … -->` + `<!-- boop-review-id: … -->`
markers; `findExistingSummaryCommentID` matches those to update (not
duplicate) an existing summary for the same run/head. Each posted
inline embeds its tier badge image, `<!-- boop-inline: path:line:hash -->`
(`inlineKeyForComment`) and `listExistingInlineComments` dedups re-posts
against it. Each landed inline also contributes a canonical narrator id
(`B1`) → REST comment id entry; `inlinesStage` stamps the matching
finding as `posted_comment_id`, the join key the receiver's thread map
caches as `github_thread_node_id` (`docs/receiver.md`). An untagged
legacy inline posts but contributes no entry, and a failed post or one
whose payload carried no id contributes none either.

## Static analysis (sub-workflow: `static-analysis`)

The `static-analysis` sub-stage (BOOP-363, `lib/static_analysis.ts`)
runs the reviewed repo's own toolchain — `tsc --noEmit`, `eslint
--format compact`, `oxlint --format json` — against the changed files
from the review scope (`ctx.scope.changedFiles`, BOOP-358) and parses
the output into findings that join `state.findings` under the
`static-analysis` expert id. It runs **before the kill filter** —
right after `obligations`, the same wiring that pass uses — so its
findings meet the same gates every other finding meets: the kill
filter, the validator, and the narrator, and they reach the table
rows and inline comments the author actually reads.

The pass is **mechanical** in the ADR-RETRO-C-02 sense: no LLM call, no
skill catalog, no survey. Tool detection is one
`npx --no-install <tool> --version` probe per tool — the invocation
shape itself, so presence here means the run will find the tool too;
`--no-install` keeps an absent tool from triggering an npx registry
fetch. A tool that is absent means its slot silently contributes
nothing.

tsc runs **project-aware**: passing files as arguments makes tsc
ignore tsconfig.json entirely — path aliases turn into false `TS2307`
blocking findings and the repo's own strict flags never apply. The
pass walks up from each changed TypeScript file to the repo root to
find its nearest tsconfig.json, groups the files by the config that
would check them, and runs one `tsc -p` check per distinct config —
at most three, prioritized by how many changed files each covers.
Each run's findings are re-based to repo-relative paths and filtered
to the changed set, so a pre-existing error on an untouched file is
dropped, never posted.

Only two cases reach the bare file-args form, and both are honest: a
file with no tsconfig.json above it in the repo (nothing to ignore, no
path aliases to mis-resolve), or a config beyond the three-project cap
— and the cap case is dropped from tsc coverage and logged, never
downgraded to the file-args form. A **discovery failure is different
from absence**: only ENOENT means "no config here, keep walking"; any
other read error aborts discovery, and tsc is then skipped for the run
and logged (`tsconfig discovery failed; skipping tsc`). Treating "I
could not read it" as "there is none" would send configured files to a
tsc that ignores their config and post false blocking findings.

`tsc` also checks its **dependency precondition** (#1512): before
invoking `tsc --noEmit` for a tsconfig project or fallback file, the
pass walks upward to the repo root looking for an installed, non-empty
`node_modules` directory. When none is present (or the check fails),
`tsc` is skipped and logged (`node_modules not installed; skipping tsc`
or `node_modules check failed; skipping tsc`) rather than emitting
missing-dependency `TS2307`/`TS7026` cascades that would trip the
deterministic `code-correctness` verdict. When a partial workspace has
`node_modules` installed but specific packages or JSX ambient types are
still absent, the `tsc` parser checks `node_modules/<pkgRoot>` upward to
the repo root (`@types/node` for `node:` built-ins) before filtering an
external-specifier `TS2307`/`TS2792` — dropping it only when the package
root is absent and preserving broken subpath imports (such as
`@boop/ui/deleted-component` or `next/nonexistent`) when the package is
installed. It also drops `TS2688`, `TS2875`, `TS7026`
(`JSX.IntrinsicElements`), and per-file downstream cascades on files
with a direct missing-dependency error (`TS7006`, `TS7031`, `TS2786`,
`TS2741` on `'children'`, `TS2503` on `'React'`/`'JSX'`/`'NodeJS'`, and
`TS2304` on `'React'`/`'JSX'`), while preserving broken
relative/path-alias `TS2307` imports and genuine type errors.

The pass is **budget-bounded**: a 30-second timeout per lint
invocation and a 60-second one per project tsc run, lint runs chunked
at 20 files, and a hard cap of 200 findings. The cap trims
round-robin across the tool runs rather than first-come-first-served,
so one noisy tool cannot evict every other tool's findings when the
cap bites; hitting the cap is logged, never a failure.

The pass is **fail-soft**: a missing toolchain, an empty changed-file
set, no `repoDir`, or a tool that crashes each land as a silent no-op
(`ran: false`, zero findings) — never a run failure. A tool whose
output does not parse contributes zero findings rather than an error;
the parsers handle the real formats (tsc's `path(line,col): error
TSxxxx:` lines, eslint's compact `path: line L, col C, Severity -
message (rule)` lines, oxlint's JSON `diagnostics` array whose spans
carry the 1-based line/column).

One execFile contract matters and is pinned by a test: the production
seam is `promisify(child_process.execFile)`, which resolves
`{stdout, stderr}` on exit 0 and **rejects with the streams** on any
other exit. A linter's contract is inverted — it exits non-zero when
it finds problems — so the pass treats a rejection carrying a numeric
exit code as the findings payload, not a crash. A rejection without a
numeric code (ENOENT, a spawn failure, a timeout kill) records exit 1
in the exits map but its partial output is discarded — a killed run
can never parse into findings. When a tool exits non-zero and nothing
parses out of its output, the pass logs that gap instead of leaving a
silent zero.

The stage's gate always passes — the no-op decision lives inside the
run function, so a repo without a toolchain still records the stage in
the checklist rather than skipping a row.

## STE polish (sub-workflow: `ste-lint-mechanical` + `ste-lint-polisher`)

After `parseReviewOutput`, the review sub-workflow's last two
stages drive the mechanical STE rules to the configured threshold.
They replace the old single-pass `lib/ste-lint.ts` log-and-skip
behaviour with a dedicated agent + adaptive loop.

The rule set is the two-pass STE80 method
([Dodaios/ste80-humanizer](https://github.com/Dodaios/ste80-humanizer),
after Karpathy's "80% of the way to ASD-STE100"):

- **Pass 1, AI tells (`§n`).** Staged contrasts (`§1`), dramatic
  closers (`§2`), deep-sounding sayings (`§3`), run-ups (`§4`),
  arguments with no one (`§5`), dashes used as glue (`§8`), stacked
  hedges (`§9`), AI words (`§12`), inflated significance (`§13`),
  shallow `-ing` riders (`§15`), vague authority (`§17`), curly
  quotes (`§21`), chatbot residue (`§22`), knowledge-limit hedges
  (`§23`).
- **Pass 2, STE80 structure (`Sn`).** One idea per sentence and the
  22 / 27 word caps (`S2`), six sentences per paragraph (`S13`), no
  semicolons (`S15`), active voice and simple tenses.

**Hard versus advisory.** A hard rule is one a careful writer rarely
breaks on purpose; one sighting counts toward the budget. An advisory
rule is the method's "weak alone": one sighting proves nothing, so it
never moves the drift count. Advisory violations are listed for the
polisher but never count toward the threshold, so a style opinion
cannot spend an iteration or trip the small-drift band. `countDrift` is
the single owner of the number; `countAdvisory` reports the rest.

The advisory set follows upstream's own 80% column, which is the
column this repo writes at. Three rules moved on that reading, and
nothing was hardened:

- `S15` contractions. Upstream's 80% column allows contractions
  ("Yes, in casual text"); only strict mode bans them. The semicolon
  half of `S15` stays hard — upstream bans semicolons at both columns.
- `§21` curly quotes. Upstream marks them "weak alone".
- `§9` stacked hedges. Upstream marks them "weak alone".

`§14` vague association and `§18` "avoiding is/has" (`serves as`,
`stands as`, `boasts`) were already advisory: a technical sentence can
use them accurately. Upstream's `§7`, `§10` and `§11` are not
implemented here and were not added — they would add drift and work
without making the polish better.

**Markdown is protected.** `proseLines` masks fenced blocks, inline
code, link targets, and URLs before any rule runs, so a contraction
inside a code span or a dash inside a URL is never drift. Table rows
are prose and are linted; the sentence-length rule skips them because
a cell's length is a layout fact.

**A heading is a label, not a sentence.** The dash rule and the
semicolon rule both skip heading lines. `## TL;DR` carries the
semicolon of the abbreviation it is ("too long; didn't read"), and
counting it put every review at one drift the loop could never clear:
a heading has to survive the rewrite, so the count never came down
and the loop plateaued with the draft unpolished.

**The polisher's list is the only place it learns what to fix.** A rule
that reports a count and nothing else leaves it guessing, so the
semicolon rule now carries the line it is in, like the dash rule does.
The contraction and marketing-adjective rules carry the token they
matched rather than the line it is in. The semicolon rule reports one
violation for the whole draft: the count covers every line, and the
line it names is the first one. The quoted text is the start of that
line, cut at 80 characters, and the `…` marks it.

The 80% calibration is deliberate. ASD-STE100 says 20 / 25 words and
bans contractions in strict mode. This repo allows a two-word overrun
(22 / 27) — upstream's own 80% column says "a few words over is
fine" — and treats contractions as advisory, because upstream's 80%
column allows them. "May" and "should" stay: they carry real
uncertainty. The vocabulary is not restricted to the STE dictionary.

**`ste-lint-mechanical`** is deterministic — runs
`lib/ste-lint.ts` against the narrator's draft, records the report
on `state.steDriftReport`, and records the hard drift count on
`state.steDriftCount`. The advisory count goes to the run log, not
the threshold. No LLM call. Always runs when a review was produced;
silently no-ops when the drift is already at or below the threshold
(so a clean narrator pass never triggers the polisher).

**`ste-lint-polisher`** drives a dedicated STE polisher agent
(`apps/k8s/base/runner-config/skills/boop/agents/ste-polisher.md`)
in an adaptive loop. The polisher's prompt is narrow by design:
the draft + a surface-scoped violation list + the threshold. It
does not see the walkthrough, findings, or skill context — those
are the narrator's job.

**The polisher returns the surfaces it rewrote, not the review.** It
used to re-emit the whole review on every iteration, even when one
sentence needed fixing: the review was most of what the model wrote,
so most of the output was text nobody asked it to change, and the
cost of a polish scaled with the size of the review instead of with
the size of the fix. The contract now names the surfaces it rewrote
and carries only those:

```
=== REWRITE inline-3 ===
The new text of that inline comment.
=== REWRITE summary ===
## Summary

The new text of the summary.
=== END ===
```

The runner puts them back into the draft it handed over, so a surface
the polisher did not name is untouched by construction: an inline
comment it never saw again cannot be dropped, renumbered, or moved.

**The review's shape is checked mechanically, on every rewrite.** A
polish keeps the review's shape: the same findings (the same IDs in
the summary's table), the same sections, and the same inline comments
on the same paths and lines. A rewrite that changes any of them is a
different review, not a cleaner one, and nothing downstream would
notice — the reconciler that repairs a mismatched findings table runs
in the narrate stage, before the polisher, and the post path has no
table check of its own. So a rewrite that dropped a finding row,
invented an ID, dropped a section, dropped a comment, or moved one is
dropped whole and the prior draft stands.

On the rewrite-block path the same rules guard the surfaces
individually: a block that names a surface the runner does not know,
an empty block, a block whose comment text reads like a summary (a
misnamed rewrite — a wrong comment in a posted review is worse than an
unfixed violation), and a summary block that did not keep the
structure are all refused, and every refusal is logged.

The older full-review shape still parses. A reply with no rewrite
block is read as a review, so a runner that ships before the agent
file does keeps polishing, at the old cost, until the ConfigMap
catches up. The contract lives in two places and they must agree: the
agent file states it to the model and `lib/ste-lint-agent.ts` reads
it.

**The deploy order matters, in one direction.** The new runner reads
both shapes, so it is safe to land before the new agent file. The
reverse is not: an old runner cannot read rewrite blocks, so it reads
every reply as a parse failure, the polish loop stops after two
failed iterations, and the review ships unpolished with two wasted
polisher calls. The ConfigMap syncs with the commit that changes it
and the runner image lands with the digest sync that follows, so the
safe order is image first, agent file second.

The loop's stop conditions:

- Drift count drops to or below `BOOP_STE_MAX_DRIFT` (default 0,
  strict).
- Two consecutive iterations return the same drift count (no
  improvement plateau) — or ONE, when the draft is in the
  small-drift band (≤ 2 violations). The band is read from the
  draft on every iteration, not decided once from the initial
  drift: a loop that starts at 9 violations and reaches 1 is in
  exactly the situation the one-iteration rule was measured on
  (the canon#5 run burned both small-drift iterations on a
  one-violation draft, drift untouched), and continuing there only
  buys timeouts. A later draft can also REGRESS past a best that
  already sits inside the band, which is why the band reads the
  best draft and not the latest one. On 2026-10-21 a local run of
  higharc/product#25586 dropped 9 → 1 on the first iteration, then
  sat at 1 for two more — both of them 60 s polisher timeouts,
  two minutes and 4 MB of stream for zero improvement. A timeout
  produces no draft, so it counts toward the consecutive-failure
  stop but never toward the plateau: that timeline ends at
  iteration 3 by the failure stop, not by the band rule. The band
  rule shortens the loop when the iteration at depth 1 returns a
  real draft — one no-improvement iteration there ends it.
- Two consecutive iterations fail (SDK abort, timeout, parse
  error, a rewrite that changed the review's structure — the
  consecutive-failure stop). One failure still retries, so a single
  transient OpenRouter blip never shortens the loop; two in a row
  means the model is not producing usable output for this run.
- The polisher emits a `# ste-polisher: no improvement available`
  marker (a no-improvement signal the runner detects in the
  response tail).
- The iteration budget is exhausted. The runner keeps the best
  version seen, not the last.

**The budget.** `BOOP_STE_MAX_ITERATIONS` (default 3) is the ceiling
for a draft outside the small-drift band. A draft inside the band
(≤ 2 hard violations) gets ONE attempt, whatever the operator's
budget says: the polisher sees the whole violation list at once and
rewrites every offending span in one pass, so a near-clean draft does
not need a second round. The 2026-09-09 higharc/canon#1 run spent four
polisher calls (one a full 60 s timeout) to end at the drift it
started with. Nothing got more expensive in the trim: a band draft
went from two attempts to one, and a draft above the band from five
to three. The weak-alone family becoming advisory moved most drafts
INTO the band, because the violations that used to push them out of
it no longer count.

**Two decisions guard the rewrite.** Both ship dark, like every
decision in the runner.

- `BOOP_DECISION_STE_POLISH_ACCEPT` — the span check. It runs on
  every iteration and asks one narrow question per rewritten span:
  _does the rewrite keep the claim, the number, the hedge?_ All the
  questions go in ONE request, because the decisions API evaluates
  every question in a request against the same state — one round trip
  and one price for the whole iteration, not one per span. A rejected
  span goes back to the text it had and the rest of the rewrite
  stands, so a rewrite that mangles one inline comment does not cost
  the whole iteration's work. The runner diffs the two drafts itself;
  it does not ask the polisher what it rewrote.
- `BOOP_DECISION_STE_MEANING` — the final whole-draft gate. It runs
  ONCE, after the loop, on the draft the runner is about to ship, and
  asks whether that draft still says what the narrator's draft said.
  That is the accumulated result of every rewrite, which no per-span
  question can see. A drifted answer means the input review ships,
  with its drift reported honestly.

With both switches off the loop makes no decision request at all,
which is how it ran before either existed. The per-attempt cost the
budget gate reserves (`stePolisherAttemptMs`) counts the span check
when it is armed; the final gate's one call is added on top
(`stePolisherFinalGateMs`).

Every stop path returns the best version seen — the input draft
when nothing improved — so a partially polished review ships
rather than the run failing. (The 2026-09-04 review-all batch:
46 aborted polisher calls across 12 runs; before the
consecutive-failure stop, 7 of those runs burned the full budget
for zero improvement.)

Skipped entirely when `BOOP_STE_LINT_ENABLED=0`. The mechanical
stage still runs and emits drift telemetry on the dashboard's
STE polish panel; only the LLM loop is bypassed.

Why split mechanical from polisher: the mechanical pass is the
drift telemetry path the dashboard reads. The polisher is the
rewrite path. Splitting them means an operator can disable the
LLM loop (`BOOP_STE_LINT_ENABLED=0`) and still see drift counts
on the dashboard. It also means resume (QUB-92) can skip the
polisher stage cleanly when a prior pod already passed it.

## Repo learnings (sub-workflow: `learnings` + `reflection`, BOOP-299)

Two stages carry what BoopPr has learned about a repository across
reviews. Both are gated on the `learnings` feature flag; with the
flag off each logs one skip line and the pipeline is byte-identical
to a pre-BOOP-299 run.

The durable state is one markdown document per `(tenant, owner,
repo)`, held in the receiver's `repo_learnings` row. The runner
never parses it for storage purposes — it renders it into prompts
and writes back what a model changed.

**`learnings`** runs after `code-graph` and before `classify`. It
reads the document from `GET /api/runs/{id}/learnings`, **seeds it
to `ctx.learningsFile`**, and renders `ctx.learningsBlock`, which
every expert prompt and the narrator prompt carry.

The seed happens here, before dispatch, and that ordering is
load-bearing. The prompt tells every expert to read ranges out of
this path, so the file has to exist by the time the first expert
calls `read_learnings` — the reflection turn that also writes it
runs last. Seeding only there means an ENOENT on a fresh workspace
and a stale read on a reused one. When the seed fails, the stage
skips the block and the reader together rather than pointing a
model at a file that is not there.

**The body is never inlined.** Only a heading table of contents
with line ranges is:

```
- Build & test (L1-L42)
  - Go receiver (L12-L31)
```

That is the whole point of the design. A block carrying the body
would be multiplied by the dispatch width exactly the way
`tokenadeIndexBlock` is, and the document only ever grows — so the
prompt cost would grow with it. Instead the model gets the TOC plus
the file path and pulls a section out on demand with
`read_learnings`, a range reader pinned to the one seeded file
(`lib/learnings_tools.ts`, registered by `buildAgentTools` only when
`ctx.learningsAvailable` is set). When tools are off the block
degrades to orientation rather than pointing at a tool the model
does not have.

`ctx.learningsAvailable` is the explicit switch, set by the
`learnings` sub-stage in the same breath as a successful seed.
`seedLearningsFile` in `lib/learnings.ts` is the single seed site,
called by both the sub-stage and the reflection turn. It
is deliberately neither `ctx.learningsFile` (populated at boot
whether or not the flag is on) nor `ctx.learningsBlock` (which
would couple tool registration to how the prompt renders, so a
cosmetic change to the block could silently re-scope every
surface).

Availability is a side effect of sub-stage ordering, so it is still
true by the time the `fix` macro stage builds its tools — and the
fixer's prompt carries no learnings block, making a reader there a
tool nothing asked for. Registration is therefore **review-surface
only**, so reordering the sub-workflow cannot silently change who
can read the document.

**`reflection`** is the last sub-stage: one dedicated LLM turn
whose only job is to curate the document in place. It is a separate
turn rather than another lens because the work is different in
kind — the lenses read a diff and report what is wrong with it,
this reads a finished review and writes down what was true of the
repository.

Its tool surface (`lib/learnings_tools.ts`) is exactly two tools, both
taking no path argument and pinned to the seeded file:
`read_learnings` (the same range reader) and `edit_learnings`
(whole-file write). No shell, no git, no repo tools — the same
hazard `lib/retro/run.ts` documents, where handing an agent the
repository's tool set is precisely how you get "please fix the
reviewed repo". The cure is the same: do not construct those tools
anywhere in this path.

The turn is bounded at 6 rounds and 120s, with low reasoning
effort. Curation is prompt discipline rather than code: one fact
per `- ` line, evergreen only (no commit SHAs, branch names,
dates, or line numbers), prune what this run contradicts, dedupe,
no section over ~300 lines so a future run reads it in one range.

Three properties the exit criterion names:

- **A run that changes nothing skips the write.** The runner reads
  the file back off disk and compares the bytes against what it
  seeded. Identical means no POST — which also means the revision
  does not move and the next run's write is not rejected for
  nothing.
- **Content is truncated at a line boundary.** A half-written
  heading would produce a TOC entry pointing at a range the model
  reads as prose, and the next run would inherit the mistake.
- **The body the model wrote is what ships, not the body it
  reported.** `runReflection` re-reads the file rather than
  trusting the model's account of its own edit.

**The write path reports its own outcome.** `postWithRetry` and
`postRepoLearnings` return whether the write landed, and the
reflection stage logs "document written" only when it did — a
failure gets its own error line naming the revision and the byte
count. Without that, a stage that logs success unconditionally
turns every dropped write into a silent no-op. A 413 (over the
receiver's cap) is refused before the request leaves the runner
rather than retried: it is not transient, and the byte cap
(`REPO_LEARNINGS_MAX_BYTES`, mirroring the receiver's 1 MiB) exists
because `LEARNINGS_MAX_LINES` bounds lines, not bytes — a document
of long lines would otherwise be rejected by the receiver while
this side reported success.

An absent body and an empty one are different things. A payload
carrying a revision but no body is a partial response or an error
envelope, and it resolves to "no document" rather than to an empty
document that happens to wear a **valid** revision — that document
would be eligible for a write, and a later prune would legally
overwrite the stored row with content derived from nothing.

**One cap, not two.** The document cap is `LEARNINGS_MAX_LINES`
(2000) and it is the only cap. The reflection turn seeds the whole
stored document, the edit is a whole-file write, and the POST ships
the file back — so a narrower _working_ window would make the
replacement payload silently drop everything past it, losing
accumulated knowledge on any edit. A single `read_learnings` call
is separately capped at 300 lines, which bounds context without
touching what gets stored.

**Concurrency.** Two reviews of the same repo can reach their
reflection turns at once. The write quotes the `revision` the read
was taken at, and the receiver rejects a write derived from a body
that is no longer current with a 409 — the stored document is the
one a sibling run curated from a newer read, so last-write-wins
would be a silent lost update on durable shared state. `POST
/api/runs/{id}/learnings` never retries a 409; retrying would not
help.

Every failure mode here is non-fatal by construction. No dashboard
credentials, a 404 (the repo has no document yet), a 5xx, or a
network error all resolve to "seed an empty document", every
receiver GET goes through one shared bounded client
(`fetchRunJson`), and a failed turn leaves the document exactly as
it was found. A knowledge feature that can fail a review is not a
knowledge feature.

An **empty** body is a legitimate write and is sent: a reflection
turn that prunes every section leaves an empty document, and
dropping that write would leave the stale content in place forever
while every future run keeps paying to render its TOC.

`BOOP_LEARNINGS_FILE` overrides where the document is seeded
(default `/work/.boop/learnings.md`). It is deliberately not under
`repoDir`: the document is a BoopPr artifact, not part of the PR,
and a file inside the clone would show up in the diff and be
reachable by the auto-fixer's commit.

## Wave 4 memory (BOOP-324, BOOP-325, BOOP-326)

Three features carry what earlier reviews learned into later ones.
Each has its own feature flag (`mined_rules`, `relevance_provenance`,
`risk_areas`); with a flag off the stage logs one skip line and the
review text is byte-identical to a run without it.

### Mined rules (`mined-rules` + `mined-rules-miner`, BOOP-324)

Rules extracted from fixes the team accepted. **Approved** rules are
lenses: `mined-rules` reads them from `GET
/api/runs/{id}/mined-rules?approved=true` and renders
`ctx.minedRulesBlock`, which every expert prompt and the narrator
prompt carry.

The receiver answers with a **bare JSON array**, not an object
envelope. The reader checks for that shape explicitly: an envelope
mismatch is invisible — the parse succeeds, the array check fails,
and the feature reads as "no rules" while the receiver holds rows.

`mined-rules-miner` runs at end-of-run. It analyzes the findings
that were **posted** (no `rejected_reason`) and **confirmed** by the
validator, asks the model for candidate rules, and POSTs each one.
A candidate is a candidate: nothing here writes an approved rule,
because approval is a human decision.

The model's answer is parsed defensively
(`parseMinedRuleCandidates`). A candidate with no body would render
as an empty lens in every later review; one with no source PRs has
no provenance; one with a confidence of 7 would sort above every
real rule. All three are dropped rather than stored.

The parser is the ONLY place a candidate's shape is checked. A
second check at the write site would give the same malformed
candidate a second, silent rejection path that looks like a
receiver fault.

Each write reports one of four outcomes, and the stage counts them
as one axis so a reader cannot take one for another:

| outcome                | meaning                                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------------------- |
| `written`              | the receiver accepted the write and the answer carried the new rule's id                                       |
| `written-unidentified` | the receiver accepted the write, but the answer was unreadable — the rule EXISTS and the runner cannot name it |
| `not-attempted`        | no request was sent (no receiver credentials)                                                                  |
| `failed`               | a request was sent and did not land                                                                            |

`written-unidentified` is a success with a missing detail, not a
failure. Counting it as failed would tell the operator a rule was
lost when it was written, and the next run would mine and write
the same rule again.

The miner is fail-open: a failed model call, an unparseable answer,
and a missing model all yield no candidates. A knowledge feature
that can fail a review is not a knowledge feature.

### Relevance provenance (`relevance-provenance` + `record-provenance`, BOOP-325)

What the team decided on a semantically identical finding before.

The **key is semantic**, not the runner's per-run finding id. That
id is positional (`B-1`, `F-1`) and minted fresh each run, so
keying the table on it would let run two overwrite run one's row
whether or not the two findings are related. The key is
`lens | path | normalized title`, hashed (`k3:` prefix) — a finding
that moved down the file still matches the row the team decided on.

`relevance-provenance` runs **before** `meta-review`, because the
validator is the consumer: a finding the team already rejected must
be challenged with that fact in hand, not after the verdict is in.
The stage reads the provenance for each finding and hands the
per-finding map to the validator, which renders it into the
finding's `priorVerdict` field. The wording keeps it context
rather than instruction — the code may have changed since, and the
team may have been wrong.

`record-provenance` runs at end-of-run and writes the verdict back.
The four validator verdicts map to the table's three, and **absent
maps to nothing**:

| validator verdict      | provenance verdict |
| ---------------------- | ------------------ |
| `confirmed`            | `accepted`         |
| `revised`              | `revised`          |
| `rejected`             | `rejected`         |
| `unavailable` / absent | _(not recorded)_   |

A finding the validator never judged carries no verdict at all.
Recording that as `rejected` would put a rejection into the table
that the next review reads as the team's prior verdict.

`finding_facts` is a JSON **object** on the wire (the column is
JSONB), not a JSON-encoded string.

### Risk areas (`risk-areas` + `record-risk-areas`, BOOP-326)

Code locations where bugs were fixed before. `risk-areas` finds the
risk areas whose line range **overlaps** a changed range and renders
`ctx.riskAreasBlock`.

The overlap is on **lines**, not on the path. An area recorded at
lines 10-14 fires for an edit at line 12 and not for an edit at
line 200 of the same file; a path-only comparison fires for both,
which turns the signal into noise on every change to a file that
ever had a bug. The changed ranges come from `git diff
--unified=0` (`changedLineRanges` in `lib/git.ts`, where the git
concerns live). Paths are normalized before comparison, so
`./src/a.ts` and `src/a.ts` are the same path.

With no diff range or no changed ranges the stage shows **nothing**.
It fails closed rather than showing every risk area in every
changed file.

The block is prepended to every expert prompt, so it is capped
(`RISK_AREAS_MAX_BLOCK`). The cap lives in the RENDERER, not at
the call site: a stage that forgot it would otherwise put an
unbounded list in front of every expert, and the list would grow
with the repo's bug history.

`record-risk-areas` runs at end-of-run and records a risk area for
each finding that was posted, confirmed by the validator, and
located. The `bug_kind` comes from the finding's lens, title, and
body, mapped onto the protected-subject vocabulary BOOP-310 uses.

### The counts the logs report

Both end-of-run writers return `{written, skipped, failed}` and the
stage logs those. A count of "findings seen" would read as "records
written" in the job log even when every write failed.

## Status thread (`postStatus`)

The runner creates the status comment on its first `postStatus` call
(the receiver passes `BOOP_STATUS_COMMENT_ID=0`); a resumed run
PATCHes the comment the prior pod created. Before creating, the
runner looks this run's comment up by its stable header (head
short-sha + review label) verified as bot-authored — a body prefix
alone is quoteable by any participant. A lookup that cannot be
completed fails closed (no create; the next `postStatus` retries the
lookup), and the runner adopts the comment it just posted when
GitHub's create response carries no usable id — so a retried call, a
resumed pod whose slot was lost, or an idless create cannot
double-post the header. The body is:

> **Reviewing `a1b2c3d`** (review)
>
> Triggered by @alice
>
> Updates appear here as the run progresses.
>
> ### Progress
>
> - [ ] Prepare the repository — running
> - [ ] Read the diff and context
> - ...

There is no timeline: no timestamps, no per-stage event lines. The
checklist below is the only progress surface, and every writer that
edits the comment body (checklist, hidden state marker, failure
block) serializes through one per-comment write queue
(`lib/github/comment_queue.ts`) so two updates cannot clobber each
other.

### Progress checklist (`updateStatusChecklist`)

The comment carries a task-list section between
`<!-- boop-checklist -->` and `<!-- /boop-checklist -->` markers. The
rows are the pipeline, in stage order:

```markdown
- [x] Prepare the repository — commit a4fafff
- [x] Read the diff and context — reviewing 7 of 11 changed files
- [x] Classify the change — feature (medium confidence)
- [x] Run review lenses — assertion-intent, api-surface
- [x] Check prior findings — none (first review)
- [x] Verify findings — 3 kept, 2 rejected
- [x] Write the review — high confidence
- [x] Post the review summary
- [x] Post inline findings — 2 posted
- [ ] Auto-fix findings — skipped (not enabled)
- [ ] Retire prior review — skipped (first review)
```

State lives in the comment body, not in runner memory: every update
parses the section back out of the current comment, merges the new
row states, and skips the PATCH when nothing changed. A resumed run
therefore picks up the exact checklist state the dead pod left
behind. Transitions are monotonic (`pending → in_progress → done`,
`skipped` terminal) so a late or out-of-order stage completion can
never un-check a row; details (the text after " — ") may be rewritten
as the run learns more.

Rows START when their stage starts (`checklistStartUpdatesForStage`,
fired from the walk's `onStart` hooks — a row shows `running` while
its stage runs, not only after it passed) and complete from the
`onPass` hooks (`checklistUpdatesForStage`) — fire-and-forget,
best-effort (failures are logged, never thrown). Every row maps to a
real stage: a stage that did not run renders as
`~~row~~ — skipped (reason)` rather than pretending a check happened.
The "Post inline findings" row renders from what actually landed
(`postInlineComments`'s posted/skipped/attempted counts), not the
attempted count. The "Run review lenses" row names the lenses that
ran, and appends what did not contribute: `1 failed` for the
experts in `state.failedExperts` (a session that spent before it
failed lands that spend in the cost tables as a failed lens row), and
`<names> returned no findings` for a lens that completed empty —
silence would otherwise read the same as a contribution, and there
is no other surface that says a lens finished and reported nothing.

When the run fails, `postStatus("failed")` sweeps the checklist:
rows still pending or in progress move to
`~~row~~ — skipped (run failed)`, so the comment never shows a
permanently "running" row under the failure block. Rows already done
keep their state and detail. A later failure report REPLACES the
earlier failure block (latest failure wins), and the body is capped
at GitHub's 60 KB comment limit.

## Auto-fix (the `fix` macro stage, BOOP-157→BOOP-161)

Gated on the `auto_fix` feature flag; flag off, the stage logs one
skip line and the pipeline is byte-identical to pre-wave runs. The
stage sits after `inlines` (the review has shipped, so nothing the
fixer does can cost it) and before `cleanup`.

The loop (`lib/autofix.ts`, fail-forward — a throw anywhere is an
errlog plus the best report so far; the run's exit state is never
touched):

1. **Depth-of-one.** The runner reads the head commit's message
   (`git log -1 --format=%B`); when it carries the `Auto-fix: boop`
   trailer the pass skips. A re-review of a fix commit can post
   findings but never commit again; any human push resets the chain.
   A failed probe also skips (fail-safe against a spin).
2. **Selection** (`lib/autofix_select.ts`, BOOP-158): Optional tier
   in; Follow-up and Info never; Blocking left to the agent's
   mechanical gate; the write-side path denylist refuses CI
   workflows, vendored dirs, lockfiles, `.env*`, and secret-shaped
   paths with a rule-naming reason; findings dedupe by (path, line).
   Empty selection → silence (the review already spoke).
3. **Cache prep** (`lib/cache-prep.ts`, BOOP-156): the suite run is
   the first heavy consumer of the toolchain caches.
4. **The loop** — ≤ `BOOP_AUTOFIX_MAX_ITERATIONS` iterations inside
   `BOOP_AUTOFIX_DEADLINE_MS`. Each iteration is one tool-using
   agent call (`agents/auto-fixer.md` as the system prompt, tools:
   `edit_file` + `read_file` + `git_diff` + `run_command` under the
   fixer surface). The runner then performs the authoritative suite
   re-run itself through the same guarded shell
   (`runGuardedShellCommand`) — the agent's own run_command output
   is context, the runner's re-run is the gate. Failures are capped
   (`AUTOFIX_FAILURE_CAP_CHARS`, 8k) and fed back into the next
   call. Green suite → converge.
5. **Bounds** (`enforceDiffBounds`) over `git diff --numstat` —
   over-bounds is a structured violation the fix summary quotes
   verbatim (BOOP-161).

The report lands on `state.autofixReport`:
`{ ran, skipReason?, fixed[], skipped[], iterations, testFailed,
verified, testCommand, bounds, commitSha?, pushed?, headRef?,
skip? }`. `verified` (suite green on the final tree) is the gate
for shipping. Telemetry rides the existing lens POST as
`lens: "autofix"` (tokens, cost, steps) so the dogfood can price
the feature per PR.

### The finding shape (BOOP-320, BOOP-321, BOOP-360)

A finding carries three optional fields, and all land in the same
shape:

```json
{
  "verification": {
    "description": "runs the failing test",
    "interpreter": "sh",
    "status": "confirmed",
    "exitCode": 0,
    "output": "1 test passed"
  },
  "fixInstruction": {
    "summary": "return the error instead of swallowing it",
    "kind": "replace",
    "steps": ["replace the catch with a rethrow"],
    "hints": ["src/util.ts"]
  },
  "kind": "non-issue"
}
```

**The verification receipt (BOOP-320).** The expert may supply a
script that checks its own finding. The runner executes it under the
same guard the `run_command` tool uses — the same denylist, the same
cwd, the same timeout, the same output cap — and records the outcome.
A script is therefore strictly less capable than the tool the model
already holds; the pod's egress remains the outer containment.

The guard reads the script's **body**, not just the command line: the
script is invoked as `sh <file>`, so the line is clean while the body
is not (`assertSafeScript` in `lib/tools.ts`). The interpreter comes
from a closed set — `sh` or `python3` — so the command line is never
model-chosen. A refused script, a timeout, an unknown interpreter, or
a script that exits non-zero all leave the finding `unverified`.

A finding whose verification did not confirm is **not Blocking**: the
severity is capped at Follow-up where the severity is final, so a
validator revision cannot lift it back. A finding with no verification
block was never checked, which is a different fact, and keeps its
severity.

The script never rides on the finding. The receipt is what survives:
what the script checked, whether it passed, and a capped excerpt of
what it printed. The excerpt never reaches a prompt — it lives in
`findings.json`.

**The non-issue kind (BOOP-360, ADR-RETRO-C-04).** An expert may stamp
a finding `kind: "non-issue"` when the thing it verified is that
nothing is wrong — a load run whose output is byte-identical to the
base, a guard that holds. The flag changes the finding's routing, not
its content:

- **The kill filter exempts it from the no-anchor rule only.** Its
  anchor is the file it verifies (`path`), or nothing at all when it
  verifies a whole-run property. The word-count floor still applies.
- **Every defect-claim gate skips it.** The gates that judge whether a
  finding's claim holds — the narrator, the challenge pass, the
  adversary pass, the rule escalator — never see a non-issue: there is
  no claim to judge. A validator that rejects everything it is shown
  and an adversary that drops everything still cannot erase a
  verification receipt.
- **The narrator never sees it.** The summary reconciler numbers table
  rows by position within each severity tier, so a non-issue in the
  narrator's source list would shift its tier's numbering and could
  pin one finding's prose onto another. The narrate stage filters it
  out before building the prompt.
- **It renders under "Non-Issues".** The summary reconciler appends a
  bullet per non-issue — the verified file (when there is one), then
  the verification statement — merging into the narrator's own
  Non-Issues section when it wrote one. It never appears in the
  Findings table and never enters the fold record.
- **The artifact counts it apart.** `findings.json` carries
  non-issues in a `non_issues` array (absent when empty), and
  `kill-filter.json` reports `kept`, `non_issues`, and `rejected`
  separately, so the emitted/kept ratio never absorbs a verified
  non-issue as a kept finding.

**The fix instruction (BOOP-321).** The structured remediation block
is the auto-fixer's task: it reads the summary, the class, the steps
and the hints instead of re-deriving the fix from the finding's
prose. A finding with no instruction falls back to the prose, because
without it the fixer would have nothing to act on. The format is
pinned by `apps/runner/src/lib/autofix.test.ts`.

Both blocks ride behind flags: `verification` for the script, and the
existing `auto_fix` for the instruction, whose only consumer is the
fixer. With a flag off the expert's output spec does not mention the
block and the prompt is byte-identical to a pre-BOOP-320 run.

The runner does not rely on the model keeping to the spec. A block
the run never asked for is not parsed onto the finding, so a model
that volunteers one anyway cannot attach a script to a finding the
run never checked — and a finding whose check was never scheduled is
not demoted for being unverified. The flag is read in one place
(`featureBlocks` in `lib/experts.ts`), and the spec, the parse, and
the execution all follow it.

The fixer's git surface is read-only (BOOP-159): `git status`,
`diff`, `log`, `show`, `rev-parse`, `ls-files`, `blame`, `grep`
pass; every mutating `git <verb>` is refused with
`run_command: git <verb> is not available to the fixer; the runner
performs git writes`. The commit + push happen in the runner,
outside the tool (`lib/autofix_ship.ts`, BOOP-161).

### Shipping the fix (BOOP-161)

The ship step (`lib/autofix_ship.ts`) runs only after the loop
produced a verified, in-bounds tree, and every one of its exits
leaves a clean working tree (`git reset --hard` [+ `HEAD~1` when a
local commit exists] + `git clean -fd`) — on a tenant PVC the tree
survives into the next review's checkout, and a dirty tree turns
the next `git checkout -B boop-review` into a conflict.

- **Commit.** `git add -A` → staged numstat re-checked against the
  bounds → one commit as `BoopPr[bot]
<BoopPr[bot]@users.noreply.github.com>` (via `-c` flags — no
  config written; HOME is read-only anyway). Subject:
  `fix: apply Boop review fixes (O1, O2)`. Body: one line per
  finding. Trailers: `Auto-fix: boop` (BOOP-162's trigger) and
  `Generated with BoopPr` (GitHub's generated-content policy).
- **Push.** `git push origin HEAD:refs/heads/<head-ref>` — the head
  branch resolved once from the PR (`pulls.get`; the clone may be a
  detached checkout). No force, no new branch, ever. The push
  reuses the fetch stage's credential store. A fork PR's head branch
  lives in the fork, so the push would land on the base repository's
  same-named branch instead of the PR's — fork PRs are refused before
  any git write (the per-Job token is repository-scoped to the base
  repository and cannot reach the fork anyway). An unresolvable head
  repository (a deleted source repo — GitHub returns `head.repo:
null`) is refused for the same reason: an unknown push target is
  never assumed to be the base repository.
- **Skip paths — one comment shape, three reasons.** Race (the
  branch moved; `@BoopPr review` restarts), over-bounds (the
  structured cap reason quoted verbatim), permission (push 414 —
  the default behavior until BOOP-163 flips Contents write).
  Header `## Boop skipped the auto-fix`.
- **Zero-diff / unverified: silence.** The agent changed nothing,
  or the suite never went green — no commit, no comment. The review
  already spoke.
- **The fix summary** (`## Boop applied N fixes`, table of
  finding → file:line → what changed) deliberately does not match
  the summary-comment pattern and carries no `boop-head-sha` or
  checkpoint marker — asserted in code — so the auto re-review's
  `PR_PREVIOUS_HEAD_SHA` resolves to the original review's sha and
  its delta is exactly the fix diff. It does carry the run's
  `boop-review-id` marker, so cleanup can spare it on a resumed pod
  (the id lives only in memory otherwise).
- Local-review mode ships nothing (the local CLI is the unmetered
  personal reviewer).

## Review header

`src/review-header.ts` exports `reviewHeader(n)`. Must match
`github.ReviewSummaryHeader(n)` in `apps/receiver/internal/github/client.go`.

```
reviewHeader(1)   === "## Boop review"
reviewHeader(2)   === "## Boop re-review #2"
reviewHeader(10)  === "## Boop re-review #10"
```

`n <= 1` and falsy inputs collapse to the first-review header. Tests on
both sides pin this.

## Local review command

`boop-local review` is the installable local form of `bun run review`. The
Bun build bundles the runner, OpenTUI, and the skill catalog; the
command therefore runs outside the repository without contacting the
receiver or creating tenant history. The source-mode command remains
`bun run review`.

The terminal view consumes the same `postStage` transitions that feed
the admin stage waterfall. It shows the seven macro phases and expands
the active sub-stage under Review. Up/Down selects a phase and Enter
expands its sub-stage tree. The Activity panel reads the live stage
JSONL files and shows model reasoning, tool calls, and messages. A pipe
or a CI job receives one concise line per completed macro phase; the
terminal mode needs a TTY and no `CI` in the environment, `--no-tui`
selects plain output in a terminal, and `--verbose` also keeps the raw
runner JSON logs. The artifact's `run.jsonl` carries the runner's
structured log regardless of terminal mode, capped at 10 MiB
(`RUN_LOG_MAX_BYTES`): a longer run keeps the tail and prepends one
marker line that counts the dropped lines.

The artifact's `telemetry.json` carries `orchestrator`, `perLens`,
`decisions` (the decision-call rows), and `totals`: lenses plus
decisions plus orchestrator. The panel's Usage row and the run index
row show the same sum. `runLog` holds the sum of the `completion`
lines from the local bundle's in-memory run log (which `run.jsonl`
writes untruncated; the `RUN_LOG_MAX_BYTES` cap applies only to
`buildRunLogEnvelope` on the receiver upload path). When `runLog`'s
input or output tokens exceed `totals` (tokens only, not `costUsd`,
to avoid float-sum drift), an `excludes` line says the totals leave
out logged calls that no ledger row carries.

Ctrl+K opens the local command palette; a macOS terminal that delivers
the meta modifier also accepts Cmd+K. It can set
the model or clone mode, show the resolved configuration, or queue a
resume, partial, or full rerun. A
configuration change applies to the queued rerun; changing the model
forces a full rerun so findings from the old model cannot be mixed into
the new review. The completed review remains on screen until the
operator presses Enter or Q.

Local artifacts include `fix-prompt.md`, rendered from the findings ledger.
`boop-local prompt 'owner/repo#N'` renders the latest local artifact
again without contacting GitHub or a model. It includes the reviewed head
SHA, which may no longer be the PR head. `--out <dir>` selects an artifact
directly; `--all` (or `--include all`) includes rejected candidates as context only.
Non-issues are excluded. Existing artifacts can also be used.

Running a review still requires `gh`, `git`, and `OPENROUTER_API_KEY`.
`boop-local doctor` checks those prerequisites plus the embedded skill
catalog and OpenTUI's native renderer. `boop-local self-check` is the
build/CI subset and needs neither GitHub authentication nor a model
key. The full-screen view has its own smoke test (`make tui-smoke`, or
`bun run smoke:tui`): the Node suite cannot load OpenTUI's native
renderer, so CI runs the smoke to prove the view still composes.

### Two local reviews of one repository at once

Two `boop-local review` runs of the same repository can overlap. Each
review gets its own working tree, and the shared object store is
mutated under a lock: a file beside the store, held only for the
store-mutating git steps (`ensureSharedRepo`, `fetchSha`, `fetchRef`,
`bindRef`, `deepenSha`, `addWorktree`, `pruneWorktree`).

The lock is a FILE because two runs are two processes: the in-process
keyed lock cannot see the other one. It has to be there at all,
because the store's fetch writes the store's config file - every
`--filter=blob:none` fetch records a promisor remote there - and two
concurrent fetches into one store collide on it. The loser fails with
`could not lock config file config`; on this checkout, 12 of 12
concurrent fetch pairs lost one fetch before the lock existed.

The review itself runs outside the lock, so the two reviews overlap
rather than queue. The lock is taken over when its holder died - a
review killed mid-fetch leaves it behind - and it is released when the
work ends, including when the work throws.

Two reviews of the SAME pull request at the same head share one
working tree and one artifact directory. That is the resume
convention, not a race: the local paths key on the head SHA, so a
re-run lands where the previous run did.

## Tests

```
cd apps/runner
make typecheck                         # tsc --noEmit + the local-CLI and scripts gates
make build                             # tsc (writes dist/index.js)
make test                              # node --test --experimental-strip-types (all tests)
make tui-smoke                         # OpenTUI view smoke (Bun only)
```

`make typecheck` runs three gates. The first is `tsc --noEmit` over
`tsconfig.json`, which covers `src/`. The second,
`bun scripts/typecheck-local-cli.ts`, type-checks `scripts/review.ts`
and `src/local-cli/` against `tsconfig.local-cli.json`, because the
main project excludes `scripts/`. The third,
`bun scripts/typecheck-scripts.ts`, type-checks every non-test script
in `scripts/` against `tsconfig.scripts.json` (#1309). Seven scripts
still carry type errors that predate the gate; they are named, each
with a reason, in `KNOWN_DEBT` in that file. A diagnostic in any other
script fails the gate. Fix a script, then delete its entry.

`package.json`'s `test` script runs the whole suite:
`src/*.test.ts`, `src/lib/*.test.ts`, `src/lib/**/*.test.ts`,
`src/local-cli/*.test.ts`, and
`scripts/*.test.ts`. Every test uses `node:test`; `make test` runs
under Node 26, the production runtime. Bun remains the
install/typecheck/build tool.
See [QUB-10](https://linear.app/qubit-quilt/issue/QUB-10/convert-runner-to-using-bun)
for the Bun rationale.

Tests are granular — 202 `*.test.ts` files (176 under `src/`, 26 under
`scripts/`). One sibling test per module is the pattern for most
modules under `src/lib/`; `prompt_parts.ts` and `slots.ts` now
carry dedicated siblings too (#1121). Beyond the
long-standing `config` / `log` /
`security` / `git` / `tokenade_index` / `ste-lint*` / `index` suites, the
notable ones:

- `openrouter/` (`openrouter.test.ts` plus per-module tests) —
  `callOpenRouter` (fake `callModel`; success / 4xx / abort / retry
  window / fallback + provider routing / stream-sink drain),
  `parseReviewOutput` (the three matchers + hallucination gate),
  `buildBoopPrompt` variants, `runNarrator` (agent branch,
  partial-failure synthesis), token estimates.
- `github/` (`github.test.ts`) — `makeOctokit`,
  `postStatus`, `postReview` (markers, badge, inline-only
  placement check), `postInlineComments` (dedup + partial
  failures), `cleanupPriorReview`, `renderInitialStatusBody`.
- `workflow-review-executor.test.ts` — the macro + sub-stage
  executor: gates and bounded retry.
- `workflow-end-depth.test.ts` — resume/abort semantics and the
  retrigger cascade.
- `workflow-review-checklist.test.ts` — checklist transitions.
- `streams.test.ts` — BOOP-65 sinks (JSONL, summary digest cap,
  meta.json).
- `artifacts.test.ts` — BOOP-19 presign → PUT → index, circuit
  breaker.
- `checklist.test.ts`, `kill_filter.test.ts`,
  `rule_escalate.test.ts`, `summary_reconcile.test.ts` — the
  mechanical gates + summary reconciliation.
- `chunking.test.ts`, `chunk_merge.test.ts` — BOOP-300's pure chunk
  planner and conservative merge reducer; `workflow-end-chunking.test.ts`
  carries the wiring (the split, the per-chunk scope, the failed chunk, the
  coverage block).
- `model_routing.test.ts` — BOOP-309's pure router: the band order,
  the ceiling, the table parser, and the routing lens row.
- `prior_findings.test.ts`, `pr_narrative.test.ts`,
  `walkthrough.test.ts`, `classify.test.ts` — the pre-dispatch
  - pre-narrate stages.
- `setup.test.ts`, `agents_config.test.ts`, `validate.test.ts`,
  `experts.test.ts`, `lfs.test.ts`, `tools.test.ts` — setup
  manifests, per-stage models, validator verdicts, the bounded
  dispatch pool + snapshots, LFS path scoping, tool guards.
- `scripts/*.test.ts` — artifact writer, resume, gc, paths,
  review-all/status helpers.

`src/index.test.ts` is the integration test: it drives `run(env, overrides)` end-to-end with every side effect stubbed — fetch returns canned responses, Octokit is a recording fake, `spawn` and `execFile` are stubs, `runNarrator` returns a canned review — and asserts the orchestration order (auth → review → done), failure paths, re-review cleanup gating, and defense-in-depth gates.

The `review-header.test.ts` mirrors
`apps/receiver/internal/github/review_header_test.go` — change one, change both.

## Structural index (Tokenade)

The structural index is Tokenade's `index`, `query` and `impact` over the
PR's checkout. It replaces the CodeGraph index. It is built once per run,
in the fetch stage, right after the clone and before the setup manifest
runs, so setup output cannot land in the index. It is gated by the
`code_graph` feature flag. A flag-off run starts no subprocess.

- **Build.** `tokenade index --json` runs with the checkout as its working
  directory. The build counts only when the output reports `stored: true`:
  that is the store `query` and `impact` read. A failed build is logged,
  recorded as `codegraph_error` on the run stats, and the review continues
  without structural context.
- **Briefing.** For the basename of each changed file (up to 12 symbols),
  `query <symbol> --json` gives the definitions and up to five callers by
  name, with the caller total. A definition is kept only when it lives in the
  changed file that supplied the basename, so an unrelated same-named symbol
  elsewhere is not presented as context. Callers are name-keyed by the CLI and
  `--file` does not narrow them, so when several definitions share the name no
  caller paths are shown at all: the line says the callers are not
  attributable. When the CLI reports no caller data, the line says so instead
  of "no callers found". The block renders counts and paths, never source, and
  is capped at 4 KB in bytes. A lookup that fails is counted separately from a
  symbol the index does not know, and an all-failed run renders a short
  "structural context is unavailable" block instead of silence. The
  `<code-graph>` tag name is historical.
- **Affected tests.** `impact <file>... --json` gives each changed file's
  dependents. Dependents whose paths look like tests are the affected tests:
  `*.test.*`, `*.spec.*`, `*_test.go|py|rb`, `test_*.py`, `*_spec.rb`, and
  anything under `test/`, `tests/` or `__tests__/`. Changed test files are
  included, including ones past the 500-file query cap. A capped run carries
  the same "not analyzed past the cap" caveat into the narrator's
  `<affected-tests>` block, not just the run log. A failed `impact` call, a
  malformed answer, or a stat error on a changed file reports no affected tests
  and renders a failure notice in that block, never a partial list. A deleted
  source file is skipped (only `ENOENT` counts as deleted) because `impact`
  rejects a missing path, and the deletion is carried into the
  `<affected-tests>` block as a caveat so tests that depended on it are not
  silently absent. A path the CLI would read as a flag is prefixed with `./`
  rather than dropped.
- **`code_search` tool.** Registered only when the index was built for this
  run. It returns the definitions and callers of one symbol, with the caller
  total, and one `status` for the outcome (`ok`, `not-found`, `invalid`,
  `failed`). It does not report callees: the index has no callee answer, so
  the field is absent rather than an empty list that would read as "calls
  nothing". When the name has several definitions, or the CLI reports no
  caller data, the caller list is empty, `callersTotal` is null, and
  `callersStatus` says `ambiguous`, `not-reported`, or `no-lookup` when the
  symbol lookup itself did not answer. One definition's callers are never
  presented as another's. The tool caps its result at 30 KB; callers are
  dropped before definitions and `outputTruncated` says the answer was cut.
- **Reads are not compressed.** File reads, including the skill and persona
  files, are plain `fs.readFile`. The RTK read adapter is gone. A compressed
  read changes the text the reviewer is told: Tokenade's `read` was checked
  against the skill file and dropped its frontmatter, removed blank lines,
  rewrote table separators, and redacted a plain word in one sentence. None
  of that may reach a prompt.
- **Environment.** The child environment is an allowlist: `PATH`, `HOME`,
  `NODE_ENV`, the `TOKENADE_*` store paths the image sets, and
  `TOKENADE_NO_AUTO_UPDATE=1`. Model and GitHub credentials are never passed.
  The image pins the binary by sha256 and sets the store paths under
  `/work/.tokenade`.
- **Run stats.** `codegraph_initialized` means the index was built for the
  run. `codegraph_files` and `codegraph_nodes` (symbols) come from the build,
  `codegraph_index_ms` from the build's timing, and `codegraph_db_bytes` from a
  stat of `TOKENADE_INDEX_DB`. The index reports no edge count, so
  `codegraph_edges` is never sent. The `codegraph_*` wire names stay until a
  receiver migration renames them.
- **Limits.**
  - The index is built from the PR head checkout, not the base ref. CodeGraph
    indexed the base; a depth-limited clone cannot reliably reproduce that.
    The index honours `.gitignore`, so a PR that edits its own `.gitignore`
    can hide a file, and any caller in it, from the structural context. The
    structural context is labelled as untrusted data, but this gap is open.
  - The CLI creates an empty `.tokenade/` in the checkout root on every
    command. With 2.0.9 it wrote no files there. `autofix` stages with
    `git add -A`, so a future version that wrote files there would commit
    them to the PR branch. Reads of `.tokenade/` are denied to the model. The
    open mitigation is to exclude `.tokenade/` in the clone's
    `.git/info/exclude`.
  - Symbols match by basename and by name. Recall differs from CodeGraph's.
  - The flag key stays `code_graph`: tenant overrides are stored under it.

## Artifacts (BOOP-19)

The runner captures prompt + response + token usage of every LLM
call, the diff text, and tool-invocation events
(`lib/artifacts.ts`). Each artifact lands in RustFS through the
BOOP-18 receiver endpoints; the flow per artifact is:

1. `POST /api/runs/<jobName>/artifacts/presign` → URL, key,
   retention
2. `PUT` bytes to the presigned URL
3. `POST /api/runs/<jobName>/artifacts/index` → metadata (kind,
   key, size, sha256)

The `prompt` JSON carries the prompt and, when supplied, the system
prompt. The `response` JSON carries the completion, not the prompt.
Both carry the stage, token usage, timestamp, and any model and
numeric temperature supplied by the caller. A response object can be
read without its prompt object. The `diff` JSON carries the captured
diff and truncation flag. `tool_invocation` carries the tool inputs,
output, exit code, and truncation flags. `summary` carries the structured
review summary; `expert_failure` carries serialized expert errors;
`logs` carries the run log. `telemetry` carries the artifact ledger.

At flush, the runner first waits for pending uploads. Failed uploads
are removed from the ledger. It then attempts to upload
`telemetry/artifact-index.json`, even when the ledger is empty. The
ledger lists each captured entry's kind, filename, byte count, digest,
and timestamp. Its own index POST carries `index_entry_count`, including
zero. The ledger does not include itself or the later run log.

Auth is the per-Job HMAC token (`BOOP_DASHBOARD_TOKEN`, BOOP-13)
on the `X-BOOP-Runner-Token` header. Uploads are best-effort: failure
never fails the review, and a failed upload does not enter the ledger.
A per-run circuit breaker opens after three consecutive upload-chain
failures and skips later attempts, including the ledger.

## ReviewBench bench mode (BOOP-384)

The ReviewBench agent contract
(review-bench/ReviewBench `AGENT_CONTRACT.md`) runs a reviewer
container once per pull request on `linux/amd64` and reads a single
findings file. The findings shape it wants — a file, a line range, a
message — is what the narrator already produces, so bench mode
changes no pipeline behavior: `src/bench-adapter.ts` is a sink that
runs the same review and serializes the narrator's inline comments
into the findings file instead of posting them to GitHub. The
runbook is [benchmark/README.md](../benchmark/README.md).

**Inputs.** The contract's env maps onto the runner's own, the same
mapping the local review uses: `RB_NWO`/`RB_PR_NUMBER`/`RB_BASE`/
`RB_HEAD` become the `PR_*` coordinates (the base arrives as a
40-char SHA, which `reviewRange` accepts), `RB_PR_JSON` supplies
`PR_TITLE`/`PR_BODY` and the `pr` block's repo URL, `RB_REPO` (default
`/work/repo`) is the checkout, and `RB_CONFIG_MODEL` picks the model.
`GITHUB_APP_*` are stripped so the handshake's local-mode branch
fires; the OpenRouter key goes through the usual file path
(`BOOP_OPENROUTER_API_KEY_PATH`), staged 0400 by the adapter from
`RB_CONFIG_OPENROUTER_API_KEY` or `OPENROUTER_API_KEY` — never
logged (a custom path: `BOOP_BENCH_KEY_PATH`) — and both source
variables are then deleted from the pipeline's environment, so the
pipeline sees the key only through the file, the rule every
production run runs under.

**GitHub is absent in the container.** The adapter injects a no-op
Octokit whose `pulls.get` and `pulls.listFiles` throw: those two
consumers treat a throw as "the check is skipped, never failed"
(the scope cross-check in `lib/diff_scope.ts` and
`fetchCurrentPRHead`), which is the truthful answer for a container
with no GitHub API. An empty-list answer from `listFiles` would
instead read as a trusted list and refuse the run at the scope gate.
Every post lands nowhere.

**Wall-clock bound.** The contract allows 30 minutes per pull
request by default. The adapter bounds the run two ways: a soft
bound sets the runner's per-call timeout knobs
(`BOOP_RUNNER_CALL_TIMEOUT_MS`, `BOOP_EXPERT_TIMEOUT_MS`,
`BOOP_WALKTHROUGH_TIMEOUT_MS`) to a quarter of the budget when the
caller did not set them, so one hung model call cannot eat the
container's budget while the pipeline's fail-forward paths keep
findings from the calls that finished; and a hard timer exits
non-zero just before the budget ends — the contract reads that as a
failed pull request, the same outcome the harness's own kill would
produce, but with the bound named in the log. The budget is
`BOOP_BENCH_WALL_CLOCK_MS`, default 25 minutes (the margin under the
contract's 30 for checkout, clone setup and the findings write).

**Output.** `src/bench-findings.ts` serializes the narrator's inline
comments: `path` → `file` (repository-relative, forward slashes, no
leading `./`), `line` → `start_line`, the snippet window's `endLine`
→ `end_line` (same value when it is not wider), `body` → `message`,
and `RB_AGENT` → `agent` and every row's `producer`. The `pr` block
is `pr.json`'s, cross-checked against `RB_HEAD`/`RB_PR_NUMBER`/
`RB_BASE` and — because the file names the repository the findings
were produced against — its `repo` URL and `nwo` must name the same
owner/repository as `RB_NWO`: any disagreement fails the pull
request rather than attributing findings to the wrong repository.
The URL enters identity in its canonical
`https://github.com/<owner>/<repo>` shape, so an intake-tolerated
form (`.git`, a trailing slash) cannot fail the findings validator's
`pr.repo` rule only after the whole review has run.
Inlines the anchor resolver folded to the line-0 sentinel
(BOOP-438) are not serialized — the contract needs a line at
`pr.head` and the runner never guesses one; the run log counts them.
The adapter validates its own output against
`docs/JUDGING_INPUT.md`'s rules (a superset of the container path's
`try-agent.sh` check, which never inspects `pr.repo` or `pr.base`)
and refuses to write a file that breaks them. Files are named the
way the benchmark names them: `<nwo>_<pr>-<head8>.json`.

**Emission profile (BOOP-465).** `BOOP_BENCH_EMISSION` selects what a
bench run emits. `full` — the default, because the adapter's only
callers are bench runs — adds two things to the run above: the
narrator prompt carries one bench-only instruction (emit every
actionable finding in the table as an inline comment, including low
severity; no 3-8 cap — the reader is the scoring harness, not a
GitHub PR), and the findings file gains the post-kill-filter kept
pool merged with the inlines, deduped on (normalized path, start
line) and on the finding's narrator tag (the reconciler's
severity-relative position, corroborated by the inline anchoring in
the finding's file — a finding's own `id` is internal and never
joins) with the inline's message winning where both exist. A kept
finding with no resolvable anchor or a verified non-issue is counted
and never serialized — no guessed lines, unchanged rule. A merged
pool row anchors where the expert put it: the expert's own post-diff
`path:line` (the expert reviewed the checkout at `pr.head`, the same
anchor the durable-review failure path posts under); it is never
re-resolved, but the adapter verifies it against that checkout — the
path must exist and the line must fall inside the file — and a row
whose anchor fails the probe is counted, never serialized. `github`
(or any other value) reproduces the pre-BOOP-465 shape: the capped
prompt and the inline-only file. Product review Jobs never carry the
variable, so the product path is unchanged. The adapter logs one
funnel line per pull request — raw → kept → anchored → inlined →
serialized — with the pool-side counts measured under every profile;
`BenchAdapterResult` carries the same four counts for the BOOP-403
run envelope to lift.

**Exit status and output atomicity.** The wall-clock bound covers
the whole run — the pipeline, the pool-anchor verification against
the checkout, and the findings write — and the timer is cleared only
after the write completes. The write itself is atomic: the bytes go
to a sibling `.tmp` path and a rename puts them at `RB_OUT`, so a
mid-write kill leaves no truncated findings file for a harness that
reads the directory without checking the exit code. **Exit codes**
follow the contract: exit 0 with a valid file,
`"findings": []` accepted, non-zero exit or a missing/malformed file
or a wrong head/PR number fails the pull request.

**The bench image** is the Dockerfile's `bench` target: the
production runtime stage plus the skill catalog baked in (the
container has no ConfigMap mount, so `scripts/build-bench-image.sh`
stages the catalog into the build context) and
`node dist/bench-adapter.js` as the entry point. Its platform is
`linux/amd64`; the four amd64 toolchain pins are ARG defaults in the
Dockerfile. The production image stays arm64-only, and the amd64
image itself is not buildable yet — no build host (BOOP-410).
`scripts/bench-local.ts` (`bun run bench`) runs the adapter as one
subprocess per pull request — the container path's
one-container-per-PR model — against locally cached clones of the
corpus, so both paths write findings a single judge reads.
`--concurrency <n>` runs up to `n` pull requests at once (default 1):
the subprocess boundary is what makes that safe — a pull request that
trips the hard wall-clock bound exits alone, never its in-flight
siblings, and each pull request stages its OpenRouter key to its own
file (`BOOP_BENCH_KEY_PATH`, beside its `pr.json`) instead of the
adapter's default fixed temp path. The git phase against a
repository's shared clone — fetch and worktree add, which lock the
store — is serialized behind a per-repo keyed lock
(`scripts/concurrency.ts`); the reviews themselves run fully
parallel.

## Build

```
make docker-build IMAGE=ghcr.io/qubitquilt/boop-runner:dev
make docker-push
```

The build is effectively arm64-only. The tokenade and node
stages carry per-arch pins, and since BOOP-384 the toolchains stage
does too — but the workflow still pins `platforms: linux/arm64`
(the cluster is arm64), so the arm64 image is the one that ships.
The `bench` target (above) is the one amd64 consumer; building it is
`scripts/build-bench-image.sh`, and the build host it waits for is
BOOP-410. To publish an amd64 production image, set
`platforms: linux/amd64,linux/arm64` — the pins are already in
place.

The build stage runs `bun install --frozen-lockfile` (the
`bun.lock` file is the pin contract), then
`bun x tsc`, then `npm prune --production --ignore-scripts` — the
prune strips devDeps and skips the `@openrouter/sdk` postinstall
(a non-blocking type-staleness check), so the runtime image never
fires it.

The image is run as the `ubuntu` user (uid 1000) so `/work` and the
home directory are writable for the runner. The ConfigMap mount
target (`/home/runner/.config/runner`) is created at build time
so the kubelet can mount there; the chown step intentionally
excludes that path because the kubelet overlays it at runtime.

## Failure modes

- **Env var missing.** Throws at startup, Job exits 1. The error is
  logged JSON; the status comment may not exist yet (the runner
  creates it on its first `postStatus` call). To recover, re-trigger
  the webhook (push a commit) so the receiver submits a fresh Job.
- **Clone fails.** `cloneRepo` throws; `main` catches, `postStatus("failed")`,
  rethrows, Job exits 1.
- **The diff cannot be scoped.** The `scope` sub-stage throws a
  non-retryable `ScopeError` ("cannot scope diff"): the base could not
  be established, or the clone's file list disagrees with the PR's.
  The run stops at the first attempt and posts the failed status. There
  is no degraded mode — a review over a widened file set is worse than
  no review (BOOP-358, ADR-RETRO-C-01).
- **OpenRouter call times out / aborts.** `AbortSignal.timeout`
  fires, the abort-class error surfaces, `postStatus("failed", …
exceeded X-min timeout")`, Job exits 1 (when the timeout hits a
  non-narrate call the stage retry machinery sees the same shape).
- **Narrator SDK throws (4xx / 5xx, HTTP402 budget — transient or
  permanent/`openrouter_credits` — network).**
  `narrateSubStage` catches and synthesizes a partial-failure
  review from the experts' findings (`buildNarratorFailureReview`):
  the findings ship as inlines + summary rows, the summary names
  the failure mode (including the credit-exhaustion body on a
  permanent 402) and says it is not an approval, confidence is
  `low`, and `narrateFailed` keeps the merge signal off the
  synthesized review. A permanent 402 fails the narrator call on
  its first attempt only; the synthesis is local and makes no
  further model call. The pre-fix behaviour (empty review →
  summary gate rejects → nothing posted) is gone.
- **Narrator returns no usable text.** `strictFinalResponse: true`
  makes the SDK throw on empty output, and a clean return that
  `parseReviewOutput` cannot extract a block from is rethrown as a
  `NarratorParseError` — both route into the same partial-failure
  synthesis above.
- **One expert fails mid-dispatch.** `runExperts` is
  partial-failure-tolerant: failed experts land in
  `state.failedExperts`, successful findings continue, and the
  narrator renders the gaps as coverage caveats (QUB-1 confidence
  contract). A reviewer-level 413 cascade is also survivable via
  the dispatch snapshot (`expert-progress.json`). The failed
  attempt's spend is not lost either: when `callAgent` throws after
  the session's messages are read — a provider error, or a run that
  ended without an answer — it stamps what the session spent on the
  error, and the dispatch records a lens telemetry row marked
  `failed` from it, so the per-lens cost tables include an expert
  that died mid-reconnaissance. A timeout fires before those
  messages are read, so a timed-out expert carries no stamp and no
  cost row: reading the messages after the interrupt would add a
  second timeout window to every timeout. The fold keeps one
  row per lens (a retried expert's failed and successful rows sum),
  which is what the receiver's `UNIQUE(run_id, lens, stage)`
  constraint requires; consumers that mean "this lens contributed"
  (the summary artifact's `run` list, the checklist's lens list, the
  degraded coverage gap and the summary's tier-default footer)
  exclude failed rows. The rule has one name — `lensContributed` in
  `apps/runner/src/lib/lens_telemetry.ts` — and every such site
  reads it, so a new site cannot forget it.
- **The run's wall-clock budget runs out mid-dispatch.** The pool
  caps every expert call at the time the Job has left, and an
  expert that cannot be started inside the budget is recorded as
  not dispatched — the coverage gap names it, and the resume
  tooling can re-run it. The review still posts: the reserve
  covers narrate and the summary POST.
- **Validator fails.** Fail-forward: every finding is confirmed
  with reason "validator unavailable"; the review still posts.
- **Polisher repeatedly fails.** Two consecutive failed
  iterations stop the loop and ship the best draft seen
  (`POLISHER_MAX_CONSECUTIVE_FAILURES`); one transient failure
  still retries.
- **Summary PATCH fails.** Non-fatal; logged, the next stage PATCH
  continues. The status thread may have a gap.
- **Inline comment post fails.** Non-fatal; each one is independent and
  the rest still post. Logged per failure.

## Debugging a stuck run

```
kubectl get jobs -n dev-tools -l app=boop,pr-number=<N>
kubectl logs -n dev-tools -l app=boop,pr-number=<N> --tail=200
kubectl describe job -n dev-tools boop-<owner>-<repo>-<N>-<sha7>
```

The runner logs JSON to stdout with a `stage` field per line. Each
line is written synchronously to fd 1 (`lib/log.ts`), not queued on the
async `process.stdout` pipe. The writer makes stdout non-blocking so a
full pipe reports EAGAIN instead of blocking inside the write. If the
container's log reader stalls, the writer waits at most one second for
the line, then drops it. A partial record is terminated with a newline
that follows the same budget rule as the line (a full budget normally,
one attempt inside the suppression window), so a partial record can
spend two budgets before it is abandoned. The suppression window is
armed after the terminator, gives lines written during the next second a
single attempt, and expires on its own clock rather than on the first
successful write, so a slowly draining reader cannot alternate between a
full wait and a free line. Once the window has passed a line gets a
fresh budget again. The writer reports the first drop and, when the
reader recovers, the number of lines lost and how many records were left
unterminated. The stderr notes are asynchronous and best effort, so a
stalled stderr cannot block the run. The first line of every review Job
is `{"stage":"start","msg":"boop runner starting",…}`; if it is
missing, the image is not the fixed build. The line also carries the build
stamp as `version` / `commit` (the image-baked `BOOP_VERSION` /
`BOOP_COMMIT`; `dev` / `unknown` when unstamped).
Common stages: `start`, `auth`, `clone`, `lfs`, `setup`,
`runner-budget`, `agents_config`, `skills`, `state`, `resume`,
`abort`, `retry`, `gate`, `walkthrough`, `pr-narrative`,
`classify`, `dispatch`, `expert`, `gather`, `kill-filter`,
`prior-findings`, `meta-review`, `narrate`, `narrator` (the SDK
call), `ste-lint-mechanical`, `static-analysis`, `ste-lint-polisher`, `ste-polisher`,
`learnings`, `reflection`,
`mined-rules`, `mined-rules-miner`, `risk-areas`,
`record-provenance`, `record-risk-areas`, `relevance-provenance`,
`openrouter`, `validate`, `status`, `review`, `inline`, `cleanup`,
`dashboard`, `done`, `fatal` (plus `init` on the BOOP-14
onboarding path and `artifacts` when artifact uploads run).

## See also

- [skills.md](./skills.md) — the boop skill and its 30-skill review catalog.
- [webhook-contract.md](./webhook-contract.md#output-format) — the
  `=== SUMMARY ===` / `=== INLINE COMMENTS ===` / `=== END ===` block
  the runner parses.
- [architecture.md](./architecture.md) — system-level flow.
- [../benchmark/README.md](../benchmark/README.md) — the ReviewBench
  runbook: the local bench loop, the bench image, and judging.
