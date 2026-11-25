import { lintReview, summarize as summarizeLint } from "./ste-lint.ts";
import { runSteLint as defaultRunSteLint } from "./ste-lint-runner.ts";
import { runStaticAnalysis } from "./static_analysis.ts";
import {
  fetchApprovedMinedRules,
  buildMinedRulesBlock,
  runMinedRulesMiner,
  postMinedRuleCandidate,
} from "./mined_rules.ts";
import {
  fetchRiskAreasForRepo,
  areasTouchingPath,
  buildRiskAreaBlock,
  capRiskAreas,
  recordRunRiskAreas,
  type RiskAreaRecord,
} from "./risk_areas.ts";
import {
  fetchRelevanceProvenance,
  provenanceKey,
  recordRunProvenance,
  type RelevanceProvenanceRecord,
} from "./relevance_provenance.ts";
import { changedLineRanges } from "./git.ts";
import { repoDirFor } from "./workflow_context_stages.ts";
import { remainingBudgetMs } from "./budget.ts";
import { stePolisherWorstCaseMs } from "./config.ts";
import {
  polisherIterationBudget,
  stePolisherAttemptMs,
  stePolisherFinalGateMs,
} from "./ste-lint-runner.ts";
import { scopeDepsFrom, scopeForRun } from "./diff_scope.ts";
import { buildLearningsToc } from "./learnings.ts";
import { postRepoLearnings } from "./dashboard.ts";
import { runReflection as defaultRunReflection } from "./reflection.ts";
import { withStreamSink } from "./streams.ts";
import {
  FLAG_MINED_RULES,
  FLAG_RELEVANCE_PROVENANCE,
  FLAG_RISK_AREAS,
  isEnabled,
} from "./flags.ts";
import type {
  Ctx,
  Deps,
  GateResult,
  Overrides,
  State,
} from "../types.ts";

// reads the count to decide whether to iterate.
//
// The stage is always safe to run when a review exists; it
// never throws and never mutates state.review. A failed
// review (parseError set) skips the stage so the dashboard
// does not see drift counts from a broken review.
const TAG_RISK_AREAS = "risk-areas";
const TAG_RELEVANCE_PROVENANCE = "relevance-provenance";
const TAG_MINED_RULES_MINER = "mined-rules-miner";
const TAG_RECORD_PROVENANCE = "record-provenance";
const TAG_RECORD_RISK_AREAS = "record-risk-areas";
const FLAG_OFF_SKIP = "flag off; skipping";

export async function steLintMechanicalGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.review) {
    // No review = the narrate gate will reject; let the
    // run fall through to summary so the macro stage's
    // "summary parse failed" surface stays canonical.
    return { ok: false, reason: "no review to lint" };
  }
  // A parse-failed review is still passable here — the
  // mechanical lint produces a zero-length report and the
  // polisher loop is short-circuited (no point polishing
  // an empty summary). The macro summary stage remains
  // the surface that rejects parse failures, so the
  // dashboard reads a consistent "summary parse failed"
  // reason across runs.
  return { ok: true };
}

export async function steLintMechanicalSubStage(
  _ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  const review = state.review;
  if (!review) return;
  const report = lintReview(review, "narrate");
  const flat = summarizeLint(report);
  state.steDriftReport = report;
  state.steDriftCount = flat.length;
  deps.log("ste-lint-mechanical", "drift counted", {
    surfaces: report.length,
    drift: flat.length,
    sample: flat.slice(0, 5),
  });
}

// --- static-analysis sub-stage ------------------------------------------

// static-analysis runs the repo's own tsc / eslint / oxlint
// toolchain on the changed files (ctx.scope.changedFiles).
// Classifier-free, budget-bounded (200 findings cap), fail-soft.
// Silent no-op when no toolchain is detected.
// No LLM call; no skill catalog change (ADR-RETRO-C-02).
export async function staticAnalysisSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  // The report is the stage's completion record: logged here, once,
  // from the value the pass returned. A ran:false report completes
  // the stage honestly — the silent no-op is not an error.
  const report = await runStaticAnalysis(ctx, deps, state);
  deps.log("static-analysis", "pass complete", { ...report });
}

