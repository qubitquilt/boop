import {
  appendAdjacentObservations,
  appendAlsoFlaggedSection,
  dropFindingsRows,
  extractSummaryRows,
  inlineRenderedCanonicalIds,
  narratorTagToCanonicalId,
  OVERFLOW_MAX_ROWS,
  parseNarratorTag,
  reconcileSummary,
} from "./summary_reconcile.ts";
import { unanchoredBullet } from "./summary_format.ts";
import { inlineLocationKey } from "./github/markers.ts";
import { detectSandboxRuntime, sandboxTestPathWarning } from "./sandbox.ts";
import {
  fetchDiffForAnchoring,
  readRepoFileText,
  resolveReviewAnchors,
} from "./line_anchor.ts";
import { ancestorAttributedIds } from "./stack_ownership.ts";
import { scopeDepsFrom, scopeForRun, scopeRange } from "./diff_scope.ts";
import {
  runNarrator as defaultRunNarrator,
  isPermanent402,
} from "./openrouter.ts";
import {
  buildNarratorFailureReview,
  placeholderNarrate,
} from "./experts.ts";
import { startsWithPlaceholderSentinel, walkthroughCoverageGaps } from "./walkthrough.ts";
import {
  buildCoverageReport,
  coverageGapLine,
  renderReadingCoverageNudge,
  unreadReviewedPaths,
} from "./reading_coverage.ts";
import { withStreamSink } from "./streams.ts";
import { lensContributed } from "./lens_telemetry.ts";
import { recordEmptyPanel } from "./workflow_dispatch_stages.ts";
import { affectedTestsMessage, availableTestsMessage } from "./setup.ts";
import { applyIgnoredSignal } from "./prior_findings.ts";
import { checkAttribution } from "./decisions/new.ts";
import type {
  Ctx,
  DedupeRecordEntry,
  Deps,
  Finding,
  InlineComment,
  OverflowRow,
  Overrides,
  Review,
  State,
} from "../types.ts";
import { writeNarrateMergeSignal } from "./summary_format.ts";

// reapplyAddressedSignal is the narrate-stage half of BOOP-318:
// meta-review and the adversary pass run after the prior-findings
// stage and can merge or re-raise a finding, so the cap is applied
// again at the last point before the findings are fixed. Exported for
// its own test; idempotent because a capped finding is already
// `optional`.
export function reapplyAddressedSignal(state: Pick<State, "findings" | "addressedSignal">): number {
  if (!state.addressedSignal || state.addressedSignal.length === 0) return 0;
  return applyIgnoredSignal(state.findings ?? [], state.addressedSignal);
}

type NarrateReviewPlan = {
  findings: Finding[];
  walkthrough: string;
  walkthroughIsPlaceholder: boolean;
  narrateCtx: Ctx;
  narrateDeps: Deps;
};

function narratorFindings(state: State): Finding[] {
  // BOOP-360 (ADR-RETRO-C-04): verified non-issues never enter the
  // narrator's source list. The reconciler numbers table rows by
  // position within each severity tier, so the narrator's view and the
  // reconciler's index must hold the same findings in the same order —
  // a non-issue in the list would shift every later row in its tier
  // and can pin one finding's prose onto another (the boop-210
  // misattribution class). A non-issue is not source material to flag
  // anyway; it renders under "Non-Issues" from state.findings, which
  // the reconciler reads after the narrator has run.
  return (state.findings || []).filter((f) => f?.kind !== "non-issue");
}

function addReadingCoverageGap(
  deps: Deps,
  state: State,
  coverageGaps: string[],
): void {
  // BOOP-308: the one-time reading-coverage pre-flight. Computed once
  // here, at the first (and only) post, from the paths the read tools
  // touched during the run. Generated files are exempt inside the
  // helper. A selection-less run has no scope to measure, so it is
  // never nudged. This adds a coverage gap, never a blocking gate.
  if (!state.selection || !state.readCoverage) return;
  const unread = unreadReviewedPaths(state.readCoverage, state.selection.reviewedPaths);
  const nudge = renderReadingCoverageNudge(unread);
  if (!nudge) return;
  coverageGaps.push(nudge);
  deps.log("narrate", "reading-coverage nudge fired", {
    unread: unread.length,
    selected: state.selection.reviewedPaths.length,
  });
}

/**
 * addCoverageReportGap computes the run's coverage report and rides it
 * on the narrate prompt (BOOP-1379).
 *
 * The report is computed once per run, here, at the first (and only)
 * post. It rides the prompt as a coverage gap so the narrator leads
 * the TL;DR with what the review could not cover, and the summary stage
 * publishes the report itself as the runner-owned "Review coverage"
 * section.
 *
 * The report does not block a post, but it is not inert: its
 * unanswered units and unread ranges cap confidence and verdict
 * through `deriveReviewCoverage` (summary_format.ts), which both
 * the narrate-side write and the summary-stage derivation read.
 * It cannot fire twice: the report is computed once and kept on
 * the state, and a retried narrate stage reuses it instead of
 * computing a second one.
 */
function addCoverageReportGap(
  deps: Deps,
  state: State,
  coverageGaps: string[],
): void {
  if (!state.coverageReport) {
    state.coverageReport = buildCoverageReport(state.readCoverage, state.planFallback);
  }
  const report = state.coverageReport;
  const gap = coverageGapLine(report);
  if (!gap) return;
  coverageGaps.push(gap);
  deps.log("narrate", "the coverage report rides the prompt", {
    units: report.units.length,
    unanswered: report.units.filter((unit) => !unit.answered).length,
    unread_ranges: report.unreadRanges.length,
    unverified: report.unverified.length,
    fell_back: report.fallback !== null,
  });
}

