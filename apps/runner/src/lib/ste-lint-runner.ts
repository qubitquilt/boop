// STE polisher loop runner.
//
// Drives the dedicated STE polisher agent in an adaptive
// loop. The loop runs until one of these conditions:
//
//   1. The drift count drops to or below the threshold.
//   2. Two consecutive *successful* iterations return the same
//      drift count (no improvement plateau). BOOP-72: in the
//      small-drift regime (best drift ≤ 2) ONE
//      no-improvement iteration ends the loop — the canon#5
//      run burned both small-drift iterations shipping an
//      unchanged draft. The regime reads the BEST draft seen so
//      far, re-evaluated on every iteration — not the initial
//      drift — so a loop that starts above the band and reaches
//      it stops there, and a later draft regressing out of the
//      band does not extend the loop past a best already
//      inside it.
//   3. Two consecutive iterations fail (SDK abort, timeout,
//      parse error — the consecutive-failure stop below).
//   4. The polisher explicitly signals no improvement.
//   5. The iteration budget (steMaxIterations) is exhausted.
//
// On every iteration the runner keeps the best draft seen so
// far (lowest drift count) — when the budget runs out the
// runner falls back to that, not to the last draft the
// polisher produced. When every iteration fails (SDK abort,
// timeout, parse error) the runner still returns the input
// review unchanged with the failure recorded in telemetry —
// a partial-failure run is more useful than no review at all.
//
// The polisher is best-effort. When the loop stops for any
// reason (threshold, plateau, no-improvement marker, repeated
// failures, budget) the runner returns the best draft seen —
// a partially polished review is more useful than a failure.
//
// Failed iterations (parse error, SDK abort, timeout) do not
// count toward the plateau counter — a model call that died
// before returning is not "the polisher tried and the prose
// didn't improve" — but they DO count toward a separate
// consecutive-failure stop. Two consecutive failed iterations
// stop the loop early: the 2026-09-04 review-all batch saw 46
// aborted polisher calls across 12 runs, 7 of which burned the
// full budget for zero improvement (minimax-m3 consistently
// timed out at the per-call cap). The owner's policy: stop and
// ship the unpolished draft rather than spend the budget on a
// model that is not returning parseable output. A single
// failure still retries (1 failure < 2), so one transient
// OpenRouter blip never shortens the loop; that preserves the
// boop-214-v2-10 fix's intent while capping the worst case.
//
// The polisher is single-shot (no agent tools). The loop is
// bounded, deterministic, and emits audit telemetry
// (iterations + final drift) the dashboard's STE polish
// panel can graph.

import {
  callOpenRouter,
  extractAssistantText,
  stripOpenRouterPrefix,
} from "./openrouter.ts";
import { parseReviewOutput } from "./openrouter/parser.ts";
import { countDrift as countHardDrift, lintReview } from "./ste-lint.ts";
import { STE_POLISHER_FILE, STE_POLISHER_TIMEOUT_MS } from "./config.ts";
import { DECISION_RETRY_BUDGET_MS } from "./decisions/client.ts";
import { isDecisionEnabled } from "./decisions/policy.ts";
import { stripFrontmatter } from "./prompt_parts.ts";
import { readWithRetry } from "./openrouter/read.ts";
import { buildPolisherPrompt } from "./ste-lint-agent.ts";
import { pickModel, pickTemperature } from "./agents_config.ts";
import { hasSameClaims } from "./decisions/new.ts";
import type { Ctx, Deps, Review } from "../types.ts";

export const POLISHER_NO_IMPROVEMENT_MARKER =
  "# ste-polisher: no improvement available on this iteration";

// Consecutive failed iterations (SDK abort, timeout, parse
// error) after which the loop stops early and ships the best
// draft seen. See the module header: the 2026-09-04 review-all
// batch showed the full-budget retry burning 5 minutes per run
// on a model that never returned parseable output.
export const POLISHER_MAX_CONSECUTIVE_FAILURES = 2;

// BOOP-66: small-drift budget. When the draft starts at ≤ 2
// violations the loop gets 2 iterations, not ctx.steMaxIterations.
// The 2026-09-09 higharc/canon#1 run spent 4 polisher calls (one a
// full 60s timeout) to end at the same drift it started with —
// for a one-surface rewrite, two attempts is the useful signal;
// beyond that the model is rewriting the same prose.
export const POLISHER_SMALL_DRIFT = 2;
export const POLISHER_SMALL_DRIFT_MAX_ITERATIONS = 2;

