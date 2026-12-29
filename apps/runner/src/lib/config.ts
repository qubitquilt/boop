import type { ProviderPreferences } from "../types.ts";
import { parseFeatureFlags } from "./flags.ts";
import { parseStackPlan } from "./stack_plan.ts";
import { parseStackAncestorDelta, parseStackVector } from "./stack_vector.ts";
import { isReviewDepth } from "./review_depth.ts";

// Path constants, defaults, and `loadConfig` for the runner.
//
// The config object is the single source of truth threaded through
// every step of the pipeline. Pure functions (assertSafeRef, etc.)
// don't read it; side-effecting ones (cloneRepo, postStatus) accept it
// as their first arg.
//
// Why env-as-arg, not read-at-module-load: the runner's tests used to
// be unable to vary inputs without polluting `process.env`, and the
// pipeline's modules all reached into module-level state on every
// call. By making loadConfig a pure function over `env`, every later
// step is independently testable with a fixture ctx.

// --- paths ---------------------------------------------------------------

// QUB-<next> Option A local-run support: production runs on a
// K8s Job that mounts the cloned repo at /work/repo and the
// runner-config ConfigMap at /home/runner/.config/runner.
// Both paths are sealed on macOS workstations, so the runner
// accepts BOOP_REPO_DIR / BOOP_CONFIG_SRC env overrides for
// local dev. Defaults preserve the production contract.
//
// repoDir / configSrc flow through loadConfig like every other
// config field (they no longer read process.env at module load,
// so tests vary them via the env fixture the same way they vary
// PR_OWNER).
// Default secret mount paths. Overridable via env for tests and for
// future relocations; the receiver's Job template currently mounts at
// these locations.
export const DEFAULT_GITHUB_TOKEN_PATH = "/secrets/github-token";
export const DEFAULT_OPENROUTER_KEY_PATH = "/secrets/openrouter-api-key";

// BOOP-533: the definition delivery contract. The receiver passes the
// digest as BOOP_WORKFLOW_DIGEST and mounts the bytes at a fixed,
// read-only path. The path is overridable for local runs and tests,
// the same way repoDir and configSrc are; production never sets it.
export const DEFAULT_WORKFLOW_DEFINITION_PATH =
  "/home/runner/.config/runner/workflow.yaml";

// Hard ceiling on the OpenRouter SDK call. The Job has a 30-min
// activeDeadlineSeconds; keep some headroom for the post-review work.
// The constant name is preserved (it predates the SDK cutover) so
// dashboards, dashboards-side tests, and receivers that key off the
// 25-min budget don't have to update.
//
// The default is now the runner's worst-case per-call ceiling.
// Operators who want a smaller budget (or a larger one) can
// override via BOOP_RUNNER_CALL_TIMEOUT_MS. The receiver-side
// Job spec still sets activeDeadlineSeconds = 30min so the
// absolute wall time is bounded regardless of this knob.
//
// Back-compat alias. The orchestrator and SDK wrapper import
// `RUNNER_CALL_TIMEOUT_MS` directly. Keep that name live so
// callers don't have to update.
export const RUNNER_CALL_TIMEOUT_MS = 25 * 60 * 1000;
export const DEFAULT_RUNNER_CALL_TIMEOUT_MS = RUNNER_CALL_TIMEOUT_MS;

// Default STEP_CAP. The OpenCode session loop uses
// the step cap as the agent-loop bound (lib/llm/call.ts): a model that
// doesn't reach a final response after STEP_CAP tool turns
// gets the response cut off. 25 is generous — pre-fix the
// default was 10, which truncated agents that wanted to
// read 4-5 files + run a couple of git commands. Override
// via BOOP_STEP_CAP if a particular model chews through
// tool calls.
export const DEFAULT_STEP_CAP = 25;

// Per-call timeouts for the multi-expert dispatch. The expert
// pool runs through a bounded pool (see
// DEFAULT_EXPERT_CONCURRENCY), so the wall time of one wave is
// bounded by the slowest expert in it. 15 min is generous —
// pre-fix the value was 5 min, which made complex reviews with
// lots of file reads + git diffs hit the timeout on the slow
// model. Override via BOOP_EXPERT_TIMEOUT_MS.
export const DEFAULT_EXPERT_TIMEOUT_MS = 15 * 60 * 1000;

// How many experts the dispatch runs at the same time.
//
// The dispatch ran one expert at a time after the 2026-08-29
// boop-214 incident: OpenRouter rejected parallel expert
// dispatches with 402 in_flight_budget_exhausted (2 experts ×
// 65k max_tokens request against a 31k budget). The bound is
// what makes parallelism survivable — the account's in-flight
// budget, not the model, is what the incident exhausted — so
// the bound stays and the wall time goes back to "the slowest
// expert" instead of "the sum of the experts".
//
// 1 is the old sequential run. Operators set
// BOOP_EXPERT_CONCURRENCY to trade the account's in-flight
// budget for the wall time.
export const DEFAULT_EXPERT_CONCURRENCY = 3;

/**
 * BOOP_EXPERT_CONCURRENCY: how many experts are in flight at
 * once during the dispatch. A missing or unusable value falls
 * back to the default; the value is floored at 1 so the
 * sequential run stays reachable.
 */
export function expertConcurrencyFromEnv(
  env: Record<string, string | undefined> | undefined,
): number {
  const raw = env?.BOOP_EXPERT_CONCURRENCY;
  if (raw === undefined || raw === null || raw.trim() === "") {
    return DEFAULT_EXPERT_CONCURRENCY;
  }
  // A whole number only. A fractional value would silently
  // truncate, and a value below 1 would leave the dispatch with
  // no experts at all — both fall back to the default.
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1) return DEFAULT_EXPERT_CONCURRENCY;
  return n;
}

// Walkthrough timeout. The walkthrough uses the agent tool set
// when tools are enabled (run_command + read_file + git_diff).
// Pre-fix 3 min was tight for any meaningful tool use; bumped
// to 10 min. Override via BOOP_WALKTHROUGH_TIMEOUT_MS.
export const DEFAULT_WALKTHROUGH_TIMEOUT_MS = 10 * 60 * 1000;