// --- ste-lint-polisher sub-stage ----------------------------------------

// ste-lint-polisher drives the dedicated polisher agent
// (apps/k8s/base/runner-config/skills/boop/agents/ste-polisher.md)
// in an adaptive loop. The gate short-circuits when the
// mechanical pass already cleared the threshold or the
// operator disabled the loop (steLintEnabled=false). The
// loop itself lives in apps/runner/src/lib/ste-lint-runner.ts.
export async function steLintPolisherGate(state: State, _ctx: Ctx, _deps: Deps): Promise<GateResult> {
  if (!state.review) {
    return { ok: false, reason: "no review to polish" };
  }
  // Parse-failed reviews fall through to the run, which
  // short-circuits (the polisher loop is a no-op when the
  // draft is empty / parse-failed; countDrift returns 0).
  // The macro summary stage remains the surface that
  // rejects parse failures, so the dashboard reads a
  // consistent "summary parse failed" reason across runs.
  //
  // Disabling the polisher (`BOOP_STE_LINT_ENABLED=0`) is
  // a no-op, not a failure: the operator is opting out of
  // the LLM loop. The mechanical pass still records
  // drift telemetry on state. Returning {ok: false} here
  // would route through onGateFailure and fail the run,
  // which is the wrong contract for "skip this stage
  // silently." runSteLint's disabled branch is the
  // canonical short-circuit; let it run.
  if (typeof state.steDriftCount !== "number") {
    return { ok: false, reason: "ste-lint-mechanical stage did not run" };
  }
  return { ok: true };
}

export async function steLintPolisherSubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
): Promise<void> {
  const review = state.review;
  if (!review) return;
  // BOOP-455: the budget gate. The polish loop is LLM iteration over
  // prose the narrator already wrote — under budget pressure it is
  // the first optional work to go. The mechanical pass has already
  // recorded drift telemetry (the row the checklist closes comes
  // from that stage, not this one), so skipping here is silent to
  // the user-visible surface and logged for the retrospective.
  // The gate compares the remaining budget against the loop's own
  // worst case for THIS draft — its attempts (the small-drift rule
  // caps a near-clean draft at one, BOOP-66) times the cost of one
  // attempt (the polisher call plus, when the span check is armed,
  // the decision call that follows every successful rewrite), plus
  // the final whole-draft gate's one call when the meaning check is
  // armed — so a stage that starts with, say, 45s left does not burn the
  // whole remaining budget into the reserve that narrate + the
  // summary POST still need. The rule is "the loop's worst case
  // must fit in what is left of the non-reserve budget", so the
  // reserve survives either way, and a polish the loop would have
  // finished inside the remaining time is not skipped. The numbers
  // come from polisherIterationBudget, stePolisherAttemptMs, and
  // stePolisherWorstCaseMs — the same helpers the loop and the boot
  // diagnostic read, so the three cannot drift apart.
  const worstCaseMs = stePolisherWorstCaseMs(
    polisherIterationBudget(ctx.steMaxIterations, state.steDriftCount),
    stePolisherAttemptMs(deps.env),
    stePolisherFinalGateMs(deps.env),
  );
  if (state.runBudget && remainingBudgetMs(state.runBudget) < worstCaseMs) {
    deps.log("ste-lint-polisher", "skipped: review time budget low", {
      driftCount: state.steDriftCount ?? 0,
    });
    return;
  }
  const runSteLintFn =
    typeof overrides.runSteLint === "function"
      ? overrides.runSteLint
      : defaultRunSteLint;
  // BOOP-65: every polisher iteration's SDK call appends to
  // streams/<runId>/ste-polisher/ (the loop runs inside
  // ste-lint-runner; it inherits the sink through deps).
  const result = await runSteLintFn(review, ctx, withStreamSink(deps, "ste-polisher"));
  // Always replace state.review when the loop improved it.
  // The runner keeps the best version seen, so even on
  // budget exhaustion state.review may improve.
  if (result.finalDrift < (state.steDriftCount || Infinity)) {
    state.review = result.review;
  }
  state.stePolisherIterations = result.iterations;
  state.stePolisherFinalDrift = result.finalDrift;
  deps.log("ste-lint-polisher", "loop finished", {
    iterations: result.iterations,
    initialDrift: state.steDriftCount,
    finalDrift: result.finalDrift,
    threshold: ctx.steMaxDrift,
    telemetry: result.telemetry,
  });
}