/**
 * BOOP-455: how many attempts the loop may make on a draft that
 * starts at driftCount violations. A near-clean draft (≤
 * POLISHER_SMALL_DRIFT) gets at most POLISHER_SMALL_DRIFT_MAX_ITERATIONS
 * attempts; every other draft gets the operator's steMaxIterations.
 *
 * The budget gate that skips the loop reads the same number, so it
 * compares the remaining wall clock against the loop's OWN worst
 * case: a draft the loop would finish in two minutes is not skipped
 * because a five-iteration budget exists. An unknown drift count (no
 * mechanical report yet) falls back to the full budget — the
 * conservative bound.
 */
export function polisherIterationBudget(
  steMaxIterations: number,
  driftCount: number | undefined,
): number {
  const maxIterations = Math.max(1, steMaxIterations);
  if (driftCount === undefined) return maxIterations;
  return driftCount <= POLISHER_SMALL_DRIFT
    ? Math.min(POLISHER_SMALL_DRIFT_MAX_ITERATIONS, maxIterations)
    : maxIterations;
}

/**
 * BOOP-455: the worst-case wall clock of ONE polish attempt — the
 * polisher call, plus the decision call that follows every
 * successful rewrite when the meaning check is armed.
 *
 * The gate that skips the loop compares the remaining wall clock
 * against attempts × this. Leaving the meaning check out
 * under-counts each attempt by its decision budget, and the loop
 * then overruns the time the gate reserved for narration and the
 * summary POST — the thing the gate exists to prevent.
 *
 * The enablement check is the one hasSameClaims makes, so the gate
 * and the loop cannot disagree about whether the check runs.
 */
export function stePolisherAttemptMs(
  env: Record<string, string | undefined> | undefined,
): number {
  const meaningMs = isDecisionEnabled("ste_meaning", env ?? {})
    ? DECISION_RETRY_BUDGET_MS
    : 0;
  return STE_POLISHER_TIMEOUT_MS + meaningMs;
}

export type SteLintRunResult = {
  // The best review seen across the loop. Always populated
  // when the loop ran at least once; when the loop skipped
  // (already under threshold) the runner passes through the
  // input review untouched.
  review: Review;
  // Iteration count (0 when the loop skipped).
  iterations: number;
  // Drift count of the best review.
  finalDrift: number;
  // Iteration telemetry, one entry per call. Empty when the
  // loop skipped.
  telemetry: SteLintIteration[];
};

export type SteLintIteration = {
  iteration: number;
  driftBefore: number;
  driftAfter: number;
  // True when the polisher explicitly signalled no improvement.
  noImprovement: boolean;
  // True when the polisher's output failed parseReviewOutput;
  // the runner keeps the prior draft and counts the iteration
  // against the budget.
  parseFailed: boolean;
};

// countDrift returns the total violation count across all
// surfaces of a review. The mechanical linter's per-surface
// reports are flattened into a single number so the loop's
// "below threshold" check is one comparison.
function countDrift(review: Review): number {
  // Hard rules only. Advisory tells are listed for the polisher but
  // never move the threshold, so a style opinion cannot spend an
  // iteration or trip the small-drift band.
  return countHardDrift(lintReview(review));
}

async function loadPolisherSystem(
  ctx: Ctx,
  deps: Deps,
): Promise<string> {
  const cfgSrc = deps.paths?.configSrc || ctx.configSrc || "/home/runner/.config/runner";
  const path = `${cfgSrc}/skills/boop/${STE_POLISHER_FILE}`;
  const rtk = deps.rtk;
  const reader: (p: string) => Promise<string> = rtk && typeof rtk.readFile === "function"
    ? async (p: string) => rtk.readFile(p, "utf8")
    : async (p: string) => {
        const data = await deps.fs.readFile(p, "utf8");
        return typeof data === "string" ? data : data.toString("utf8");
      };
  const attempts = deps.retries?.lens ?? 5;
  const body = await readWithRetry(path, reader, {
    attempts,
    onRetry: (n, err) =>
      deps.log?.("ste-polisher", `system prompt read attempt ${n} failed`, {
        err: String(err instanceof Error ? err.message : err),
      }),
  });
  return stripFrontmatter(body || "").trim();
}