// The narrator no longer inlines a fixed lens list. In
// multi-skill mode it loads ONLY the dispatched skills'
// markdown (via ctx.dispatchedSkills, set by the narrate
// sub-stage from state.lensTelemetry) — a 30-skill catalog
// inlined wholesale would balloon the narrator prompt by
// ~40KB of checklists that never ran (the 2026-09-08 local
// run: 7 lens files for a 2-skill panel, 51k tokens_in against
// a 22.8k estimate).
export const REVIEW_SKILLS_DIR = "review" as const;

// STE polisher file. Loaded by the ste-lint-agent module and used as
// the system prompt for the dedicated STE polisher LLM call. Not a
// review skill — the polisher is a separate agent with a separate
// context.
export const STE_POLISHER_FILE = "agents/ste-polisher.md" as const;

// BOOP-299: where the repo-learnings document is seeded for a run.
// Lives with the other path constants rather than in lib/learnings.ts
// so a default string does not drag a feature module into
// loadConfig's import graph.
//
// Deliberately NOT under repoDir: the document is a BoopPr artifact,
// not part of the PR. A file inside the clone would show up in the
// diff and be reachable by the auto-fixer's commit.
export const LEARNINGS_DEFAULT_FILE = "/work/.boop/learnings.md";

// BOOP-95: the retrospective rubric. Loaded the same way — read from the
// runner-config ConfigMap mount (BOOP-104 wires the mount) — and used as the
// system prompt for all three retro passes. Not a review skill and not
// dispatchable, exactly like the polisher: it must not reach
// skill_index.gen.ts or the 30-skill catalog.
export const RETRO_RUBRIC_FILE = "agents/retro.md" as const;

// BOOP-160: the auto-fixer agent. Same loading shape as the polisher
// and the rubric — a ConfigMap key the jobbuilder's hand-written
// prefix mounts, read at runtime from configSrc.
export const AUTO_FIXER_FILE = "agents/auto-fixer.md" as const;

// Defaults for the STE polish loop. The runner exposes both knobs as
// env vars so an operator can tighten or relax the polisher without a
// code change. Tests override via the Ctx fields on Deps / loadConfig.
//
// The iteration budget is 3, not 5. Each iteration costs a polisher
// call and a decision call, and the loop keeps the best draft it
// saw — so a budget of 5 mostly bought timeouts on a draft that had
// already stopped improving (the 2026-09-04 batch saw 46 aborted
// polisher calls across 12 runs). 3 is enough for a draft that is
// actually converging, and an operator who wants more raises
// BOOP_STE_MAX_ITERATIONS.
export const DEFAULT_STE_MAX_DRIFT = 0;
export const DEFAULT_STE_MAX_ITERATIONS = 3;

// BOOP-157: the auto-fix wave's budget slice. The fix stage is the
// Job's tail, so its wall clock is bounded by its own knobs, not by
// inflating the review ceiling: BOOP_AUTOFIX_DEADLINE_MS bounds the
// whole edit → run tests → read failures loop; MAX_ITERATIONS bounds
// the agent calls; MAX_FILES / MAX_LINES bound the diff the runner
// will commit (BOOP-158's enforceDiffBounds reads the last two). The
// deadline is advisory against the tenant's
// runner_resources.active_deadline_seconds — a longer slice holds
// the repo Lease longer (BOOP-16), which docs/operations.md
// documents.
export const DEFAULT_AUTOFIX_DEADLINE_MS = 1_200_000; // 20 min
export const DEFAULT_AUTOFIX_MAX_ITERATIONS = 4;
export const DEFAULT_AUTOFIX_MAX_FILES = 10;
export const DEFAULT_AUTOFIX_MAX_LINES = 200;

// BOOP-157: the posting headroom the boot budget assumes after the
// review + fix slice (status PATCHes, summary, inlines, the fix
// summary comment).
export const AUTOFIX_POSTING_HEADROOM_MS = 5 * 60 * 1000;

/**
 * BOOP-157: the worst-case wall clock the boot log prints — review
 * ceiling + fixer slice + posting headroom. The caller checks it
 * against the tenant's runner_resources.active_deadline_seconds;
 * the Job deadline itself is not visible to the runner process.
 */
export function autoFixWorstCaseMs(
  autofixDeadlineMs: number,
  reviewCeilingMs: number = RUNNER_CALL_TIMEOUT_MS,
): number {
  return reviewCeilingMs + autofixDeadlineMs + AUTOFIX_POSTING_HEADROOM_MS;
}

// Per-iteration timeout for the STE polisher. The polisher is
// single-shot (no tools, no agent loop) and writes prose, so
// 60s is generous for a normal call. The default
// RUNNER_CALL_TIMEOUT_MS is 25 min — letting the polisher inherit
// that would let 5 iterations × 25 min = 125 min blow past the
// Job's 30-min activeDeadlineSeconds. The polisher's outer
// loop is bounded by stePolisherWorstCaseMs (below), which
// keeps the worst-case wall time inside the Job budget.
export const STE_POLISHER_TIMEOUT_MS = 60 * 1000;

/**
 * BOOP-455: the polish loop's worst-case wall clock — N attempts at
 * the per-attempt cost, plus the final gate's one call.
 *
 * Two places need it and they must agree on what an attempt costs:
 * the boot diagnostic that prints the ceiling an operator checks
 * against the tenant's deadline (index.ts, over the full iteration
 * budget) and the budget gate that skips the loop when the remaining
 * wall clock is under it (steLintPolisherSubStage, over the attempts
 * THIS draft would actually make — polisherIterationBudget). The
 * per-attempt cost is stePolisherAttemptMs (ste-lint-runner.ts): the
 * polisher call plus, when the span check is armed, the decision
 * call that follows every successful rewrite.
 *
 * The final gate is not an attempt: the whole-draft meaning check
 * runs once, after the loop, on the draft the runner is about to
 * ship. Its cost is stePolisherFinalGateMs, and it is added here so
 * the reserve covers it too.
 */