// --- reflection sub-stage (BOOP-299) -------------------------------------

// reflectionGate is unconditional (see learningsGate): "nothing
// worth remembering", "the turn failed", and "the curation was
// empty" are all outcomes of a working run, and a gate reporting
// any of them would fail a review that has already been posted.

export async function reflectionSubStage(
  ctx: Ctx,
  deps: Deps,
  overrides: Overrides,
  state: State,
): Promise<void> {
  const doc = state.learnings;
  const filePath = ctx.learningsFile;
  if (!doc || !filePath) {
    deps.log("reflection", "no seeded document; skipping");
    return;
  }
  const runFn = overrides.runReflection || defaultRunReflection;
  const result = await runFn(
    {
      summary: state.review?.summary || "",
      findings: state.findings || [],
      toc: buildLearningsToc(doc.body),
      filePath,
    },
    doc,
    ctx,
    withStreamSink(deps, "reflection"),
  );
  state.reflectionTelemetry = result.telemetry;

  // A run that learned nothing writes nothing. This is the common
  // case — most PRs teach a repository nothing — and a POST that
  // re-sends identical bytes would bump the revision and make the
  // next run's optimistic write fail for no reason.
  if (!result.ran || !result.changed) {
    deps.log("reflection", result.ran ? "document unchanged; skipping the write" : "turn did not run; skipping the write", {
      lines: result.lines,
    });
    return;
  }
  const outcome = await postRepoLearnings(result.body, doc.revision, ctx, deps);
  if (outcome === "unconfigured") {
    // No receiver configured. Not a failed write: there is nothing
    // to write to, and the document still lives in the seeded
    // workspace file for this run. An error here would fire on every
    // edited document in a deployment running the flag without
    // dashboard credentials.
    deps.log("reflection", "no dashboard credentials; document not persisted", {
      lines: result.lines,
      bytes: Buffer.byteLength(result.body),
    });
    return;
  }
  if (outcome === "failed") {
    // The write failed, or was refused as oversize. Saying "written"
    // here is exactly the silent failure this log exists to prevent:
    // the run would read as successful while the document never
    // moved.
    (deps.errlog || deps.log)("reflection", "document write did not land; the stored document is unchanged", {
      lines: result.lines,
      bytes: Buffer.byteLength(result.body),
      baseRevision: doc.revision,
    });
    return;
  }
  if (outcome === "written") {
    deps.log("reflection", "document written", {
      lines: result.lines,
      bytes: Buffer.byteLength(result.body),
      baseRevision: doc.revision,
    });
    return;
  }
  // Unreachable while LearningsWriteOutcome has three members; the
  // `never` binding makes the compiler prove that. If a fourth is
  // added, this fails loudly instead of falling through and logging
  // success for a write that did not land.
  const unhandled: never = outcome;
  (deps.errlog || deps.log)("reflection", "unexpected learnings write outcome; not reported as written", {
    outcome: String(unhandled),
  });
}

// --- mined-rules sub-stage (BOOP-324) ------------------------------------


export async function minedRulesSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_MINED_RULES)) {
    deps.log("mined-rules", FLAG_OFF_SKIP);
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;

  const rules = await fetchApprovedMinedRules(ctx, deps);
  if (!rules || rules.length === 0) return;

  state.minedRules = rules;
  ctx.minedRulesBlock = buildMinedRulesBlock(rules);
  deps.log("mined-rules", "rules loaded", { count: rules.length });
}