function availableTestsBlock(deps: Deps, state: State): string {
  // BOOP-8: also inject the pre-rendered <available-tests>
  // block from the setup manifest. Empty string when the
  // manifest declares no tests; non-empty -> the prompt builder
  // inlines the block so the model knows which tests are wired
  // up via run_command. The block lives on a copy of ctx (the
  // shared Ctx is not mutated).
  let availableTests = state.setupManifest
    ? availableTestsMessage(state.setupManifest)
    : "";
  // BOOP-568: when the runner is under gVisor and the tenant's
  // manifest declares a test that needs a nested container, say so.
  // A test that cannot run under the sandbox and fails silently
  // reads as a defect in the change, and the tenant reads it.
  const sandboxWarning = sandboxTestPathWarning(
    detectSandboxRuntime(),
    state.setupManifest,
  );
  if (sandboxWarning) {
    availableTests = [availableTests, sandboxWarning].filter(Boolean).join("\n");
  }
  // BOOP-110: when the repo has a graph, append the tests this PR
  // actually touches. Gated on the same flag AND the same index
  // probe as the briefing + tool, so a repo without a graph is
  // untouched. `affectedTests` is computed once in the code-graph
  // sub-stage; here we only render it.
  const affected = state.affectedTests ?? [];
  const truncated = state.affectedTestsTruncated === true;
  const failed = state.affectedTestsFailed === true;
  const omitted = state.affectedTestsOmitted ?? 0;
  if (deps.tokenadeIndexAvailable && (affected.length > 0 || truncated || failed || omitted > 0)) {
    // Both sections are kept, as two sibling blocks with their own
    // tags. Dropping the manifest list would hide tests the repo
    // can run; dropping the index list would put every declared
    // test back on equal footing, which is the status quo this
    // ticket exists to fix. The index section says which is which,
    // and says when the changed set was capped or the lookup failed.
    availableTests = [availableTests, affectedTestsMessage(affected, { truncated, failed, omitted })]
      .filter(Boolean)
      .join("\n");
  }
  return availableTests;
}

function buildNarrateCtx(
  ctx: Ctx,
  deps: Deps,
  state: State,
  findings: Finding[],
  walkthroughIsPlaceholder: boolean,
  coverageGaps: string[],
): Ctx {
  // Inject the prior-findings block + walkthrough-placeholder flag
  // into a Ctx the prompt builder can read. Ctx is shared across
  // stages so we pass a copy, not a mutation. The placeholder
  // flag tells the prompt builder to shrink its data section —
  // the narrator should not be asked to orient on a "(walkthrough
  // unavailable)" line and then forced to either hallucinate or
  // refuse. The 2026-08-28 qubitquilt/boop#214 incident is the
  // canonical failure: narrator saw a 197-char apology, made 1–2
  // tool calls, and exited without the structured block.
  //
  // CRITICAL: the narrate ctx must carry the walkthrough, the
  // findings, and the dispatched skill list. Pre-2026-09 this
  // ctx never did — buildBoopPrompt saw an empty
  // ctx.walkthrough, flipped to single-LLM mode, and inlined
  // ALL lens files while the experts' findings never reached
  // the narrator at all (the 2026-09-08 runs: 94,624-byte
  // narrator prompt = SKILL + persona + 7 lenses, zero
  // walkthrough, zero findings — the narrator silently
  // re-reviewed the diff itself). Always spread; never mutate
  // the shared ctx.
  const dispatchedSkills = (state.lensTelemetry || []).map((l) => l.lens).filter(Boolean);
  return {
    ...ctx,
    walkthrough: state.walkthrough || "",
    // The filtered list — the same one the failure paths below read —
    // not state.findings: verified non-issues (BOOP-360) must not
    // reach the narrator's source material.
    findings,
    dispatchedSkills,
    priorFindingsBlock: state.priorFindingsSummary?.block || "",
    coverageGaps,
    testGapClusters: state.testGapClusters,
    walkthroughIsPlaceholder,
    availableTests: availableTestsBlock(deps, state),
    // BOOP-108: the briefing rides along in the spread. Setting
    // it here rather than mutating the shared ctx is the same
    // contract the comment above describes for walkthrough and
    // findings — the narrator's prompt must see it, and a
    // mutation would leak it into stages that run later.
    tokenadeIndexBlock: ctx.tokenadeIndexBlock,
  };
}