export function stePolisherWorstCaseMs(
  iterations: number,
  attemptMs: number,
  finalGateMs: number = 0,
): number {
  return iterations * attemptMs + finalGateMs;
}

// Per-call max output tokens. The ResponsesRequest surfaces this
// as `max_tokens` (older spec) or `max_output_tokens` (newer spec);
// the SDK accepts both. The 2026-08-29 boop-214 incident cascade
// had OpenRouter returning 413 in_flight_budget_exhausted for a
// 65,536-token request against a ~31,227-token budget — the
// request shape was 2× what the account could afford. 100k is
// well above the typical review output (a polished summary is
// ~3-6k chars, an expert finding ~500-1500 chars) but stays
// inside the OpenRouter in-flight budget for the production
// account. Operators tighten via BOOP_MAX_OUTPUT_TOKENS for
// cost-sensitive setups or relax further when budget allows.
export const DEFAULT_MAX_OUTPUT_TOKENS = 100_000;

// BOOP-57: total retry window for `RequestOptions.retries`.
// The client SDK bounds its retry loop by elapsed time, not
// attempt count. 6 minutes is enough to ride out a transient
// 413 in_flight_budget_exhausted (OpenRouter has been seen to
// return retry-after: 120) without blowing the call's
// 25-min wall-clock ceiling. Operators tighten via
// BOOP_OPENROUTER_RETRY_WINDOW_MS. Setting to 0 disables
// retries entirely (`strategy: "none"`).
export const DEFAULT_OPENROUTER_RETRY_WINDOW_MS = 6 * 60 * 1000;

// BOOP-62: provider-routing defaults. Operators pin them
// without code changes by setting BOOP_OPENROUTER_*
// env vars on the Job. The runner forwards them on every
// callModel request as the `provider` field, where OpenRouter
// applies them at routing time. See
// https://openrouter.ai/docs/guides/routing/provider-selection.
//
// All four are optional and independent — an unset env var
// leaves the field absent on the request (OpenRouter uses its
// own default for that knob).
export const DEFAULT_OPENROUTER_MODEL_FALLBACKS: string[] = [];

// Meta-review challenge/refine loop knobs. The loop
// (challenge → apply verdicts → bounded re-pass) iterates at
// most DEFAULT_META_REVIEW_PASSES times. Fail-forward: the
// loop always exits with whatever findings survived — a
// disputed finding is capped, never blocks the post.
// Disable the validator LLM call via BOOP_VALIDATE_ENABLED=0.
export const DEFAULT_META_REVIEW_PASSES = 2;

// #1362: UTF-8 byte caps for PR_TITLE and PR_BODY. Aligned with the
// receiver's maxPRTitleBytes / maxPRBodyBytes in jobbuilder.go so
// local runs, bench runs, and production Jobs share one ceiling.
export const MAX_PR_TITLE_BYTES = 512;
export const MAX_PR_BODY_BYTES = 8192;

function capUtf8Bytes(
  value: string | undefined,
  maxBytes: number,
): string | undefined {
  if (!value) return undefined;
  const cleaned = value.includes("\0") ? value.replaceAll("\0", "") : value;
  if (!cleaned) return undefined;
  if (Buffer.byteLength(cleaned, "utf8") <= maxBytes) return cleaned;
  // Walk Unicode code points so truncation never splits a surrogate
  // pair or a multi-byte UTF-8 sequence.
  let bytes = 0;
  let end = 0;
  for (const ch of cleaned) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return cleaned.slice(0, end) || undefined;
}

// --- loadConfig ----------------------------------------------------------