// --- risk-areas sub-stage (BOOP-326) ------------------------------------

function addAreasTouchingSpans(
  touching: RiskAreaRecord[],
  seen: Set<RiskAreaRecord>,
  areas: RiskAreaRecord[],
  path: string,
  spans: Awaited<ReturnType<typeof changedLineRanges>> extends Map<string, infer S>
    ? S
    : never,
): void {
  for (const span of spans) {
    for (const area of areasTouchingPath(areas, path, span.start, span.end)) {
      if (seen.has(area)) continue;
      seen.add(area);
      touching.push(area);
    }
  }
}

function touchingRiskAreas(
  areas: RiskAreaRecord[],
  ranges: Awaited<ReturnType<typeof changedLineRanges>>,
): RiskAreaRecord[] {
  // Collect the areas whose range overlaps a changed range. The
  // per-path overlap is the same rule the server-side find endpoint
  // applies, so the two answers agree.
  const touching: RiskAreaRecord[] = [];
  const seen = new Set<RiskAreaRecord>();
  for (const [path, spans] of ranges) {
    addAreasTouchingSpans(touching, seen, areas, path, spans);
  }
  return touching;
}

export async function riskAreasSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_RISK_AREAS)) {
    deps.log(TAG_RISK_AREAS, FLAG_OFF_SKIP);
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!ctx.prOwner || !ctx.prRepo) return;

  const areas = await fetchRiskAreasForRepo(ctx, deps);
  if (!areas || areas.length === 0) return;

  // The overlap needs the CHANGED LINE RANGES, not just the changed
  // paths. A risk area recorded at lines 10-14 fires for an edit at
  // line 12 and not for an edit at line 200 of the same file; a
  // path-only comparison fires for both, which turns the signal into
  // noise on every change to a file that ever had a bug.
  //
  // The diff read is best-effort. With no ranges there is no overlap
  // to test, so the stage shows nothing — it fails closed rather
  // than showing every risk area in every changed file.
  const repoDir = repoDirFor(ctx, deps);
  // BOOP-358: the same scope every other consumer reads, resolved
  // through the same memoized resolver. A stage that derived a range
  // of its own would look at a different diff than the review.
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  if (!repoDir || !scope) {
    deps.log(TAG_RISK_AREAS, "no review scope; skipping");
    return;
  }
  const range = scope.range;
  const ranges = await changedLineRanges(deps.execFile, repoDir, range);
  if (ranges.size === 0) {
    deps.log(TAG_RISK_AREAS, "no changed line ranges; skipping");
    return;
  }

  const touching = touchingRiskAreas(areas, ranges);
  if (touching.length === 0) return;

  // The block is capped by its renderer (`buildRiskAreaBlock`), so
  // a stage that forgot the cap could not put an unbounded list in
  // front of every expert.
  const capped = capRiskAreas(touching);
  state.riskAreas = capped;
  ctx.riskAreasBlock = buildRiskAreaBlock(touching);
  deps.log(TAG_RISK_AREAS, "risk areas found", {
    count: capped.length,
    total: touching.length,
    capped: touching.length > capped.length,
  });
}

// --- relevance-provenance sub-stage (BOOP-325) ----------------------------


export async function relevanceProvenanceSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_RELEVANCE_PROVENANCE)) {
    deps.log(TAG_RELEVANCE_PROVENANCE, FLAG_OFF_SKIP);
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  const findings = state.findings || [];
  if (findings.length === 0) return;

  // One read per finding that has a semantic key. A finding without
  // one (no path, or no title) has no identity the table could
  // match, so it is skipped rather than read under a key that would
  // never hit.
  const byFindingId: Record<string, RelevanceProvenanceRecord> = {};
  let matched = 0;
  for (const f of findings) {
    const key = provenanceKey(f);
    if (!key) continue;
    const record = await fetchRelevanceProvenance(ctx, deps, key);
    if (!record) continue;
    byFindingId[f.id] = record;
    matched++;
  }
  if (matched === 0) {
    deps.log(TAG_RELEVANCE_PROVENANCE, "no prior verdicts matched", {
      findings: findings.length,
    });
    return;
  }
  state.provenanceByFindingId = byFindingId;
  deps.log(TAG_RELEVANCE_PROVENANCE, "prior verdicts loaded", {
    findings: findings.length,
    matched,
  });
}