// renderDraft serializes a Review into the structured block
// shape the runner parses. The polisher operates on text —
// the system hands it text in, expects text out. The runner
// renders text in, captures text out, then re-parses to
// produce the next Review.
function renderDraft(review: Review): string {
  const lines: string[] = [];
  lines.push("=== SUMMARY ===");
  lines.push(review.summary || "");
  lines.push("");
  lines.push("=== INLINE COMMENTS ===");
  for (const c of review.inlineComments || []) {
    if (!c) continue;
    lines.push(`${c.path}:${c.line}: ${c.body}`);
  }
  lines.push("");
  lines.push("=== CONFIDENCE ===");
  lines.push(review.confidence || "medium");
  lines.push("");
  lines.push("=== END ===");
  return lines.join("\n");
}

// callPolisher invokes the OpenRouter SDK once with the
// polisher prompt. The polisher is a single-shot model call
// (no tools, no agent loop); the iteration loop is in the
// runner, not the SDK.
//
// timeoutMs is passed explicitly so the polisher cannot
// inherit the 25-min RUNNER_CALL_TIMEOUT_MS. Worst-case wall
// time for the loop is bounded by stePolisherWorstCaseMs
// (config.ts) over the cost of one attempt — this call plus, when
// the meaning check is armed, the decision call that follows every
// successful rewrite. That keeps the polisher inside the Job's
// 30-min activeDeadlineSeconds even on pathological OpenRouter
// latency.
async function callPolisher(
  prompt: string,
  system: string,
  ctx: Ctx,
  deps: Deps,
): Promise<{ text: string; usage: unknown; model: string; durationMs: number }> {
  const callOpenRouterFn = deps.callOpenRouter || callOpenRouter;
  const model = (ctx.agentSettings ? pickModel(ctx.agentSettings, "ste_polisher", ctx) : null)
    || stripOpenRouterPrefix(ctx.openrouterModel);
  if (!model) {
    throw new Error("ste-polisher: OPENROUTER_MODEL is unset or empty");
  }
  const polisherTemperature = ctx.agentSettings
    ? pickTemperature(ctx.agentSettings, "ste_polisher")
    : null;
  const startedAt = Date.now();
  const result = await callOpenRouterFn(prompt, {
    ...deps,
    model,
    stage: "ste-polisher",
    system,
    tools: undefined,
    stepCap: 1,
    timeoutMs: STE_POLISHER_TIMEOUT_MS,
    // Prose rewrite, not analysis. Default reasoning effort
    // made reasoning models burn the 60s budget on thinking —
    // the 2026-09-04 batch saw 46 aborted polisher calls, and
    // the 2026-09-08 local run aborted twice at 60s before the
    // loop gave up with drift unpolished. Low effort keeps the
    // rewrite inside the per-iteration timeout.
    reasoning: { effort: "low", exclude: true },
    ...(typeof polisherTemperature === "number" ? { temperature: polisherTemperature } : {}),
  });
  return {
    text: result.text,
    usage: result.usage,
    model: result.model,
    durationMs: result.durationMs ?? Date.now() - startedAt,
  };
}