// `env` is the parsed process.env (or a fixture). The returned object
// is plain data; downstream functions never reach back into env.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): {
  prOwner: string;
  prRepo: string;
  prNumber: string;
  prHeadSha: string;
  prBaseRef: string;
  previousHeadSha: string | null;
  prMetaDir?: string;
  prTitle?: string;
  prBody?: string;
  // #1364: parsed BOOP_STACK_PLAN_JSON (null for default-branch or non-stack PRs).
  stackPlan: import("./stack_plan.ts").StackPlan | null;
  // #1367: parsed BOOP_STACK_VECTOR_JSON (null for non-stacked PRs).
  stackVector: import("./stack_vector.ts").StackVector | null;
  // #1367: parsed BOOP_STACK_ANCESTOR_DELTA_JSON (null unless ancestor-triggered).
  stackAncestorDelta: import("./stack_vector.ts").StackAncestorDelta | null;
  repoDir: string;
  configSrc: string;
  githubTokenPath: string;
  /** The profile the run executes under (BOOP_PROFILE). Default `review`. */
  runnerProfile: string;
  openrouterKeyPath: string;
  statusCommentId: number | null;
  reactionCommentId: number | null;
  // BOOP-368 / BOOP-369: the retrigger target. Null means "resume".
  retriggerStage: string | null;
  retriggerScope: string | null;
  reviewNumber: number;
  botLogin: string | null;
  triggeredBy: string | null;
  skipSkill: boolean;
  // BOOP-44 D1: the receiver's resolved flag set. Parsed once
  // here so a malformed stamp is visible at config load rather
  // than silently varying mid-run. Empty = every flag off.
  featureFlags: import("./flags.ts").FeatureFlags;
  // BOOP-329: the deepest review depth the tenant's plan buys,
  // forwarded by the receiver as BOOP_REVIEW_MAX_DEPTH.
  //
  // An absent or unrecognized value resolves to base, the tight
  // end of the ladder — not to "no cap". A cap that could not be
  // read must tighten the review, not lift it: the receiver
  // resolves an unknown depth the same way, and a transient
  // tenant-lookup failure must not hand the run the deepest
  // review. The feature is behind a flag, so a receiver too old
  // to send the value never turns the flag on.
  reviewMaxDepth: import("./review_depth.ts").ReviewDepth;
  debug: boolean;
  home: string;
  cwd: string;
  localReview: boolean;
  // BOOP-465: the bench emission profile (BOOP_BENCH_EMISSION). Only
  // the exact value "full" activates the bench profile — the
  // every-finding narrator instruction and the merged-finding-pool
  // serializer. Unset or any other value, including "github" (the
  // comparison run's explicit old-shape value), is today's behavior.
  // Product review Jobs never carry this env; the bench adapter
  // resolves and sets it for its own child runs.
  benchEmission: string | null;
  dashboardUrl: string | null;
  dashboardToken: string | null;
  // Public tenant run-view URL (BOOP_RUN_URL); null = no link.
  runUrl: string | null;
  // Public tenant PR-view URL (BOOP_PR_URL); null = unlinked label.
  prUrl: string | null;
  // BOOP-307: repo-relative CI artifact path; null = no artifact.
  ciArtifactPath: string | null;
  jobName: string | null;
  parentRunId: string | null;
  openrouterModel: string | null;
  toolsEnabled: boolean;
  steLintEnabled: boolean;
  steMaxDrift: number;
  steMaxIterations: number;
  // BOOP-455: the review Job's activeDeadlineSeconds (BOOP_JOB_DEADLINE_SECS).
  // Zero/unset = no budget signal (local runs, an older receiver):
  // every stage runs. Positive = the wall clock the run must finish
  // inside; the workflow computes the remaining budget from it and
  // skips optional stages (adversary-traps, the STE polisher loop)
  // when it runs low. The receiver mirrors the deadline the Job
  // spec carries, so the runner never reads a stale copy of the
  // tenant/plan constants.
  jobDeadlineSecs: number;
  // BOOP-157: the auto-fix budget slice. The fix stage reads these
  // off ctx (never re-parsing env); 409's bounds and 411's loop are
  // the consumers.
  autofixDeadlineMs: number;
  autofixMaxIterations: number;
  autofixMaxFiles: number;
  autofixMaxLines: number;
  // Meta-review challenge/refine loop. validateEnabled gates
  // the validator LLM call (default on); metaReviewPasses
  // caps the challenge→refine iterations (default 2).
  validateEnabled: boolean;
  metaReviewPasses: number;
  // BOOP-90: the Decisions API (Jev) model pin. The module brake
  // and the per-decision switches live in policy.ts, which reads
  // `Deps.env` at the gate rather than a field here.
  decisionModel: string | null;
  // BOOP-533: the definition's content address and its mount path.
  // Both reach the loader through the resolved config so a Job reads
  // env once at boot. Null digest + no mounted bytes is the bundled
  // parity definition; either one alone is a refusal.
  workflowDigest: string | null;
  workflowDefinitionPath: string;
  // BOOP-15: when the receiver has provisioned a tenant
  // PVC for this repo (BOOP-14), tenantRepo is the
  // "(tenant_id, owner, name)" triple and repoMountPath is
  // the on-PVC subpath (e.g. "acme/alpha/boop"). The
  // runner uses the PVC as a working-tree cache: the
  // first review pays the clone cost (empty-PVC
  // fallback), every subsequent review pays only the
  // fetch + scoped LFS pull. Empty tenantRepo means the
  // legacy clone-only path (a single-tenant cluster
  // without BOOP-14 onboarded repos).
  tenantRepo: string | null;
  repoMountPath: string | null;
  // Per-call timeout overrides (Q1 2026 "let it fly"): the
  // defaults below are generous for production; operators
  // can tighten via the matching BOOP_*_TIMEOUT_MS env var.
  runnerCallTimeoutMs: number;
  expertTimeoutMs: number;
  // How many experts the dispatch runs at the same time. See
  // DEFAULT_EXPERT_CONCURRENCY: 1 is the sequential run, and
  // the default of 3 keeps the in-flight budget bounded the
  // way the boop-214 incident required.
  expertConcurrency: number;
  walkthroughTimeoutMs: number;
  stepCap: number;
  // Q3 2026 "let it fly harder": single per-call output-token
  // cap. One knob instead of per-role knobs — the
  // walkthrough / expert / narrator / STE polisher all sit
  // comfortably inside 100k today and the production budget
  // permits it. Tighten via BOOP_MAX_OUTPUT_TOKENS when the
  // in-flight budget shrinks.
  maxOutputTokens: number;
  // Retry budget for the callOpenRouter retry loop. Default
  // 3 (initial attempt + 3 retries = 4 attempts total). The
  // loop honours Retry-After from 413/429/5xx responses, so
  // most of these retries resolve in under a minute each.
  // BOOP-57: total retry window for `RequestOptions.retries`.
  // Default 6 min (DEFAULT_OPENROUTER_RETRY_WINDOW_MS) — enough
  // to ride out a transient 413 in_flight_budget_exhausted
  // without exceeding the 25-min call ceiling. Operators tighten
  // via BOOP_OPENROUTER_RETRY_WINDOW_MS; setting 0 disables
  // retries entirely (`strategy: "none"`).
  openrouterRetryWindowMs: number;
  // BOOP-62: model fallback list forwarded to the SDK
  // wrapper. Empty when the operator hasn't pinned a
  // chain via BOOP_OPENROUTER_MODEL_FALLBACKS.
  openrouterModelFallbacks: string[];
  // BOOP-62: provider-routing preferences forwarded to
  // the SDK wrapper. Null when every field is unset
  // (OpenRouter uses its own defaults in that case).
  openrouterProvider: ProviderPreferences | null;
  // BOOP-30: per-tenant config docs, delivered by the
  // receiver as inline Job env vars. Raw document strings —
  // the consumers (persona renderer, agents-config merge,
  // dispatch panel) parse + validate at their seam and log
  // a corrupt doc through errlog instead of failing the run.
  // Null when the env var is absent (the tenant has not
  // tuned anything; built-in defaults apply).
  personaJson: string | null;
  // BOOP-48: the persona bundle siblings. The addendum is
  // logged (never re-parsed for decisions); the slug is what
  // the Job-start log line shows.
  personaAddendumJson: string | null;
  personaSlug: string | null;
  // BOOP-49 D5: the resolved skill set. skillsJson carries
  // {tenant_id, plan, quota, skills:[...]} — the dispatch
  // menu the receiver resolved (tier-filtered + capped);
  // skillQuota is the tier ceiling; skillsTier mirrors the
  // plan. Null = no BOOP_SKILLS_JSON (the static catalog
  // applies — the pre-292 shape).
  skillsJson: string | null;
  skillQuota: string | null;
  skillsTier: string | null;
  // BOOP-1378: the resolved bundle set (packet set), capped by
  // the tier's packet ceiling. The runner uses this as its menu
  // and the plan picks packets from it.
  packetSetJson: string | null;
  // BOOP-49: the pr_type_experts table, threaded as
  // {"<pr-type>": ["skill", ...]}. The classifier's per-type
  // fallback pools become DB-driven (admin editable); null = no
  // BOOP_PR_TYPE_EXPERTS_JSON (the static map applies).
  prTypeExpertsJson: string | null;
  modelsJson: string | null;
  defaultSkillSetJson: string | null;
  customSkillsJson: string | null;
  // BOOP-299: where the repo's learnings document is seeded for
  // this run. Deliberately NOT inside repoDir — the document is a
  // BoopPr artifact, not part of the PR, and a file under the
  // clone would show up in the diff and be reachable by the
  // auto-fixer's commit. Overridable so a local run can put it
  // somewhere writable on a workstation.
  learningsFile: string;
  preloadedLearnings?: { body: string; revision: number } | null;
  preloadedMinedRules?: import("./mined_rules.ts").ApprovedMinedRule[];
  // BOOP-320: where a verification script is written. Empty means
  // the default: a sibling of the work tree, so the auto-fixer
  // never stages the script. Overridable so a local run can put it
  // somewhere writable on a workstation.
  verificationScratchDir: string;
  // BOOP-551: the isolated mode's paths. The shared git cache the
  // review borrows objects from, and the directory this review's
  // structural index lives in. Both absent in the shared mode. See
  // the receiver's repo_mode.go for the mode.
  tenantCacheDir: string | null;
  tokenadeDir: string | null;
  // Wave 1a build stamp: the runner image bakes BOOP_VERSION /
  // BOOP_COMMIT as ENV at build time (no receiver-set Job env). Local
  // runs without the stamp fall back to "dev" / "unknown".
  boopVersion: string;
  boopCommit: string;
} {
  const required = env.BOOP_INIT_MODE === "1"
    ? ["PR_OWNER", "PR_REPO", "PR_BASE_REF"]
    : env.BOOP_RETRO_MODE === "1"
      ? []
      : ["PR_OWNER", "PR_REPO", "PR_NUMBER", "PR_HEAD_SHA", "PR_BASE_REF"];
  for (const name of required) {
    if (!env[name]) {
      throw new Error(`missing required env var: ${name}`);
    }
  }
  // The runner holds no App credential (BOOP-564): the Job mounts a
  // per-Job narrowed installation token as a 0400 file and points
  // BOOP_GITHUB_TOKEN_PATH at it. A local `bun run review` sets no
  // pointer and gets the local (no-GitHub) run; production always
  // carries the pointer and fails loud at handshake otherwise.
  const localMode =
    env.BOOP_LOCAL_REVIEW === "1" || !env.BOOP_GITHUB_TOKEN_PATH;

  return {
    prOwner: env.PR_OWNER as string,
    prRepo: env.PR_REPO as string,
    prNumber: env.PR_NUMBER as string,
    prHeadSha: env.PR_HEAD_SHA as string,
    prBaseRef: env.PR_BASE_REF as string,
    previousHeadSha: env.PR_PREVIOUS_HEAD_SHA || null,
    // BOOP-PR-META: the per-PR meta dir above the head-SHA run
    // dir (grounding narrative + runs index). Local flow only —
    // unset in production K8s runs, where the pr-narrative
    // sub-stage degrades to a no-op.
    prMetaDir: env.BOOP_PR_META_DIR || undefined,
    // #1362: PR title/body carried on production review Jobs (from
    // the webhook payload or GitHub fetch) as well as local and bench
    // runs. Capped to match the receiver's Job-spec bounds.
    prTitle: capUtf8Bytes(env.PR_TITLE, MAX_PR_TITLE_BYTES),
    prBody: capUtf8Bytes(env.PR_BODY, MAX_PR_BODY_BYTES),
    // #1364: stacked-PR chain and bottom PR intent, parsed once at config load.
    stackPlan: parseStackPlan(env.BOOP_STACK_PLAN_JSON),
    // #1367: deterministic stack vector and optional ancestor-delta context.
    stackVector: parseStackVector(env.BOOP_STACK_VECTOR_JSON),
    stackAncestorDelta: parseStackAncestorDelta(env.BOOP_STACK_ANCESTOR_DELTA_JSON),
    // Local-run override (Option A): the clone mount and the
    // config mount are /work/repo and
    // /home/runner/.config/runner in production; the env
    // overrides unseal them on macOS workstations.
    repoDir: env.BOOP_REPO_DIR || "/work/repo",
    configSrc: env.BOOP_CONFIG_SRC || "/home/runner/.config/runner",
    githubTokenPath:
      env.BOOP_GITHUB_TOKEN_PATH || DEFAULT_GITHUB_TOKEN_PATH,
    runnerProfile: env.BOOP_PROFILE || "review",
    openrouterKeyPath:
      env.BOOP_OPENROUTER_API_KEY_PATH || DEFAULT_OPENROUTER_KEY_PATH,
    statusCommentId: parsePositiveInt(env.BOOP_STATUS_COMMENT_ID),
    reactionCommentId: parsePositiveInt(env.BOOP_REACTION_COMMENT_ID),
    reviewNumber: parsePositiveInt(env.BOOP_REVIEW_NUMBER) || 1,
    botLogin: env.BOOP_BOT_LOGIN || null,
    boopVersion: env.BOOP_VERSION || "dev",
    boopCommit: env.BOOP_COMMIT || "unknown",
    // QUB-99: GitHub login of the user who triggered an
    // issue_comment-based review. Forwarded by the receiver
    // from the issue_comment payload via BOOP_SENDER_LOGIN so
    // the runner can render the "Triggered by @user"
    // attribution on the initial status comment it creates on
    // its first postStatus call. Empty for pull_request-driven
    // runs.
    triggeredBy: env.BOOP_SENDER_LOGIN || null,
    skipSkill: env.BOOP_SKIP_SKILL === "1",
    // BOOP-44 D1: the receiver resolves the tenant's flags at
    // submit time and stamps them here as JSON. Parsed once at
    // config load (not per stage) so a malformed stamp cannot
    // vary mid-run. BOOP-108's graph briefing and BOOP-111's
    // history depth are the first consumers.
    featureFlags: parseFeatureFlags(env.BOOP_FEATURE_FLAGS_JSON),
    // BOOP-329: an unknown value tightens the review to base
    // rather than lifting the cap.
    reviewMaxDepth: isReviewDepth(env.BOOP_REVIEW_MAX_DEPTH)
      ? env.BOOP_REVIEW_MAX_DEPTH
      : "base",
    debug: !!env.BOOP_DEBUG,
    home: env.HOME || "/home/runner",
    cwd: env.CWD || "/app",
    // A local review simulates GitHub through a recording Octokit.
    // There is no PR status comment to create or advance, and no
    // trigger comment to react to.
    localReview: localMode,
    // BOOP-465: the bench emission profile. Only the exact "full"
    // activates the bench profile (see the return-type comment);
    // the bench adapter resolves the default and sets the variable
    // for its own child runs, so a product Job never sees it.
    benchEmission: env.BOOP_BENCH_EMISSION || null,
    // Dashboard data layer. Both must be set for the runner to
    // POST lifecycle + telemetry; if either is missing the
    // dashboard helpers are no-ops and the runner still posts the
    // review to GitHub (telemetry is simply not captured).
    dashboardUrl: env.BOOP_DASHBOARD_URL || null,
    dashboardToken: env.BOOP_DASHBOARD_TOKEN || null,
    runUrl: env.BOOP_RUN_URL || null,
    prUrl: env.BOOP_PR_URL || null,
    // BOOP-307: repo-relative CI artifact the review may read. Empty
    // is the normal case and a no-op; the runner never fetches a URL.
    ciArtifactPath: env.BOOP_CI_ARTIFACT_PATH || null,
    jobName: env.BOOP_JOB_NAME || null,
    // BOOP-15: tenantRepo + repoMountPath. Empty when
    // the receiver does not provision a tenant PVC (the
    // single-tenant / dev-cluster path). A present
    // tenantRepo switches cloneRepo to the cached
    // branch; repoMountPath is the on-PVC subpath the
    // runner `cd`s into before `git fetch`.
    tenantRepo: env.BOOP_TENANT_REPO || null,
    repoMountPath: env.BOOP_REPO_MOUNT_PATH || null,
    // BOOP-551: the isolated mode's paths. Both absent in the
    // shared-working-tree mode, where every review checks out into
    // the same directory.
    tenantCacheDir: env.BOOP_TENANT_CACHE_DIR || null,
    tokenadeDir: env.BOOP_TOKENADE_DIR || null,
    // QUB-110: parent-run id. Set by the receiver's
    // re-run jobbuilder when this Job is a re-run
    // of an earlier run. The runner uses it to
    // populate the prompt's PRIOR_RUN_CONTEXT block
    // so the model is aware a previous review exists
    // and should not re-flag issues already addressed.
    // Empty on the first review of a PR.
    parentRunId: env.BOOP_PARENT_RUN_ID || null,
    retriggerStage: env.BOOP_RETRIGGER_STAGE || null,
    retriggerScope: env.BOOP_RETRIGGER_SCOPE || null,
    // Model name forwarded to the OpenRouter SDK. OPENROUTER_MODEL
    // is the single source of the model name; the receiver
    // mints it per Job.
    openrouterModel: env.OPENROUTER_MODEL || null,
    // QUB-132: agent tool-set kill switch. The QUB-132 SDK
    // swap gave the reviewer a tool set (run_command, read_file,
    // git_diff) for the experts + narrator. Set
    // BOOP_TOOLS_ENABLED=0 to disable tools fleet-wide (the
    // narrator gets the QUB-130 "no tools available" prompt
    // variant and a no-tools SDK call). The walkthrough is
    // unaffected — it never had tools. Default `true` keeps
    // tool execution on for normal operations; this env var is
    // the operator's escape hatch when a tool-using prompt
    // regresses or a runner host can't safely execute
    // subprocesses.
    toolsEnabled: env.BOOP_TOOLS_ENABLED !== "0",
    // STE polisher loop controls. Default `enabled=true` so the
    // polished prose reaches the PR; operators flip the kill
    // switch via BOOP_STE_LINT_ENABLED=0 to bypass the polisher
    // entirely (mechanical lint still runs as drift telemetry).
    // BOOP_STE_MAX_DRIFT=0 is the strict default; relax it for
    // noisy models without code change.
    // BOOP_STE_MAX_ITERATIONS caps the adaptive loop (the loop
    // stops earlier on no-improvement, so a high cap is safe).
    steLintEnabled: env.BOOP_STE_LINT_ENABLED !== "0",
    steMaxDrift: parseNonNegativeInt(env.BOOP_STE_MAX_DRIFT, DEFAULT_STE_MAX_DRIFT),
    steMaxIterations: parsePositiveIntWithDefault(
      env.BOOP_STE_MAX_ITERATIONS,
      DEFAULT_STE_MAX_ITERATIONS,
    ),
    // BOOP-455: the Job's activeDeadlineSeconds, forwarded by the
    // receiver as BOOP_JOB_DEADLINE_SECS. Zero/unset = no budget
    // signal (local runs, an older receiver) — every stage runs.
    // Positive = the wall clock the run must finish inside; the
    // workflow computes the remaining budget from it and skips the
    // optional stages (adversary-traps, the STE polisher loop) when
    // it runs low. The receiver mirrors the deadline the Job spec
    // carries, so the runner never reads a stale copy of the
    // tenant/plan constants.
    jobDeadlineSecs: parsePositiveInt(env.BOOP_JOB_DEADLINE_SECS) ?? 0,
    // BOOP-157: the auto-fix budget slice. Unset → defaults; garbage
    // → defaults (the same parse helpers every other knob uses).
    autofixDeadlineMs: parsePositiveIntWithDefault(
      env.BOOP_AUTOFIX_DEADLINE_MS,
      DEFAULT_AUTOFIX_DEADLINE_MS,
    ),
    autofixMaxIterations: parsePositiveIntWithDefault(
      env.BOOP_AUTOFIX_MAX_ITERATIONS,
      DEFAULT_AUTOFIX_MAX_ITERATIONS,
    ),
    autofixMaxFiles: parsePositiveIntWithDefault(
      env.BOOP_AUTOFIX_MAX_FILES,
      DEFAULT_AUTOFIX_MAX_FILES,
    ),
    autofixMaxLines: parsePositiveIntWithDefault(
      env.BOOP_AUTOFIX_MAX_LINES,
      DEFAULT_AUTOFIX_MAX_LINES,
    ),
    // Meta-review challenge/refine loop. Default on + 2
    // passes: challenge the findings, apply verdicts, one
    // bounded refine re-pass, challenge again, then post
    // regardless (fail-forward). BOOP_VALIDATE_ENABLED=0
    // skips the validator LLM call entirely; the loop
    // collapses to the pre-loop single meta-review pass.
    validateEnabled: env.BOOP_VALIDATE_ENABLED !== "0",
    metaReviewPasses: Math.max(
      1,
      parseNonNegativeInt(
        env.BOOP_META_REVIEW_PASSES,
        DEFAULT_META_REVIEW_PASSES,
      ),
    ),
    // BOOP-90: the Decisions API (Jev) model pin. The module-wide
    // brake (BOOP_DECISIONS_ENABLED) and the per-decision switches
    // and thresholds are NOT parsed here: policy.ts reads
    // `Deps.env` at the gate, so the env map stays the single
    // source of truth and a new decision needs no field on Ctx.
    // Sibling knobs (BOOP_VALIDATE_ENABLED, BOOP_STE_LINT_ENABLED)
    // reach the runner as Job-template env rather than through the
    // receiver's reviewJobEnvVars, so no receiver change is needed
    // for these either.
    decisionModel: env.BOOP_DECISION_MODEL || null,
    workflowDigest: env.BOOP_WORKFLOW_DIGEST || null,
    workflowDefinitionPath:
      env.BOOP_WORKFLOW_DEFINITION_PATH || DEFAULT_WORKFLOW_DEFINITION_PATH,
    // Per-call timeouts. Defaults are generous (Q1 2026
    // "let it fly"); operators tighten via BOOP_*_TIMEOUT_MS.
    // The parsePositiveInt-with-default helper caps at 1
    // floor; we floor at 1_000 ms so a fat-fingered value
    // doesn't silently kill the run with a 0 ms timeout.
    runnerCallTimeoutMs: parsePositiveIntWithDefault(
      env.BOOP_RUNNER_CALL_TIMEOUT_MS,
      RUNNER_CALL_TIMEOUT_MS,
    ),
    expertTimeoutMs: parsePositiveIntWithDefault(
      env.BOOP_EXPERT_TIMEOUT_MS,
      DEFAULT_EXPERT_TIMEOUT_MS,
    ),
    expertConcurrency: expertConcurrencyFromEnv(env),
    walkthroughTimeoutMs: parsePositiveIntWithDefault(
      env.BOOP_WALKTHROUGH_TIMEOUT_MS,
      DEFAULT_WALKTHROUGH_TIMEOUT_MS,
    ),
    stepCap: parsePositiveIntWithDefault(
      env.BOOP_STEP_CAP,
      DEFAULT_STEP_CAP,
    ),
    // Q3 2026: max output tokens per call. 100k default is
    // safe for the production in-flight budget and well
    // above typical review output (3-6k chars for the
    // polished summary, 500-1500 chars per expert finding).
    // Tighten via BOOP_MAX_OUTPUT_TOKENS=20000 for a
    // cost-sensitive setup; the 413-cascade incident on
    // 2026-08-29 was a 65k request against a 31k budget,
    // so 100k is the floor to keep things moving without
    // forcing every call to retry-down to fit.
    maxOutputTokens: parsePositiveIntWithDefault(
      env.BOOP_MAX_OUTPUT_TOKENS,
      DEFAULT_MAX_OUTPUT_TOKENS,
    ),
    // BOOP-57: retry window for `RequestOptions.retries`. The
    // SDK's retry engine bounds its loop by elapsed time
    // (default 1 hour — far too long for the runner's 25-min
    // call ceiling, so we pin a 6-min default). Setting 0
    // disables retries (`strategy: "none"`).
    openrouterRetryWindowMs: parseNonNegativeInt(
      env.BOOP_OPENROUTER_RETRY_WINDOW_MS,
      DEFAULT_OPENROUTER_RETRY_WINDOW_MS,
    ),
    // BOOP-62: model fallback list. Operators pin a fallback
    // chain on the Job via BOOP_OPENROUTER_MODEL_FALLBACKS
    // (comma-separated full model ids, e.g.
    // "anthropic/claude-sonnet-4.5,openai/gpt-5-mini").
    // Empty by default; an entry is added only when the env
    // var is set.
    openrouterModelFallbacks: parseCsvList(
      env.BOOP_OPENROUTER_MODEL_FALLBACKS,
    ),
    // BOOP-62: provider-routing preferences. Operators pin
    // them on the Job via BOOP_OPENROUTER_PROVIDER_*. Each
    // field is independent; unset means "use OpenRouter's
    // default". See openrouter.ai/docs/guides/routing/provider-selection.
    openrouterProvider: parseProviderPreferences(env),
    // BOOP-30: per-tenant config inline. Raw JSON documents;
    // consumers parse + validate at their seam. Absent env var
    // → null → built-in defaults apply.
    personaJson: env.BOOP_PERSONA_JSON || null,
    personaAddendumJson: env.BOOP_PERSONA_ADDENDUM_JSON || null,
    personaSlug: env.BOOP_PERSONA_SLUG || null,
    skillsJson: env.BOOP_SKILLS_JSON || null,
    skillQuota: env.BOOP_SKILL_QUOTA || null,
    skillsTier: env.BOOP_SKILLS_TIER_MIN || null,
    packetSetJson: env.BOOP_PACKET_SET_JSON || null,
    prTypeExpertsJson: env.BOOP_PR_TYPE_EXPERTS_JSON || null,
    modelsJson: env.BOOP_MODELS_JSON || null,
    defaultSkillSetJson: env.BOOP_DEFAULT_SKILL_SET_JSON || null,
    customSkillsJson: env.BOOP_CUSTOM_SKILLS_JSON || null,
    learningsFile: env.BOOP_LEARNINGS_FILE || LEARNINGS_DEFAULT_FILE,
    preloadedLearnings: parsePreloadedLearnings(env.BOOP_LOCAL_LEARNINGS_JSON),
    preloadedMinedRules: parsePreloadedMinedRules(env.BOOP_LOCAL_MINED_RULES_JSON),
    verificationScratchDir: env.BOOP_VERIFICATION_SCRATCH_DIR || "",
  };
}