// --- mined-rules-miner sub-stage (BOOP-324 end-of-run) --------------------


export async function minedRulesMinerSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_MINED_RULES)) {
    deps.log(TAG_MINED_RULES_MINER, FLAG_OFF_SKIP);
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!state.findings || state.findings.length === 0) return;

  const candidates = await runMinedRulesMiner(ctx, deps, state.findings);
  if (!candidates || candidates.length === 0) return;

  // Every candidate is proposed as a CANDIDATE. Approval is a
  // human decision (BOOP-324's decision: mined rules require
  // approval), so nothing here writes an approved rule.
  //
  // The counters are one axis — the write's OUTCOME — so a reader
  // cannot take one of them for another. `landed` is derived
  // (identified + unidentified): a write the receiver accepted is
  // a landed rule whether or not the answer carried its id.
  // Counting an unidentified write as failed would tell the
  // operator a rule was lost when it was written.
  let identified = 0;
  let unidentified = 0;
  let notAttempted = 0;
  let failed = 0;
  for (const candidate of candidates) {
    const write = await postMinedRuleCandidate(ctx, deps, candidate);
    switch (write.outcome) {
      case "written":
        identified++;
        break;
      case "written-unidentified":
        unidentified++;
        break;
      case "not-attempted":
        notAttempted++;
        break;
      case "failed":
        failed++;
        break;
    }
  }
  deps.log(TAG_MINED_RULES_MINER, "candidates proposed", {
    identified,
    unidentified,
    landed: identified + unidentified,
    notAttempted,
    failed,
    total: candidates.length,
  });
  if (failed > 0) {
    (deps.errlog || deps.log)(TAG_MINED_RULES_MINER, "some candidates did not land", {
      failed,
    });
  }
}

// --- record-provenance sub-stage (BOOP-325 end-of-run) --------------------


export async function recordProvenanceSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_RELEVANCE_PROVENANCE)) {
    deps.log(TAG_RECORD_PROVENANCE, FLAG_OFF_SKIP);
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!state.findings || state.findings.length === 0) return;

  const counts = await recordRunProvenance(ctx, deps, state.findings);
  // The counts are records WRITTEN, not findings seen. Logging the
  // findings count would read as "N records written" even when every
  // write failed.
  deps.log(TAG_RECORD_PROVENANCE, "provenance recorded", {
    written: counts.written,
    skipped: counts.skipped,
    failed: counts.failed,
  });
  if (counts.failed > 0) {
    (deps.errlog || deps.log)(TAG_RECORD_PROVENANCE, "some provenance records did not land", {
      failed: counts.failed,
    });
  }
}

// --- record-risk-areas sub-stage (BOOP-326 end-of-run) --------------------


export async function recordRiskAreasSubStage(
  ctx: Ctx,
  deps: Deps,
  _overrides: Overrides,
  state: State,
): Promise<void> {
  if (!isEnabled(ctx.featureFlags ?? {}, FLAG_RISK_AREAS)) {
    deps.log(TAG_RECORD_RISK_AREAS, FLAG_OFF_SKIP);
    return;
  }
  if (!ctx.dashboardUrl || !ctx.dashboardToken) return;
  if (!state.findings || state.findings.length === 0) return;
  if (!ctx.prOwner || !ctx.prRepo) return;

  const counts = await recordRunRiskAreas(ctx, deps, state.findings);
  deps.log(TAG_RECORD_RISK_AREAS, "risk areas recorded", {
    written: counts.written,
    skipped: counts.skipped,
    failed: counts.failed,
  });
  if (counts.failed > 0) {
    (deps.errlog || deps.log)(TAG_RECORD_RISK_AREAS, "some risk areas did not land", {
      failed: counts.failed,
    });
  }
}