// runSteLint drives the adaptive loop. The input review is
// the narrator's draft. The function returns the best review
// the loop produced plus audit telemetry.
//
// The runner is the single owner of the threshold and the
// iteration budget — the polisher agent is stateless across
// calls. State (best draft so far, drift history) lives in
// the local closure; on retry from a sub-stage resume the
// loop starts fresh from the latest state.review because the
// mechanical stage's report is re-derived every time.
//
// When ctx.steLintEnabled is false the function returns the
// input review unchanged with iterations=0. Tests inject
// overrides via deps.callOpenRouter to drive the loop with
// canned responses.
export async function runSteLint(
  review: Review,
  ctx: Ctx,
  deps: Deps,
): Promise<SteLintRunResult> {
  if (!ctx.steLintEnabled) {
    const drift = countDrift(review);
    return {
      review,
      iterations: 0,
      finalDrift: drift,
      telemetry: [],
    };
  }

  let systemPrompt = "";
  try {
    systemPrompt = await loadPolisherSystem(ctx, deps);
  } catch (err) {
    deps.log?.("ste-polisher", "system prompt unreadable; skipping polisher", {
      err: String(err instanceof Error ? err.message : err),
    });
    const drift = countDrift(review);
    return {
      review,
      iterations: 0,
      finalDrift: drift,
      telemetry: [],
    };
  }

  const threshold = ctx.steMaxDrift;

  let current = review;
  let bestReview = review;
  let bestDrift = countDrift(review);
  // BOOP-66: the loop budget. Small-drift drafts (≤ 2 violations)
  // get at most POLISHER_SMALL_DRIFT_MAX_ITERATIONS attempts —
  // see the constant's comment for the measured evidence. Normal
  // drift keeps the operator's steMaxIterations. The budget gate
  // that skips this loop reads the same number
  // (polisherIterationBudget), so the gate and the loop cannot
  // disagree about how long this draft's polish may run.
  const loopBudget = polisherIterationBudget(ctx.steMaxIterations, bestDrift);
  // BOOP-72: in the small-drift regime (≤ 2 violations) one
  // no-improvement iteration is already the strongest signal the
  // model cannot fix the draft (the canon#5 run burned both
  // small-drift iterations on a one-violation draft, drift
  // untouched), so the first driftAfter >= driftBefore iteration
  // ends the loop instead of the second. The regime is read from
  // the CURRENT draft on every iteration — a loop can start above
  // the band and reach it — see the plateau rule below.
  let plateau = 0;
  let consecutiveFailures = 0;
  const iterations: SteLintIteration[] = [];

  // Skip the loop entirely when the draft is already under
  // the threshold. The mechanical stage records the report;
  // the polisher stage is a no-op.
  if (bestDrift <= threshold) {
    deps.log?.("ste-polisher", "draft already under threshold; skipping loop", {
      drift: bestDrift,
      threshold,
    });
    return {
      review: bestReview,
      iterations: 0,
      finalDrift: bestDrift,
      telemetry: [],
    };
  }

  for (let i = 1; i <= loopBudget; i++) {
    // Use the same surface prefix the mechanical stage uses
    // ("narrate") so a finding at "narrate.summary" stays
    // pinned to the same label across the run log + the
    // dashboard. The prefix is cosmetic — it does not
    // affect the drift count or the polisher's rewrite
    // contract — but operators grep logs by it.
    const report = lintReview(current, "narrate");
    const draft = renderDraft(current);
    const prompt = buildPolisherPrompt({
      draft,
      report,
      threshold,
    });
    const before = countDrift(current);
    let noImprovement = false;
    let parseFailed = false;
    let next: Review | null = null;

    try {
      const result = await callPolisher(prompt, systemPrompt, ctx, deps);
      const text = result.text || "";
      const marker = text.includes(POLISHER_NO_IMPROVEMENT_MARKER);
      if (marker) {
        noImprovement = true;
      }
      // Re-parse through parseReviewOutput. A malformed
      // response keeps the prior draft — the runner counts
      // the iteration against the budget but does not replace
      // bestReview with a worse or broken version.
      const cleaned = text.split(POLISHER_NO_IMPROVEMENT_MARKER)[0] || "";
      const parsed = parseReviewOutput(cleaned);
      if (parsed.parseError) {
        parseFailed = true;
        deps.log?.("ste-polisher", "polisher output failed parse; keeping prior", {
          iteration: i,
          reason: parsed.parseError,
        });
      } else {
        next = {
          ...parsed,
          // Preserve the input telemetry if any; the polisher
          // does not stamp its own (the call-side captures it
          // for the dashboard).
          telemetry: current.telemetry,
        };
      }
    } catch (err) {
      parseFailed = true;
      deps.log?.("ste-polisher", "polisher SDK call failed", {
        iteration: i,
        err: String(err instanceof Error ? err.message : err),
      });
    }

    // BOOP-94 decision 4: meaning drift. A draft can score fewer lint
    // violations and quietly stop making the claims it started
    // with — the real risk of a text-rewriting polisher, and
    // nothing checked it. A failing meaning check keeps the PRIOR
    // draft, the same contract the parse-failure path uses, and
    // the iteration still counts against the budget.
    if (next && !parseFailed) {
      // Compared against the arm, never negated: "unknown" is not
      // drift, and a decision that never ran must not discard a
      // draft the model said nothing about.
      const meaning = await hasSameClaims(
        current.summary,
        next.summary,
        ctx,
        deps,
      );
      if (meaning === "drifted") {
        parseFailed = true;
        deps.log?.("ste-polisher", "meaning drift; keeping prior draft", {
          iteration: i,
        });
        next = null;
      }
    }

    const after = next ? countDrift(next) : before;
    iterations.push({
      iteration: i,
      driftBefore: before,
      driftAfter: after,
      noImprovement,
      parseFailed,
    });

    // Consecutive-failure stop. A parse failure and an SDK
    // throw both mean "the polisher returned nothing usable";
    // two in a row means the model is not producing usable
    // output for this run, so further iterations only burn
    // the budget. Stop and ship the best draft seen (the
    // input review when nothing improved). One failure still
    // retries — see the module header for the policy and the
    // evidence behind it.
    if (parseFailed) {
      consecutiveFailures += 1;
    } else {
      consecutiveFailures = 0;
    }
    if (consecutiveFailures >= POLISHER_MAX_CONSECUTIVE_FAILURES) {
      deps.log?.("ste-polisher", "polisher failing repeatedly; stopping loop", {
        iteration: i,
        consecutiveFailures,
        drift: bestDrift,
      });
      break;
    }

    if (next && after < bestDrift) {
      // Strict `<` so the FIRST iteration to reach bestDrift
      // wins any later tie. Drift count is an integer count of
      // mechanical violations, so equal-drift ties are common
      // (the polisher rewrites a sentence, fixes one violation,
      // then a later rewrite fixes zero more — drift stays put
      // for one or more iterations before the next win). When
      // that happens the runner keeps the earlier "best" rather
      // than the latest rewrite, on the grounds that an earlier
      // pass through the loop is also a closer-to-input draft
      // and the polisher's prose does not improve by iterating
      // on an already-clean surface.
      bestReview = next;
      bestDrift = after;
    }
    if (next && !parseFailed) {
      current = next;
    }

    if (bestDrift <= threshold) {
      deps.log?.("ste-polisher", "reached threshold", {
        iteration: i,
        drift: bestDrift,
        threshold,
      });
      break;
    }
    // Plateau logic. Only count a plateau on iterations
    // that actually returned a non-failed draft — a model
    // call that aborted or failed to parse did not produce
    // a "did not improve" signal, it produced no signal at
    // all. The boop-214-v2-10 incident: every polisher call
    // aborted; under the pre-fix rule the loop exited after
    // 2 iterations on a phantom plateau. Failed iterations
    // are handled separately now — see the
    // consecutive-failure stop above.
    if (next && !parseFailed && after >= before) {
      plateau += 1;
    } else if (next && !parseFailed && after < before) {
      plateau = 0;
    }
    // BOOP-72: small-drift drafts stop on the FIRST
    // no-improvement iteration; normal-drift runs keep the
    // two-consecutive-iteration plateau. A parse failure
    // never counts as no-improvement (one transient failure
    // still retries — see the consecutive-failure stop).
    //
    // The band is re-evaluated on every iteration, not decided
    // once on the initial drift, and it is read off the BEST
    // draft so far. A draft can START above the band and reach
    // it: the 2026-10-21 local run began at 9 violations,
    // dropped to 1 on the first iteration, then sat at 1 for
    // three more — two of which were 60s timeouts that
    // produced nothing. A draft sitting at 1 violation is in
    // exactly the situation BOOP-72 measured (the canon#5 run
    // burned both small-drift iterations on a one-violation
    // draft, drift untouched), so one no-improvement iteration
    // ends the loop there too. Deciding the regime once left
    // that case paying the full budget for zero improvement.
    //
    // `after` would read the LATEST draft instead, and a later
    // draft can regress: best at 1, the polisher returns 3,
    // and the loop would pay one more call from a draft already
    // inside the band.
    const plateauStop = plateau >= (bestDrift <= POLISHER_SMALL_DRIFT ? 1 : 2);
    if (plateauStop || noImprovement) {
      deps.log?.("ste-polisher", "no improvement; stopping loop", {
        iteration: i,
        drift: bestDrift,
        plateau,
        noImprovement,
        smallDrift: bestDrift <= POLISHER_SMALL_DRIFT,
      });
      break;
    }
  }

  return {
    review: bestReview,
    iterations: iterations.length,
    finalDrift: bestDrift,
    telemetry: iterations,
  };
}