/**
 * Parse BOOP_LOCAL_LEARNINGS_JSON for local reviews using remote tenant context.
 * Returns undefined when unset (normal hosted run), null when explicitly empty/null,
 * or { body, revision } when a valid document was preloaded.
 */
export function parsePreloadedLearnings(
  raw: string | undefined,
): { body: string; revision: number } | null | undefined {
  if (raw === undefined || raw === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null) return null;
    if (typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.body !== "string") return undefined;
    const revision = typeof rec.revision === "number" ? rec.revision : 0;
    return { body: rec.body, revision };
  } catch {
    return undefined;
  }
}

/**
 * Parse BOOP_LOCAL_MINED_RULES_JSON for local reviews using remote tenant context.
 * Returns undefined when unset (normal hosted run), or an array of approved rules.
 */
export function parsePreloadedMinedRules(
  raw: string | undefined,
): import("./mined_rules.ts").ApprovedMinedRule[] | undefined {
  if (raw === undefined || raw === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const rules: import("./mined_rules.ts").ApprovedMinedRule[] = [];
    for (const r of parsed) {
      if (typeof r !== "object" || r === null) continue;
      const rb = r as Record<string, unknown>;
      if (typeof rb.rule_body !== "string" || typeof rb.id !== "number") continue;
      rules.push({
        id: rb.id,
        tenant_id: typeof rb.tenant_id === "string" ? rb.tenant_id : "",
        rule_body: rb.rule_body,
        source_prs: Array.isArray(rb.source_prs)
          ? (rb.source_prs as unknown[]).map((x) => Number(x)).filter((n) => Number.isFinite(n))
          : [],
        confidence: typeof rb.confidence === "number" ? rb.confidence : 0,
      });
    }
    return rules;
  } catch {
    return undefined;
  }
}