async function prepareNarrateReview(
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<NarrateReviewPlan> {
  const findings = narratorFindings(state);
  const walkthrough = state.walkthrough || "";
  const walkthroughIsPlaceholder = startsWithPlaceholderSentinel(walkthrough);
  // Thread failed experts through deps so walkthroughCoverageGaps
  // can surface them in the narrator's TL;DR ("expert api-design
  // skipped: no lens file mapped"). The dispatch stage populates
  // state.failedExperts from runExperts' partial-failure result;
  // the narrator reads them as coverage gaps alongside rtk-disabled.
  const depsForNarrate: Deps =
    state.failedExperts && state.failedExperts.length > 0
      ? ({ ...deps, failedExperts: state.failedExperts } as Deps)
      : deps;
  // BOOP-65: the narrator's SDK call streams to
  // streams/<runId>/narrate/. Applies to every narrator path
  // below (override, default, placeholder) since they all read
  // the sink off deps.
  const narrateDeps = withStreamSink(depsForNarrate, "narrate");
  const coverageGaps = [...walkthroughCoverageGaps(ctx, narrateDeps)];
  addReadingCoverageGap(deps, state, coverageGaps);
  addCoverageReportGap(deps, state, coverageGaps);
  // Degraded routing → tell the author the panel was the fallback
  // one. Without this, a review that ran design-pattern +
  // readability instead of a plan over the change's contracts reads
  // as a full-coverage approval.
  if (state.classifierDegraded) {
    const panel = (state.lensTelemetry || [])
      // A failed attempt's spend row is not a lens that ran; its
      // name reaches the TL;DR through the failed-expert gaps.
      .filter(lensContributed)
      .map((l) => l.lens)
      .filter(Boolean)
      .join(", ");
    coverageGaps.push(
      `the review plan could not be produced; the review ran the fallback expert panel` +
        ` (${panel || "none contributed"}) — the contracts were not reviewed`,
    );
  }
  // Mirror the computed gaps on state so the artifact writer
  // (and any future consumer of finalState) sees what the
  // narrator was told. The boop-210-5 retro: the in-run
  // narrator prompt was correct ("rtk disabled"), but the
  // artifact's coverage.json was always empty because the
  // local-run wrapper held a hard-coded `[]`. Pin the real
  // value on state at the source.
  state.coverageGaps = coverageGaps;
  return {
    findings,
    walkthrough,
    walkthroughIsPlaceholder,
    narrateCtx: buildNarrateCtx(
      ctx,
      deps,
      state,
      findings,
      walkthroughIsPlaceholder,
      coverageGaps,
    ),
    narrateDeps,
  };
}

function throwNarratorParseError(review: Review): void {
  if (!(review.parseError || !review.summary)) return;
  const reason = review.parseError || "summary empty";
  const sizes = review._rawLlmOutput ? `stdout=${review._rawLlmOutput.length}` : "stdout=0";
  const err = new Error(`narrator parse failed (${reason}; ${sizes})`);
  // Error.name is a non-writable own property in V8; a
  // plain assignment is a no-op. Use defineProperty so
  // buildNarratorFailureReview's `errorName` field and
  // the narrate errlog both surface "NarratorParseError"
  // and an operator can grep for it. The boop-214-v2-9
  // incident was hard to distinguish from a generic empty
  // completion; this name is the search hook.
  Object.defineProperty(err, "name", {
    value: "NarratorParseError",
    writable: true,
    configurable: true,
  });
  throw err;
}

async function runDefaultNarrator(
  deps: Deps,
  state: State,
  plan: NarrateReviewPlan,
): Promise<void> {
  // Durable-review path. The narrator's SDK call can fail
  // for reasons the dispatcher can't predict: HTTP402
  // (in-flight budget exhausted — the boop-214-v2-6
  // incident), network timeout, model refused to respond,
  // etc. When this happens, the run's experts already
  // produced valid findings; throwing them away on a
  // narrator-side error wastes the entire review's token
  // budget. Instead we wrap the call in a try/catch
  // and on failure synthesize a Review that:
  //   - carries inlineComments derived from the
  //     findings (so the inlines stage posts them)
  //   - has a partial-failure summary body that names
  //     the failure mode (so the author reads "narrator
  //     failed, but findings below are valid")
  //   - confidence is `low` (consistent with QUB-1)
  // The summary stage still fires (the summary body
  // is non-empty), the inlines stage fires (comments
  // are populated), and the review reaches GitHub.
  //
  // Two failure modes converge here:
  //
  //   1. The SDK throws (HTTP402, network, abort). The
  //      catch below synthesises a partial-failure
  //      Review from the findings. Pre-fix the catch
  //      returned an empty Review with parseError set
  //      and the summary gate rejected it (the
  //      boop-214-v2-6 incident).
  //
  //   2. The SDK returns cleanly (code 0, killed=false)
  //      but parseReviewOutput could not extract a
  //      structured block — the model emitted a
  //      think-aloud sentence and stopped. The
  //      orchestrator returns a Review with parseError
  //      set and summary:"". Without the throw below,
  //      the empty summary passes through to the macro
  //      summary gate, which rejects the run before the
  //      inlines stage can post the experts' valid
  //      findings (the boop-214-v2-9 incident: 8 valid
  //      findings, 0 posted). Routing the parse-failure
  //      case into the same synthesis path makes the
  //      run durable: the findings ship to GitHub
  //      alongside a summary that names the failure
  //      mode and a low confidence rating.
  try {
    state.review = await defaultRunNarrator(
      state.providerApiKey || "",
      plan.narrateCtx,
      plan.narrateDeps,
    );
    if (state.review) throwNarratorParseError(state.review);
  } catch (err) {
    // Permanent 402 (account out of credits, BOOP-386) converges
    // on the same synthesis as every other narrator failure.
    // The call layer already failed it on the first attempt —
    // no narrator retry happens here, because the synthesized
    // review is local prose over findings the experts already
    // produced. Rethrowing instead posted nothing (the
    // reviewed-nothing failure): the experts' valid findings
    // were discarded with the narrator. The synthesized summary
    // names the error (including the credit-exhaustion body),
    // says it is not an approval, and carries confidence `low`;
    // `narrateFailed` below keeps the merge signal off a review
    // the narrator did not write.
    const permanent402 = isPermanent402(err);
    const failedExperts = state.failedExperts || [];
    deps.errlog(
      "narrate",
      permanent402
        ? "narrator failed with permanent 402 (credits exhausted); synthesising partial-failure review"
        : "narrator failed; synthesising partial-failure review",
      {
        error: String(err instanceof Error ? err.message : err),
        errorName: err instanceof Error ? err.name : undefined,
        findingCount: plan.findings.length,
        failedExperts: failedExperts.length,
        ...(permanent402 ? { permanent402: true } : {}),
      },
    );
    state.review = buildNarratorFailureReview(
      plan.findings,
      err,
      plan.walkthroughIsPlaceholder,
      failedExperts,
      plan.walkthrough,
    );
    // The summary stage reads this to mark coverage failed, so the
    // merge signal never rests on a review the narrator did not write.
    state.narrateFailed = true;
  }
}

async function produceNarrateReview(
  _ctx: Ctx,
  deps: Deps,
  state: State,
  plan: NarrateReviewPlan,
  overrides: Overrides,
): Promise<void> {
  if (typeof overrides.runNarrator === "function") {
    const skillFn = overrides.runNarrator;
    state.review = await skillFn(
      state.providerApiKey || "",
      plan.narrateCtx,
      plan.narrateDeps,
    );
    return;
  }
  if (typeof overrides.narrate === "function") {
    state.review = await overrides.narrate(plan.findings, plan.narrateCtx, plan.narrateDeps);
    return;
  }
  if (plan.findings.length === 0) {
    // BOOP-167: the last line of defense. A dispatch that ran no expert
    // and recorded no failure must never read as a clean approval here,
    // whatever path left the panel empty. `recordEmptyPanel` marks it
    // failed with the reason, so the partial-failure narrative and the
    // derived coverage both see it. There is no deliberate exception:
    // the BOOP-94 mechanical gate records its own reason as a failure
    // at dispatch (#1136).
    recordEmptyPanel(
      deps,
      state,
      "the dispatch produced no expert and recorded no reason",
      {
        logMsg: "an empty expert panel reached the placeholder; not a clean pass",
        logStage: "narrate",
      },
    );
    const failedExpertCount = state.failedExperts?.length ?? 0;
    deps.log("narrate", "placeholder used (0 findings)", {
      walkthrough_chars: plan.walkthrough.length,
      walkthrough_is_placeholder: plan.walkthroughIsPlaceholder,
      failed_experts: failedExpertCount,
      // The QUB-1 confidence contract: 0 findings + 0 failed
      // experts → high (real approval); 0 findings + any
      // failed experts → low (audit didn't actually run). The
      // boop-214-v2-4 incident: confidence stayed high when
      // both dispatched experts aborted on timeout, which
      // read as "approved" to the author.
      placeholder_variant: failedExpertCount > 0 ? "partial-failure" : "clean",
    });
    state.review = placeholderNarrate(
      plan.findings,
      plan.walkthrough,
      plan.walkthroughIsPlaceholder,
      plan.narrateCtx,
      // The deps were built before this stage ran; a failure recorded
      // here (or by a later dispatch path) must reach the placeholder.
      failedExpertCount > 0
        ? ({ ...plan.narrateDeps, failedExperts: state.failedExperts } as Deps)
        : plan.narrateDeps,
    );
    return;
  }
  await runDefaultNarrator(deps, state, plan);
}

type AnchoredReview = Awaited<ReturnType<typeof anchorReviewInlines>>;

async function anchorNarrateReview(
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<AnchoredReview | null> {
  // BOOP-438: resolve snippet anchors before reconciliation. A
  // comment the narrator anchored with an `existing_code` snippet
  // gets its line from the diff/file matcher; a comment that cannot
  // be anchored is pulled out of the postable set. Comments with no
  // snippet (legacy output) keep their model line and are untouched.
  const preAnchorReview = state.review;
  if (!preAnchorReview) {
    // The narrate stage always assigns state.review (placeholder,
    // defaultRunNarrator, or buildNarratorFailureReview). If
    // we land here something upstream bypassed those paths — bail
    // with a parseFailed so the runner refuses to post a half-baked
    // summary.
    state.parseFailed = true;
    state.failureReason = "narrate returned no Review";
    return null;
  }
  const anchoredReview = await anchorReviewInlines(preAnchorReview, ctx, deps, state.findings);
  state.review = anchoredReview.review;
  state.unanchoredInlineCount = anchoredReview.unanchored.length;
  // BOOP-356: the folded rows themselves, with the resolved
  // path-in-diff marker, for the local artifact writer
  // (findings.json's `unanchored` array). The scripts read State —
  // they never re-resolve anchors. The rows strip to what the
  // artifact needs (path, id, body, marker); the line-0 sentinel and
  // the failed snippet stay internal.
  state.unanchoredInlines = anchoredReview.unanchored.map((c) => ({
    path: c.path,
    body: c.body,
    ...(c.narratorId ? { narratorId: c.narratorId } : {}),
    ...(typeof c.pathInDiff === "boolean" ? { pathInDiff: c.pathInDiff } : {}),
  }));
  // BOOP-301: the anchored snippet is the finding's line-independent
  // identity. Copy it onto the canonical finding now, while the inline
  // and the finding are in the same place; the end-of-run findings POST
  // ships it to the receiver, which keys pr_findings on it.
  state.findings = attachFindingSnippets(
    state.findings || [],
    state.review.inlineComments,
  );
  return anchoredReview;
}

async function reconcileNarrateSummary(
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<ReturnType<typeof reconcileSummary>> {
  // Reconcile the summary's findings table against the canonical
  // kill-filter output. The narrator LLM is allowed to renumber /
  // rephrase rows, but a maintainer scanning the table should not
  // see severity tags that disagree with the underlying finding —
  // that disagreement was the boop-210 incident (summary B1
  // referenced handler.go:1213; the actual Blocking was at
  // installations.go:191). This is a deterministic post-process;
  // it cannot promote a finding the narrator missed, only correct
  // rows whose path:line / severity disagree with the source.
  const review = state.review!;
  const reconciliation = reconcileSummary(
    review.summary || "",
    state.findings || [],
    review.inlineComments,
    // BOOP-361: the scope's changed-file set is the adjacent bucket's
    // definition — a finding outside it cannot carry a PR tier
    // (ADR-RETRO-C-03). scopeForRun memoized the scope on ctx during the
    // anchoring call above, so a resumed pod whose scope sub-stage a
    // prior pod passed still reads the set here. An unresolvable scope
    // leaves it undefined: every finding then tiers as before, because a
    // set nobody established must not demote findings.
    ctx.scope?.changedFiles,
  );
  if (reconciliation.report.rowsAdjacent > 0) {
    deps.log("narrate", "out-of-scope findings moved to Adjacent observations", {
      count: reconciliation.report.rowsAdjacent,
      paths: reconciliation.report.adjacentRows.slice(0, 5).map((r) => r.path),
    });
  }
  if (reconciliation.report.nonIssuesRendered > 0) {
    // BOOP-360: the verified non-issues reached the posted summary —
    // the run log names the count so a missing section is a visible
    // failure, not a silent one.
    deps.log("narrate", "verified non-issues rendered under Non-Issues", {
      count: reconciliation.report.nonIssuesRendered,
    });
  }
  // BOOP-80: the TL;DR severity gate. Its rewrites are logged so a
  // replay can audit the one prose substitution the pass is allowed to
  // make; its unresolved mismatches are coverage gaps, because the
  // summary still posts and the operator must be able to see the
  // ledger/prose disagreement without opening the artifact.
  const severityClaims = reconciliation.report.severityClaims;
  if (
    severityClaims.countRewritten > 0 ||
    severityClaims.headerRewritten > 0 ||
    severityClaims.rowsAppended > 0
  ) {
    deps.log("narrate", "TL;DR severity claims reconciled", {
      claimed: severityClaims.claims,
      canonical_blocking: severityClaims.canonicalBlocking,
      count_rewritten: severityClaims.countRewritten,
      header_rewritten: severityClaims.headerRewritten,
      rows_appended: severityClaims.rowsAppended,
    });
  }
  if (severityClaims.gaps.length > 0) {
    state.severityClaimDegraded = true;
    state.coverageGaps = [
      ...(state.coverageGaps || []),
      ...severityClaims.gaps,
    ];
    for (const gap of severityClaims.gaps) {
      deps.log("narrate", "summary severity claim mismatch", { gap });
    }
  }
  if (reconciliation.report.appendedRows.length > 0) {
    // The appended rows are runner-owned, so their canonical
    // path:line references are not narrator claims. The summary stage
    // adds them to the placement check's key set; without that the
    // posted row would lose the location cell to the inline-only rule.
    state.severityClaimRows = reconciliation.report.appendedRows;
  }
  // BOOP-94 decision 6: the reconciler patches rows against the
  // findings ledger and so catches a row that OMITS a finding, but
  // not one that MISATTRIBUTES a finding to the wrong id. One
  // `noul` per rendered row closes that gap. Mismatches are
  // logged, not patched — the inline comment is the finding's
  // canonical home, so rewriting prose to fix a row would
  // diverge from it.
  for (const rowId of await checkAttribution(
    extractSummaryRows(reconciliation.summary),
    Object.fromEntries((state.findings || []).map((f) => [f.id, f])),
    ctx,
    deps,
  )) {
    deps.log("narrate", "summary row misattributes its finding", { id: rowId });
  }
  if (reconciliation.summary !== review.summary) {
    state.review = { ...review, summary: reconciliation.summary };
  }
  return reconciliation;
}

type NarratePartition = {
  adjacentRouted: FoldedInline[];
  foldable: FoldedInline[];
  foldRenderedEntries: DedupeRecordEntry[];
  foldRenderedIds: Set<string>;
  findingsById: Map<string, Finding>;
};

function partitionUnanchored(
  ctx: Ctx,
  state: State,
  anchoredReview: AnchoredReview,
  reconciliation: ReturnType<typeof reconcileSummary>,
): NarratePartition {
  // BOOP-438: an unanchorable finding must not be rendered twice. It
  // was stripped from `inlineComments` above, so the reconciler could
  // only fall back to the canonical pin — a `path:line` the placement
  // check then strips, leaving an empty File : Line cell beside the
  // same finding in prose. Drop that row and render the finding once,
  // in the "Findings without a resolved anchor" section. The drop
  // count goes to the run log so a wrong drop is visible, not silent.
  //
  // BOOP-361: a folded comment whose path sits outside the changed-file
  // set renders under "Adjacent observations", not under the fold
  // section — the fold's presented table derives a tier badge from the
  // id prefix, and no tier applies to a file this PR does not change
  // (ADR-RETRO-C-03). Two exclusions keep the finding single-rendered:
  // a comment whose id the reconciler already moved (its finding is an
  // adjacent bullet carrying the canonical body — the narrator's inline
  // text is a paraphrase of it) and a comment the route promotes to an
  // adjacent bullet itself. The marker is only evidence when the set it
  // was measured against is populated — an empty set says nothing about
  // membership (the validator's rule: doubt reviews more) — and a
  // comment folded without a resolvable scope carries no marker at all.
  // Both keep today's fold. The routing is computed before the gate
  // below so the dedupe record's filter can read it.
  const scopeUsable = (ctx.scope?.changedFiles ?? []).length > 0;
  // Both sides normalize through the shared parser (BOOP-361 review
  // round 2, F2): a row spelled `b1` and an inline tagged `B-1` name
  // the same finding, the same resolution the record filter below
  // reads, so a spelling mismatch cannot double-render it.
  const adjacentIds = new Set(
    reconciliation.report.adjacentRows
      .map((r) => parseNarratorTag(r.narratorId))
      .filter((v): v is string => v != null),
  );
  const alreadyAdjacent = (c: { narratorId?: string }): boolean => {
    const tag = parseNarratorTag(c.narratorId);
    return tag != null && adjacentIds.has(tag);
  };
  // #1366: ancestor-attributed findings are owned by the runner-owned
  // "Findings in earlier stack PRs" section; do not duplicate them in
  // Adjacent observations or Findings without a resolved anchor.
  const ancestorIds = ancestorAttributedIds(state.findings);
  const isAncestorAttributed = (c: { narratorId?: string }): boolean => {
    if (ancestorIds.size === 0) return false;
    const canonicalId = narratorTagToCanonicalId(c.narratorId, state.findings || []);
    return Boolean(canonicalId && ancestorIds.has(canonicalId));
  };
  const adjacentRouted = scopeUsable
    ? anchoredReview.unanchored.filter(
        (c) => c.pathInDiff === false && !alreadyAdjacent(c) && !isAncestorAttributed(c),
      )
    : [];
  const foldable = anchoredReview.unanchored.filter(
    (c) =>
      !(scopeUsable && c.pathInDiff === false) &&
      !alreadyAdjacent(c) &&
      !isAncestorAttributed(c),
  );
  // BOOP-82: canonical findings the fold section renders. A foldable
  // comment's narrator tag names the finding whose row dropFindingsRows
  // removes and whose body the fold re-renders as prose — the finding
  // is visible, but as prose, so it belongs to the partition's folded
  // term (folded into prose, the record's existing semantic) and must
  // not render a second time in the overflow section. A comment whose
  // tag resolves to nothing (id-less, out of range) names no finding:
  // its row was never dropped on the tag (dropFindingsRows is
  // id-keyed), so the finding it may sit beside stays row-accounted.
  const findingsById = new Map((state.findings || []).map((f) => [f?.id ?? "", f]));
  const foldRenderedEntries: DedupeRecordEntry[] = [];
  const foldRenderedIds = new Set<string>();
  for (const c of foldable) {
    const canonicalId = narratorTagToCanonicalId(c.narratorId, state.findings || []);
    if (!canonicalId || foldRenderedIds.has(canonicalId)) continue;
    foldRenderedIds.add(canonicalId);
    const f = findingsById.get(canonicalId);
    foldRenderedEntries.push({
      id: canonicalId,
      path: f?.path ?? c.path,
      line: typeof f?.line === "number" ? f.line : 0,
      foldedInto: null,
      method: "anchorless-fold",
    });
  }
  return { adjacentRouted, foldable, foldRenderedEntries, foldRenderedIds, findingsById };
}

async function applyUnanchoredFolding(
  deps: Deps,
  state: State,
  anchoredReview: AnchoredReview,
  partition: NarratePartition,
): Promise<void> {
  if (anchoredReview.unanchored.length === 0) return;
  // The anchored set is threaded from the resolver's own result, not
  // re-read off `state.review`: the ownership guard needs to know
  // exactly which ids the anchored comments claim, and a fallback to
  // an empty array would silently drop that guard.
  const dropped = dropFindingsRows(
    state.review?.summary || "",
    {
      unanchored: anchoredReview.unanchored,
      anchored: anchoredReview.review.inlineComments,
    },
  );
  let summary = dropped.summary;
  if (partition.adjacentRouted.length > 0) {
    summary = appendAdjacentObservations(
      summary,
      partition.adjacentRouted.map((c) => ({ path: c.path, body: c.body })),
    );
  }
  state.review = {
    ...state.review!,
    summary: foldUnanchoredIntoSummary(summary, partition.foldable),
  };
  deps.log("narrate", "unanchored inline findings folded into the summary", {
    count: partition.foldable.length,
    rowsDropped: dropped.rowsDropped,
    ...(partition.adjacentRouted.length > 0
      ? { adjacentRouted: partition.adjacentRouted.length }
      : {}),
  });
}

function routedCanonicalIds(state: State, partition: NarratePartition): Set<string> {
  return new Set(
    partition.adjacentRouted
      .map((c) => narratorTagToCanonicalId(c.narratorId, state.findings || []))
      .filter((v): v is string => v != null),
  );
}

function renderOverflowRows(state: State, partition: NarratePartition, reconciliation: ReturnType<typeof reconcileSummary>): OverflowRow[] {
  // BOOP-82: compute the invisible set and render it. A posted canonical
  // finding is visible when the comment shows it — as a posted inline
  // comment OR a kept table row ("inlined ∨ tabled"). The reconciler's
  // canonicalFolded names the no-row candidates; four exclusions keep a
  // finding from rendering twice or from misreporting its visibility:
  //   - routedCanonicalIds — the finding renders as an Adjacent
  //     observation (BOOP-361's route).
  //   - foldRenderedIds    — the finding renders in the "Findings
  //     without a resolved anchor" section (BOOP-438's fold).
  //   - inlineRenderedIds  — the finding's inline comment posts on the
  //     diff even though no row represents it (visible = inlined ∨
  //     tabled, so it is not invisible).
  // The first OVERFLOW_MAX_ROWS render under "Also flagged (not
  // inlined)", between Inline comments and Non-Issues; the rest stay
  // invisible (bundle only) and count as folded below.
  const routed = routedCanonicalIds(state, partition);
  const inlineRenderedIds = inlineRenderedCanonicalIds(
    state.findings || [],
    state.review?.inlineComments,
  );
  const candidates = (reconciliation.report.canonicalFolded || []).filter(
    (e) =>
      !routed.has(e.id) &&
      !partition.foldRenderedIds.has(e.id) &&
      !inlineRenderedIds.has(e.id),
  );
  const overflowList = candidates.slice(0, OVERFLOW_MAX_ROWS);
  return overflowList.map((e) => {
    const f = partition.findingsById.get(e.id);
    const bodyFirst = ((f?.body || "").split("\n")[0] ?? "").trim();
    return {
      id: e.id,
      severity: f?.severity ?? "info",
      path: e.path,
      line: e.line,
      title: (f?.title || bodyFirst || "").trim(),
    };
  });
}

async function renderOverflowAndRecord(
  deps: Deps,
  state: State,
  partition: NarratePartition,
  reconciliation: ReturnType<typeof reconcileSummary>,
): Promise<OverflowRow[]> {
  // BOOP-361 (review, F4): routedCanonicalIds drops the entries the
  // adjacent route promoted, so the artifact says rendered-adjacent
  // instead of merged-into-prose. A routed comment whose tag resolves
  // to nothing (out of range, id-less) names no finding, drops no
  // entry, and keeps the record honest rather than guessing by path —
  // the same proximity-not-ownership rule the fold's drop applies.
  const overflowRows = renderOverflowRows(state, partition, reconciliation);
  const routed = routedCanonicalIds(state, partition);
  state.overflowRows = overflowRows;
  const overflowCandidates = reconciliation.report.canonicalFolded || [];
  if (overflowRows.length > 0 && state.review) {
    const hiddenCount = overflowCandidates.length - overflowRows.length;
    state.review = {
      ...state.review,
      summary: appendAlsoFlaggedSection(state.review.summary, overflowRows, hiddenCount),
    };
    deps.log("narrate", "findings beyond the table rendered under Also flagged", {
      overflow: overflowRows.length,
      ...(hiddenCount > 0 ? { hidden: hiddenCount } : {}),
    });
  }
  // Pin the folded-findings record — the invariant's hidden term
  // (2026-09-16 retro, action item 4 + BOOP-82's partition): posted
  // canonical findings the summary shows neither as a Findings-table
  // row nor in the Also-flagged section. Three kinds land here:
  // no-row entries the section does not render — narrator folds and
  // reconciler drops minus the overflow-rendered, adjacent-routed, and
  // fold-rendered ones (a no-row finding whose inline posts keeps its
  // entry: the record is the no-row accounting the invariant reads, so
  // the terms stay disjoint) —, findings the unanchored fold rendered
  // as prose (foldRenderedEntries — "folded into prose", the record's
  // existing semantic), and findings beyond the overflow cap. The
  // artifact's findings ledger lists every posted finding; this record
  // plus the overflow rows is the bridge to the comment the author
  // reads, and the run log line makes the merge visible without
  // opening the artifact. posted − unanchored == comment rows + folded
  // + overflow.
  state.dedupeRecord = [
    ...overflowCandidates.filter(
      (e) =>
        !routed.has(e.id) &&
        !overflowRows.some((row) => row.id === e.id) &&
        !partition.foldRenderedIds.has(e.id),
    ),
    ...partition.foldRenderedEntries,
  ];
  if (state.dedupeRecord.length > 0) {
    deps.log("narrate", "findings folded away from the posted comment", {
      folded: state.dedupeRecord.length,
      overflow: overflowRows.length,
      samples: state.dedupeRecord.slice(0, 3).map((d) => ({
        id: d.id,
        foldedInto: d.foldedInto,
      })),
    });
  }
  return overflowRows;
}

export async function narrateSubStage(ctx: Ctx, deps: Deps, overrides: Overrides, state: State): Promise<void> {
  const reapplied = reapplyAddressedSignal(state);
  if (reapplied > 0) {
    deps.log("narrate", "re-applied addressed signal after adversary", {
      deprioritized: reapplied,
    });
  }
  const plan = await prepareNarrateReview(ctx, deps, state);
  await produceNarrateReview(ctx, deps, state, plan, overrides);
  const anchoredReview = await anchorNarrateReview(ctx, deps, state);
  // anchorNarrateReview returns null only when state.review is already
  // falsy, and writeNarrateMergeSignal is a no-op without a review, so
  // there is nothing to derive on this path.
  if (!anchoredReview) return;
  const reconciliation = await reconcileNarrateSummary(ctx, deps, state);
  const partition = partitionUnanchored(ctx, state, anchoredReview, reconciliation);
  await applyUnanchoredFolding(deps, state, anchoredReview, partition);
  await renderOverflowAndRecord(deps, state, partition, reconciliation);
  // Write the derived confidence for the checklist's write row (set at
  // ste-lint). The summary stage re-derives the posted value from the
  // final state and is authoritative; this write is the checklist's
  // value, not the badge.
  writeNarrateMergeSignal(state);
  const telemetry = state.review?.telemetry ?? null;
  deps.log("narrate", "narrator returned", {
    summaryBytes: state.review?.summary ? state.review.summary.length : 0,
    inlineCount: state.review?.inlineComments
      ? state.review.inlineComments.length
      : 0,
    confidence: state.review?.confidence,
    table_reconcile: reconciliation.report,
    ...(telemetry
      ? {
          cost_usd: telemetry.costUsd,
          tokens_in: telemetry.inputTokens,
          tokens_out: telemetry.outputTokens,
          step_count: telemetry.stepCount,
        }
      : {}),
  });
}

// computeInlineKeySet returns the set of (path, line)
// placement keys for the review's inline comments. The
// summary's path:line references are compared against
// this set to enforce the inline-only rule (a path:line
// in the summary with no matching inline is dropped).
//
// Lives here (not in comments.ts) because postReview is
// called before postInlineComments in the stage order —
// the runner pre-computes the keys from the same source
// the inlines stage uses.
export function computeInlineKeySet(
  comments: Review["inlineComments"] | undefined,
): ReadonlySet<string> {
  const set = new Set<string>();
  if (!comments) return set;
  for (const c of comments) {
    if (!c || !c.path || !Number.isInteger(c.line) || c.line <= 0) continue;
    set.add(inlineLocationKey(c));
  }
  return set;
}

// attachFindingSnippets copies each anchored inline's `existingCode`
// onto the canonical finding it names. The match uses the same
// `B1` / `B-1` normalizer the reconciler uses. A finding with no
// inline keeps no snippet and falls back to the v1 fingerprint; the
// function never invents an anchor.
export function attachFindingSnippets(
  findings: Finding[],
  inlines: Review["inlineComments"],
): Finding[] {
  const snippetById = new Map<string, string>();
  for (const inline of inlines || []) {
    if (!inline?.existingCode) continue;
    const id = parseNarratorTag(inline.narratorId);
    if (id) snippetById.set(id, inline.existingCode);
  }
  if (snippetById.size === 0) return findings;
  return findings.map((f) => {
    const id = parseNarratorTag(f.id) ?? f.id;
    const snippet = snippetById.get(id);
    return snippet ? { ...f, snippet } : f;
  });
}

// attachFindingCommentIds copies each landed inline's GitHub
// review-comment id onto the canonical finding it names (BOOP-437).
// The match uses the same `B1` / `B-1` normalizer
// attachFindingSnippets uses; the map is keyed by canonical narrator
// id (postInlineComments normalizes at the source). A finding whose
// inline failed to post or never existed keeps no id — the receiver's
// thread map skips it instead of caching a wrong one.
export function attachFindingCommentIds(
  findings: Finding[],
  commentIds: ReadonlyMap<string, number>,
): Finding[] {
  if (!commentIds || commentIds.size === 0) return findings;
  return findings.map((f) => {
    const id = parseNarratorTag(f.id) ?? f.id;
    const cid = commentIds.get(id);
    return cid ? { ...f, postedCommentId: cid } : f;
  });
}

// FoldedInline is one comment the resolver folded to the line-0
// sentinel, plus the resolved path-in-diff marker when the resolver
// produced one (BOOP-356). The no-checkout / failed-scope folds happen
// without a resolvable scope, so those rows carry no marker — unknown,
// not "out of diff".
type FoldedInline = InlineComment & { pathInDiff?: boolean };

// foldSnippetComments folds every snippet-bearing comment to the
// line-0 sentinel and leaves snippet-less (legacy) comments in the
// review untouched. One owner for the fold policy: the no-checkout and
// failed-scope branches both use it, so a change to what "folded"
// means lands in one place.
function foldSnippetComments(
  review: Review,
  comments: Review["inlineComments"],
  stage: string,
  message: string,
  deps: Deps,
): { review: Review; unanchored: FoldedInline[] } {
  const unanchored: FoldedInline[] = comments
    .filter((c) => c && c.existingCode)
    .map((c) => ({ ...c, line: 0, endLine: 0 }));
  const rest = comments.filter((c) => !(c && c.existingCode));
  deps.errlog(stage, message, { unanchored: unanchored.length });
  return { review: { ...review, inlineComments: rest }, unanchored };
}

// anchorReviewInlines resolves the BOOP-438 snippet anchors for every
// inline comment, then splits the review into postable and folded
// (summary-only) comments. "Postable" is about the line, not the
// match: an in-scope guess is postable with anchored=false. Comments
// with no `existingCode` are left exactly as parsed — the legacy path.
//
// The diff is fetched once, only when at least one comment carries a
// snippet (so legacy reviews pay nothing). A failed fetch yields an
// empty diff list, which folds the snippet comments to the line-0
// sentinel rather than posting lines outside the diff.
export async function anchorReviewInlines(
  review: Review,
  ctx: Ctx,
  deps: Deps,
  findings?: Finding[],
): Promise<{ review: Review; unanchored: FoldedInline[] }> {
  const comments = review.inlineComments || [];
  const findingList = findings || [];
  const findingsById = new Map(findingList.map((f) => [f.id, f]));
  const hasStackOrigin = findingList.some((f) => Boolean(f?.stackOrigin));
  if (!comments.some((c) => c && c.existingCode) && !hasStackOrigin) {
    return { review, unanchored: [] };
  }
  const repoDir = deps.paths?.repoDir;
  if (!repoDir) {
    // No checkout to resolve against. Every snippet comment is
    // unanchorable — never guessed.
    return foldSnippetComments(
      review,
      comments,
      "narrate",
      "no repo dir to resolve snippet anchors; folding them",
      deps,
    );
  }
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  if (!scope) {
    // Scope resolution failed; fold snippet comments rather than guess.
    return foldSnippetComments(
      review,
      comments,
      "narrate",
      "scope resolution failed; folding snippet comments",
      deps,
    );
  }
  const range = scopeRange(ctx);
  const diffs =
    (await fetchDiffForAnchoring(deps.execFile, repoDir, range, { log: deps.log })) ||
    [];
  const readFile = (p: string): Promise<string | null> =>
    readRepoFileText(deps.fs, repoDir, p);
  const candidates = comments.map((c) => {
    const canonicalId = narratorTagToCanonicalId(c.narratorId, findingList);
    const finding = canonicalId ? findingsById.get(canonicalId) : undefined;
    return finding?.stackOrigin ? { ...c, stackOrigin: finding.stackOrigin } : c;
  });
  const { postable, folded } = await resolveReviewAnchors(candidates, {
    diffs,
    readFile,
    changedFiles: scope.changedFiles,
    disallowLineGuess: Boolean(scope.stack),
  });
  deps.log("narrate", "resolved inline snippet anchors", {
    inspected: comments.length,
    postable: postable.length,
    folded: folded.length,
    relocated: postable.filter((c) => c.relocated).length,
  });
  const postableComments: Review["inlineComments"] = postable.map((c) => ({
    path: c.path,
    line: c.line,
    body: c.body,
    ...(c.narratorId ? { narratorId: c.narratorId } : {}),
    ...(c.existingCode ? { existingCode: c.existingCode } : {}),
    ...(Number.isInteger(c.endLine) ? { endLine: c.endLine } : {}),
  }));
  const foldedComments: FoldedInline[] = folded.map((c) => ({
    path: c.path,
    line: 0,
    body: c.body,
    ...(c.narratorId ? { narratorId: c.narratorId } : {}),
    ...(c.existingCode ? { existingCode: c.existingCode } : {}),
    // BOOP-356: the resolver's path-in-diff marker rides the folded
    // row into State so the local artifact writer can expose it.
    pathInDiff: c.pathInDiff,
  }));
  return {
    review: { ...review, inlineComments: postableComments },
    unanchored: foldedComments,
  };
}

// foldUnanchoredIntoSummary appends the BOOP-438 unanchorable findings
// to the summary so they are visible without ever being pinned to a
// guessed line. Invariant `dropFindingsRows` relies on: every comment
// passed here must land in the summary. The drop deletes a row only
// because the caller folds that finding's body, so a body lost here is
// a finding lost from the posted review. The section is plain prose
// (no `path:line`), so postReview's placement check leaves it intact;
// the bodies are capped so a long comment cannot blow out the summary.
function foldUnanchoredIntoSummary(
  summary: string,
  unanchored: Review["inlineComments"],
): string {
  if (unanchored.length === 0) return summary;
  // unanchoredBullet (summary_format.ts) owns the bullet grammar; the
  // presented-form parser reads the same module, so a shape change
  // fails there instead of silently reverting the section to a list.
  const lines = unanchored.map((c) =>
    unanchoredBullet(
      c.narratorId,
      c.path || "",
      (c.body || "").split("\n")[0]!.trim().slice(0, 300),
    ),
  );
  return [
    summary.trimEnd(),
    "",
    "## Findings without a resolved anchor",
    "",
    "These findings could not be anchored to a line in the diff — the " +
      "code they describe did not match the reviewed lines. They are listed " +
      "here so they are not lost; no line was guessed.",
    "",
    ...lines,
  ].join("\n");
}