/**
 * Parse a comma-separated list of non-empty strings. Empty
 * input (undefined / "" / ",") yields an empty array. Whitespace
 * around each entry is trimmed. Used for model fallback lists
 * and provider quantization lists (BOOP-62).
 */
export function parseCsvList(v: string | undefined | null): string[] {
  if (typeof v !== "string" || v === "") return [];
  return v
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Parse BOOP_OPENROUTER_PROVIDER_* env vars into the
 * `provider` field on `ResponsesRequest`. Each var is optional
 * and independent; an unset var leaves the field absent.
 * Returns null when every field is unset so callers can skip
 * the wire field entirely.
 */
export function parseProviderPreferences(
  env: NodeJS.ProcessEnv,
): ProviderPreferences | null {
  const out: ProviderPreferences = {};
  const order = parseCsvList(env.BOOP_OPENROUTER_PROVIDER_ORDER);
  if (order.length > 0) out.order = order;
  const only = parseCsvList(env.BOOP_OPENROUTER_PROVIDER_ONLY);
  if (only.length > 0) out.only = only;
  const ignore = parseCsvList(env.BOOP_OPENROUTER_PROVIDER_IGNORE);
  if (ignore.length > 0) out.ignore = ignore;
  const quantizations = parseCsvList(
    env.BOOP_OPENROUTER_PROVIDER_QUANTIZATIONS,
  );
  if (quantizations.length > 0) out.quantizations = quantizations;
  if (
    typeof env.BOOP_OPENROUTER_PROVIDER_SORT === "string" &&
    env.BOOP_OPENROUTER_PROVIDER_SORT !== ""
  ) {
    out.sort = env.BOOP_OPENROUTER_PROVIDER_SORT;
  }
  if (env.BOOP_OPENROUTER_PROVIDER_REQUIRE_PARAMETERS === "true") {
    out.requireParameters = true;
  }
  if (env.BOOP_OPENROUTER_PROVIDER_DATA_COLLECTION === "deny") {
    out.dataCollection = "deny";
  }
  return Object.keys(out).length === 0 ? null : out;
}

function parsePositiveInt(v: string | undefined | null): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) return null;
  return n;
}

function parseNonNegativeInt(
  v: string | undefined | null,
  fallback: number,
): number {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) return fallback;
  return n;
}

function parsePositiveIntWithDefault(
  v: string | undefined | null,
  fallback: number,
): number {
  const parsed = parsePositiveInt(v);
  return parsed == null ? fallback : parsed;
}
