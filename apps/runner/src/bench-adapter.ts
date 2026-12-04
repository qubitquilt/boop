// The ReviewBench adapter sink (BOOP-384).
//
// ReviewBench's agent contract (review-bench/ReviewBench
// AGENT_CONTRACT.md) starts one container per pull request on
// linux/amd64 and reads a single findings file. The findings the
// contract wants — a file, a line range, a message — are the shape
// the narrator already produces, so this adapter changes no pipeline
// behavior: it maps the contract's inputs onto the runner's env
// contract, runs the same review pipeline end to end, and serializes
// the review's findings into the findings file instead of posting
// them to GitHub.
//
// The emission profile (BOOP-465, BOOP_BENCH_EMISSION): `full` — the
// default, since this adapter's only callers are bench runs — tells
// the narrator to emit every actionable finding (no 3-8 cap) and
// serializes the post-kill-filter kept pool merged with the inlines.
// `github` reproduces the pre-BOOP-465 shape (inline-only, the cap)
// for a comparison run. Product review runs never execute this
// adapter.
//
// Inputs (the contract's container surface):
//   RB_NWO         "owner/repo"
//   RB_PR_NUMBER   the pull request number
//   RB_BASE        the base commit (40 hex chars)
//   RB_HEAD        the head commit — `pr.head` must equal it exactly
//   RB_AGENT       the registered reviewer name; `agent` and `producer`
//   RB_OUT         where the findings file is written
//   RB_REPO        the checkout at RB_HEAD (the contract mounts
//                  /work/repo; bench-local points it at its worktree)
//   RB_PR_JSON     { repo, pr_number, base, head, nwo, title, body }
//   RB_CONFIG_*    the manifest's configuration, key upper-cased with
//                  every non-alphanumeric as `_` (model → RB_CONFIG_MODEL)
//
// What is deliberately NOT consumed: the mounted diff.patch — the
// pipeline derives its own diff from the clone (the scope stage owns
// the range), so a pre-computed patch would be a second source of
// truth for the same fact.
//
// GitHub is absent in the container (no token, no API), so the
// adapter injects a no-op Octokit whose `pulls.get` and
// `pulls.listFiles` THROW: the runner's consumers treat a throw from
// exactly those two as "the check is skipped, never failed"
// (lib/diff_scope.ts readPrFileList, lib/github/head.ts
// fetchCurrentPRHead). A fake that answered with an empty file list
// would be worse than none — the scope's cross-check would read it
// as a trusted list that disagrees with the clone and refuse the
// run. Everything else returns benign shapes so the summary/inline
// posts land nowhere.
//
// Wall-clock bound: the contract allows 30 minutes per pull request
// by default. The adapter bounds the run two ways:
//   - soft — it sets the runner's per-call timeout env knobs to a
//     quarter of the budget (when the caller did not set them), so a
//     single hung model call cannot eat the container's budget; the
//     pipeline's fail-forward paths still produce findings from the
//     calls that finished.
//   - hard — a timer exits non-zero just before the budget ends. The
//     contract treats a non-zero exit as a failed pull request, the
//     same outcome the harness's own kill would produce, but the
//     exit is clean and names the bound in the log.
//
// The default budget is 25 minutes (5 minutes of margin under the
// contract's 30-minute default for clone setup, checkout and the
// findings write). Override with BOOP_BENCH_WALL_CLOCK_MS.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { run } from "./index.ts";
import type { ReplayRuntime } from "./lib/replay.ts";
import {
  findingsKey,
  normalizeBenchPath,
  serializeBenchFindings,
  validateBenchFindingsFile,
  type BenchFindingsFile,
  type BenchPrIdentity,
} from "./bench-findings.ts";
import type { InlineComment, LensTelemetry, OctokitLike, State, Telemetry } from "./types.ts";

// --- errors ------------------------------------------------------------------

/** A contract breach in the adapter's inputs — the PR fails, loudly. */
export class BenchContractError extends Error {}

/**
 * The env variables the adapter accepts the OpenRouter credential
 * from, in priority order. ONE list drives both halves of the
 * handling: `stageOpenRouterKey` reads the first present name, and
 * `buildBenchRunnerEnv` deletes every name from the pipeline env —
 * a new source added here is staged AND scrubbed, never one without
 * the other.
 */
export const BENCH_KEY_ENV_VARS = ["RB_CONFIG_OPENROUTER_API_KEY", "OPENROUTER_API_KEY"] as const;

/**
 * The seams the bench contract owns. ONE list drives both halves:
 * `BenchAdapterOptions.runnerOverrides` omits exactly these names,
 * and `runBenchAdapter` applies its own implementations for exactly
 * these names last. The owned-seams test turns the list into a
 * runtime guard: a seam added here without a matching application
 * fails the test, because the caller's sentinel value would win.
 */
export const BENCH_OWNED_SEAMS = ["cloneRepo", "makeOctokit"] as const;

// --- the contract env ---------------------------------------------------------

/**
 * The adapter's default wall-clock budget: five minutes of margin
 * under the contract's 30-minute container default, which covers
 * checkout, clone setup and the findings write.
 */
export const BENCH_DEFAULT_WALL_CLOCK_MS = 25 * 60 * 1000;
/** Exit this long before the budget ends, so the exit beats the harness kill. */
const DEADLINE_MARGIN_MS = 30 * 1000;

export type BenchInputs = {
  nwo: string;
  prNumber: number;
  base: string;
  head: string;
  agent: string;
  outPath: string;
  repoDir: string;
  configSrc: string;
  prJsonPath: string | null;
  model: string | null;
  wallClockMs: number;
  /** The resolved bench emission profile (BOOP_BENCH_EMISSION; "full" when unset). */
  emission: string;
  /**
   * Where the run's own cost accounting is written (BOOP_BENCH_USAGE_DIR).
   * Null when the caller named no directory: the container path has no
   * such directory, and a run with nowhere to write the accounting
   * reports it in the findings file alone.
   */
  usageDir: string | null;
};

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new BenchContractError(`missing ${name} — the agent contract requires it`);
  }
  return value;
}

/**
 * parseBenchEmission reads the bench emission profile (BOOP-465).
 * The adapter's only callers are bench runs — bench-local's child
 * processes and the container entrypoint — so an unset (or empty)
 * env defaults to `full`: both get the emission profile without new
 * wiring. A comparison run sets BOOP_BENCH_EMISSION=github explicitly
 * to reproduce the pre-BOOP-465 shape; any other value passes through
 * and only the exact `full` activates the profile downstream. Product
 * review runs never execute the adapter, so they never see the
 * variable.
 */
export function parseBenchEmission(env: NodeJS.ProcessEnv): string {
  const raw = env.BOOP_BENCH_EMISSION;
  if (typeof raw !== "string" || raw.trim() === "") return "full";
  return raw;
}

/**
 * parseBenchInputs reads the contract's env. Required: RB_HEAD,
 * RB_BASE, RB_PR_NUMBER, RB_OUT, RB_NWO. Optional: RB_AGENT,
 * RB_REPO, RB_PR_JSON, RB_CONFIG_MODEL, BOOP_BENCH_WALL_CLOCK_MS,
 * BOOP_BENCH_EMISSION (the emission profile; "full" when unset),
 * BOOP_BENCH_USAGE_DIR (where the run's cost accounting is written).
 */
export function parseBenchInputs(env: NodeJS.ProcessEnv): BenchInputs {
  const head = requireEnv(env, "RB_HEAD");
  const base = requireEnv(env, "RB_BASE");
  // The contract hands over full 40-character commit SHAs; anything
  // else would serialize into a findings file the judge's strict
  // validation rejects, so refuse it here where the message names
  // the variable.
  const SHA40 = /^[0-9a-f]{40}$/;
  if (!SHA40.test(base)) {
    throw new BenchContractError(`RB_BASE is not a 40-character hex SHA: ${base}`);
  }
  if (!SHA40.test(head)) {
    throw new BenchContractError(`RB_HEAD is not a 40-character hex SHA: ${head}`);
  }
  const prNumberRaw = requireEnv(env, "RB_PR_NUMBER");
  const prNumber = Number(prNumberRaw);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new BenchContractError(`RB_PR_NUMBER is not a positive integer: ${prNumberRaw}`);
  }
  const outPath = requireEnv(env, "RB_OUT");
  const nwo = requireEnv(env, "RB_NWO");
  if (!/^[^/\s]+\/[^/\s]+$/.test(nwo)) {
    throw new BenchContractError(`RB_NWO is not owner/repo: ${nwo}`);
  }
  return {
    nwo,
    prNumber,
    base,
    head,
    agent: env.RB_AGENT || "boop",
    outPath,
    repoDir: env.RB_REPO || "/work/repo",
    configSrc: env.BOOP_CONFIG_SRC || "/home/runner/.config/runner",
    prJsonPath: env.RB_PR_JSON || null,
    model: env.RB_CONFIG_MODEL || env.OPENROUTER_MODEL || null,
    wallClockMs: parseBenchWallClockMs(env),
    emission: parseBenchEmission(env),
    usageDir: parseBenchUsageDir(env),
  };
}

/**
 * parseBenchUsageDir reads the directory the run's cost accounting is
 * written to. Unset means no accounting file: the container path writes
 * one findings file and nothing else, and the loop that wants the
 * accounting names the directory. A blank value is the same as unset —
 * there is no directory named "".
 */
export function parseBenchUsageDir(env: NodeJS.ProcessEnv): string | null {
  const raw = env.BOOP_BENCH_USAGE_DIR;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  return raw;
}

/**
 * parseBenchWallClockMs reads the wall-clock budget. An invalid value
 * is a contract error, not a silent default: an operator who typed a
 * bound must not get the default instead.
 */
export function parseBenchWallClockMs(env: NodeJS.ProcessEnv): number {
  const raw = env.BOOP_BENCH_WALL_CLOCK_MS;
  if (raw === undefined || raw === "") return BENCH_DEFAULT_WALL_CLOCK_MS;
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new BenchContractError(`BOOP_BENCH_WALL_CLOCK_MS is not a positive number of ms: ${raw}`);
  }
  return ms;
}

// --- the runner env mapping -----------------------------------------------------

export type BenchRunnerEnvInput = {
  nwo: string;
  prNumber: number;
  base: string;
  head: string;
  title?: string;
  body?: string;
  repoDir: string;
  configSrc: string;
  keyPath: string;
  model: string | null;
  /**
   * The resolved bench emission profile (parseBenchEmission's output).
   * Set explicitly on the runner env so the pipeline's loadConfig sees
   * the resolved value — the default ("full") too, never just a
   * passthrough of what the caller's shell happened to carry.
   */
  emission: string;
  /** The caller's env, copied through so BOOP_* / proxy vars ride along. */
  baseEnv: NodeJS.ProcessEnv;
  /** Soft wall-clock bound: per-call ceilings = floor(budget / 4). */
  wallClockMs?: number;
};

/**
 * buildBenchRunnerEnv maps the contract's inputs onto the runner's
 * env contract, the same mapping `scripts/review.ts` uses for a local
 * review: local mode (no App mint), the OpenRouter key by file path,
 * status/reaction comment ids unset (no GitHub side effects), and the
 * PR coordinates from the contract. GITHUB_APP_* and the token pointer
 * are deleted even if the caller's env carries them — the handshake's
 * local-mode branch keys off ctx.localReview, and a stray App id or
 * token pointer would route the run into the real-credential path.
 */
export function buildBenchRunnerEnv(input: BenchRunnerEnvInput): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...input.baseEnv };
  // parseBenchInputs validated the owner/repo shape; index-based
  // splitting keeps both halves plain strings under
  // noUncheckedIndexedAccess.
  const slash = input.nwo.indexOf("/");
  env.PR_OWNER = input.nwo.slice(0, slash);
  env.PR_REPO = input.nwo.slice(slash + 1);
  env.PR_NUMBER = String(input.prNumber);
  env.PR_HEAD_SHA = input.head;
  env.PR_BASE_REF = input.base;
  if (input.title) env.PR_TITLE = input.title;
  if (input.body) env.PR_BODY = input.body;
  env.BOOP_REPO_DIR = input.repoDir;
  env.BOOP_CONFIG_SRC = input.configSrc;
  env.BOOP_LOCAL_REVIEW = "1";
  env.BOOP_OPENROUTER_API_KEY_PATH = input.keyPath;
  // BOOP-465: the resolved emission profile, set explicitly — the
  // pipeline's prompt gate reads it from loadConfig, so an unset
  // caller env must resolve to the profile default here, not vanish.
  env.BOOP_BENCH_EMISSION = input.emission;
  env.BOOP_JOB_NAME = `bench-${input.nwo.replace(/\//g, "-")}-${input.prNumber}`;
  env.BOOP_REVIEW_NUMBER = "1";
  if (input.model) env.OPENROUTER_MODEL = input.model;
  // App identity defaults (mirrors scripts/review.ts) so OpenRouter
  // records the run with an app identity instead of anonymously.
  if (!env.OPENROUTER_HTTP_REFERER) env.OPENROUTER_HTTP_REFERER = "https://qubitquilt.dev/boop";
  if (!env.OPENROUTER_APP_TITLE) env.OPENROUTER_APP_TITLE = "BoopPr";
  if (!env.OPENROUTER_APP_CATEGORIES) env.OPENROUTER_APP_CATEGORIES = "cloud-agent";
  // The bench container holds no GitHub App credentials and no
  // per-Job token; make the local-mode branch fire regardless of
  // what the caller's env had.
  delete env.GITHUB_APP_ID;
  delete env.GITHUB_APP_INSTALLATION_ID;
  delete env.BOOP_GITHUB_APP_PRIVATE_KEY_PATH;
  delete env.BOOP_GITHUB_TOKEN_PATH;
  // The credential was staged to its 0400 file above; the env the
  // pipeline is configured from must not also carry it in plaintext.
  // Removing every accepted source name keeps the configured env
  // clean; the working key then reaches the SDK the way every run's
  // does — read from the file at the auth stage into deps.env. This
  // does not (and cannot) retract the process's own exec-time
  // environment; benchmark/README.md states that limit and prefers
  // file-delivered credentials.
  for (const name of BENCH_KEY_ENV_VARS) delete env[name];
  // Soft wall-clock bound. An explicitly set knob wins — an operator
  // who tightened a timeout meant it.
  if (input.wallClockMs && input.wallClockMs > 0) {
    const perCallMs = String(Math.floor(input.wallClockMs / 4));
    if (!env.BOOP_RUNNER_CALL_TIMEOUT_MS) env.BOOP_RUNNER_CALL_TIMEOUT_MS = perCallMs;
    if (!env.BOOP_EXPERT_TIMEOUT_MS) env.BOOP_EXPERT_TIMEOUT_MS = perCallMs;
    if (!env.BOOP_WALKTHROUGH_TIMEOUT_MS) env.BOOP_WALKTHROUGH_TIMEOUT_MS = perCallMs;
  }
  return env;
}

// --- the no-op GitHub client -----------------------------------------------------

/**
 * makeBenchOctokit returns the Octokit the bench run uses: every
 * post lands nowhere, and the two reads that would describe a PR the
 * bench container cannot see throw — the runner's consumers treat a
 * throw from `pulls.get` / `pulls.listFiles` as "skipped, never
 * failed", which is the truthful answer for a container with no
 * GitHub API. An empty-list answer from listFiles would instead be
 * read as a trusted list and refuse the run at the scope gate.
 */
export function makeBenchOctokit(): OctokitLike {
  // Async so the caller gets a rejected PROMISE — the runner's
  // consumers await these calls and catch; a synchronous throw would
  // escape the await boundary uncaught.
  const noApi = async (): Promise<never> => {
    throw new Error("the bench container has no GitHub API");
  };
  const emptyList = { data: [] as Array<never> };
  return {
    rest: {
      issues: {
        getComment: async () => ({ data: { id: 0, body: "" } }),
        createComment: async () => ({ data: {} }),
        updateComment: async () => ({ data: {} }),
        listComments: async () => emptyList,
      },
      pulls: {
        createReviewComment: async () => ({ data: {} }),
        listReviewComments: async () => emptyList,
        get: noApi,
        listFiles: noApi,
      },
      reactions: {
        createForIssueComment: async () => ({ data: {} }),
      },
    },
  };
}

// --- the adapter -----------------------------------------------------------------

/**
 * CheckoutProbe is the resolved checkout the anchor verification reads
 * against: the mounted directory (RB_REPO), its realpath (null when
 * the root cannot be resolved — containment then fails closed for
 * every path), and the filesystem seam the run uses.
 */
type CheckoutProbe = {
  repoDir: string;
  realRoot: string | null;
  fsImpl: typeof fs;
};

/**
 * fileLineCountAtHead reads one checkout file and returns its
 * editor-accurate line count, or null when the file cannot be read —
 * the caller treats null as "anchor unresolvable at pr.head" and
 * counts the row instead of serializing it. A path with an interior
 * `..` segment returns null before any fs access. Containment is
 * enforced on the RESOLVED path: readFile follows symlinks, so a
 * committed symlink pointing outside the checkout must not turn into
 * a read outside it. A non-ENOENT read failure (permissions, I/O) is
 * the operator's signal and is logged once per path; ENOENT is the
 * ordinary hallucinated-path case and stays quiet, though either way
 * the row is counted, never serialized.
 */
async function fileLineCountAtHead(
  probe: CheckoutProbe,
  relPath: string,
): Promise<number | null> {
  if (!probe.realRoot) return null;
  if (relPath.split("/").includes("..")) return null;
  try {
    const real = await probe.fsImpl.realpath(path.join(probe.repoDir, relPath));
    const insideRoot = real === probe.realRoot || real.startsWith(probe.realRoot + path.sep);
    if (!insideRoot) return null;
    const content = await probe.fsImpl.readFile(real, "utf8");
    const lines = content.split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.length;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      console.error(`[bench] anchor probe could not read ${relPath} (${code ?? "unknown"}); the row is counted, never serialized`);
    }
    return null;
  }
}

export type BenchAdapterOptions = {
  /** The pipeline entry point; tests inject a stub. Defaults to the real run. */
  runImpl?: typeof run;
  /**
   * Extra runner-level overrides — the same test seams `run` accepts
   * (stubbed LLM stages, a fake fs or execFile) so the assembled
   * adapter-to-pipeline path can be exercised without network. The
   * seams in BENCH_OWNED_SEAMS are applied AFTER these and always
   * win: the bench contract owns them (no re-clone over the mounted
   * checkout; no GitHub side effects). The Omit derives from the
   * same constant the application reads, and the owned-seams test
   * holds the two halves together.
   */
  runnerOverrides?: Omit<Parameters<typeof run>[1], (typeof BENCH_OWNED_SEAMS)[number]>;
  /** Wall-clock clock for the usage report; tests inject a fixed clock. */
  now?: () => number;
  /** Fires when the hard wall-clock bound trips. Defaults to process.exit(1). */
  onDeadline?: () => void;
  /**
   * The adapter's own filesystem seam (contract reads, the key stage,
   * the checkout probe, the findings write). Tests inject spies or
   * stalls — the deadline-coverage and anchor-containment tests need
   * both. Defaults to the real node fs.
   */
  fs?: typeof fs;
  /**
   * #1004: serve the pipeline's model and recorded tool calls from a
   * recording instead of the provider. The adapter stages a dummy key
   * (no credential is needed), passes the runtime through the runner's
   * overrides, and refuses to write a findings file when any lookup
   * missed — a replay that silently degraded would be a wrong
   * comparison, not a review.
   */
  replay?: ReplayRuntime;
};

export type BenchAdapterResult = {
  findingsPath: string;
  file: BenchFindingsFile;
  /** Inlines the serializer dropped (no anchor or no message). */
  skippedInlines: number;
  /** Inlines the anchor resolver folded into the summary (never a guessed line). */
  unanchoredInlines: number;
  // BOOP-465: the per-PR finding funnel (raw -> kept -> anchored ->
  // serialized), the lightweight stand-in for the BOOP-403 run
  // envelope. rawFindings is what the pipeline accounted for — the
  // kept pool plus every recorded rejection (kill filter, adversary,
  // re-gate and validator-challenge deaths all land in
  // state.rejectedFindings, the latter via recordChallengeRejections;
  // the kill filter's own input count is not recoverable from final
  // state). The pool-side counts are measured under every profile, so
  // a comparison run shows what the inline-only shape dropped.
  // serializedFindings mirrors file.findings.length. The count fields
  // carry `Count` suffixes so they cannot be mistaken for the
  // arrays they summarize (BenchSerializeInput.keptFindings is the
  // pool array itself).
  rawFindings: number;
  keptFindingsCount: number;
  keptWithAnchor: number;
  serializedFindings: number;
  wallMs: number;
  /** The run's own cost accounting (model calls and tokens). */
  usage: BenchRunUsage;
  /** Where the cost accounting was written; null when no directory was named. */
  usagePath: string | null;
};

/**
 * BenchRunUsage is the run's cost accounting: the model calls the
 * pipeline made and the tokens they spent, as the run's own telemetry
 * rows record them.
 *
 * The baseline run (20261102-150555) recorded wall time only — the
 * judge's `candidate_usage` reads tokens as null — so a cost comparison
 * against it had no cost side to compare. The rows counted here are the
 * run's own: the packet/expert lens rows, the decision rows, and the
 * orchestrator stages' rows. A row's `stepCount` is the number of
 * agent-loop steps — model calls — that stage made, so the sum is the
 * run's model-call count.
 */
export type BenchRunUsage = {
  modelCalls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  costUsd: number;
  /** How many rows each source contributed (the audit trail). */
  rows: { lens: number; decision: number; stage: number };
};

/**
 * summarizeBenchUsage sums the run's telemetry rows into one cost
 * accounting. It reads only what the run recorded: the lens rows (the
 * packets or the expert panel), the decision rows the adapter
 * collected, and the orchestrator stages' rows (walkthrough, contract
 * survey, classification, reflection, narrate).
 *
 * The token totals are input+output over every row, so the lens rows
 * (which carry no separate total) and the stage rows (which do) are
 * summed the same way.
 */
export function summarizeBenchUsage(
  state: Partial<State>,
  decisionRows: readonly LensTelemetry[] = [],
): BenchRunUsage {
  let modelCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let costUsd = 0;
  let lens = 0;
  let decisions = 0;
  let stages = 0;

  const addLensRow = (row: LensTelemetry): void => {
    modelCalls += row.stepCount > 0 ? row.stepCount : 1;
    promptTokens += row.inputTokens || 0;
    completionTokens += row.outputTokens || 0;
    cachedTokens += row.cacheReadTokens || 0;
    costUsd += row.costUsd || 0;
  };
  const addStageRow = (row: Telemetry | null | undefined): void => {
    if (!row) return;
    modelCalls += row.stepCount > 0 ? row.stepCount : 1;
    promptTokens += row.inputTokens || 0;
    completionTokens += row.outputTokens || 0;
    cachedTokens += row.cacheReadTokens || 0;
    costUsd += row.costUsd || 0;
  };

  for (const row of state.lensTelemetry ?? []) {
    if (!row) continue;
    lens += 1;
    addLensRow(row);
  }
  for (const row of decisionRows) {
    if (!row) continue;
    decisions += 1;
    addLensRow(row);
  }
  addStageRow(state.walkthroughTelemetry);
  addStageRow(state.contractSurveyTelemetry);
  addStageRow(state.classificationTelemetry);
  addStageRow(state.reflectionTelemetry);
  addStageRow(state.review?.telemetry);
  stages =
    [state.walkthroughTelemetry, state.contractSurveyTelemetry, state.classificationTelemetry,
     state.reflectionTelemetry, state.review?.telemetry].filter((row) => !!row).length;

  return {
    modelCalls,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    cachedTokens,
    costUsd,
    rows: { lens, decision: decisions, stage: stages },
  };
}

/**
 * benchUsageFileName is the accounting file's name for a findings
 * file: the findings key with `.usage.json` in place of `.json`. The
 * accounting lives beside the findings, never inside the judge-scored
 * directory: the judge reads every `.json` under the candidate
 * directory as a candidate file.
 */
export function benchUsageFileName(findingsPath: string): string {
  return findingsPath.replace(/\.json$/, "") + ".usage.json";
}

type BenchPrJson = {
  repo?: string;
  pr_number?: number | string;
  base?: string;
  head?: string;
  nwo?: string;
  title?: string;
  body?: string;
};

const PR_JSON_REPO_RE = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/;

/**
 * canonicalRepoUrl parses a GitHub repository URL into the corpus's
 * canonical shape — `https://github.com/<owner>/<repo>`, case
 * preserved from the URL, no `.git` suffix, no trailing slash. That
 * is the shape the findings validator's `pr.repo` rule accepts, so
 * intake tolerance (`.git`, a trailing slash) can never defer a
 * validation failure until after the whole review has run. Returns
 * null for anything that is not a two-segment github.com URL.
 */
export function canonicalRepoUrl(repoUrl: string): string | null {
  const m = PR_JSON_REPO_RE.exec(repoUrl);
  if (!m) return null;
  return `https://github.com/${m[1]}/${m[2]}`;
}

/**
 * repoUrlMatchesNwo reports whether a `pr.json` repo URL names the
 * same owner/repository as the RB_NWO the harness passed. Comparison
 * is case-insensitive (GitHub owner and repository names are), and a
 * `.git` suffix or trailing slash is tolerated. Anything that is not
 * a github.com URL with exactly those two segments does not match —
 * including a caller whose nwo is not an owner/repo pair, which must
 * refuse rather than degenerate into a partial comparison.
 */
export function repoUrlMatchesNwo(repoUrl: string, nwo: string): boolean {
  const slash = nwo.indexOf("/");
  // A slashless (or slash-led, or slash-trailed) nwo is not an
  // owner/repo pair; no URL can match it. Comparing anyway would
  // slice at -1 and accept in the wrong direction.
  if (slash <= 0 || slash === nwo.length - 1) return false;
  const m = PR_JSON_REPO_RE.exec(repoUrl);
  if (!m) return false;
  const owner = nwo.slice(0, slash).toLowerCase();
  const repo = nwo.slice(slash + 1).toLowerCase();
  return (m[1] ?? "").toLowerCase() === owner && (m[2] ?? "").toLowerCase() === repo;
}

/**
 * readBenchPrJson loads the contract's pr.json, tolerating absence
 * (the identity then derives from RB_NWO) but not disagreement: a
 * pr.json whose head, PR number, base, or repository differs from
 * the RB_* env is the contract's "wrong head or PR number" case —
 * or a wrong-repository attribution — and fails the PR.
 */
export async function readBenchPrJson(
  prJsonPath: string | null,
  inputs: { nwo: string; prNumber: number; base: string; head: string },
  fsImpl: typeof fs,
): Promise<{ identity: BenchPrIdentity; title: string; body: string }> {
  let prJson: BenchPrJson | null = null;
  if (prJsonPath) {
    try {
      prJson = JSON.parse(await fsImpl.readFile(prJsonPath, "utf8")) as BenchPrJson;
    } catch (err) {
      throw new BenchContractError(
        `RB_PR_JSON at ${prJsonPath} is unreadable or not JSON: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  if (prJson) {
    if (typeof prJson.head === "string" && prJson.head !== "" && prJson.head !== inputs.head) {
      throw new BenchContractError(
        `pr.json head ${prJson.head} does not equal RB_HEAD ${inputs.head} — the contract fails this pull request`,
      );
    }
    const prJsonNumber = typeof prJson.pr_number === "string" ? Number(prJson.pr_number) : prJson.pr_number;
    if (typeof prJsonNumber === "number" && Number.isFinite(prJsonNumber) && prJsonNumber !== inputs.prNumber) {
      throw new BenchContractError(
        `pr.json pr_number ${prJsonNumber} does not equal RB_PR_NUMBER ${inputs.prNumber} — the contract fails this pull request`,
      );
    }
    if (typeof prJson.base === "string" && prJson.base !== "" && prJson.base !== inputs.base) {
      throw new BenchContractError(
        `pr.json base ${prJson.base} does not equal RB_BASE ${inputs.base} — the contract fails this pull request`,
      );
    }
    // Repository attribution: the findings file names the repository
    // the findings were produced against, so a pr.json that claims a
    // different repo than the checkout the harness mounted would
    // attribute this run's findings to someone else's repository.
    // The same fact rides pr.json's `nwo`; both are checked when
    // present.
    if (typeof prJson.repo === "string" && prJson.repo !== "" && !repoUrlMatchesNwo(prJson.repo, inputs.nwo)) {
      throw new BenchContractError(
        `pr.json repo ${prJson.repo} does not name RB_NWO ${inputs.nwo} — refusing to attribute the findings to the wrong repository`,
      );
    }
    if (typeof prJson.nwo === "string" && prJson.nwo !== "" && prJson.nwo.toLowerCase() !== inputs.nwo.toLowerCase()) {
      throw new BenchContractError(
        `pr.json nwo ${prJson.nwo} does not equal RB_NWO ${inputs.nwo} — refusing to attribute the findings to the wrong repository`,
      );
    }
  }
  // The repo URL enters identity in its canonical shape: the
  // intake check above has already required it to name RB_NWO, and
  // canonicalizing here (no .git suffix, no trailing slash) is what
  // keeps an accepted intake shape from failing the findings
  // validator's pr.repo rule only after the whole review has run.
  const repo =
    (typeof prJson?.repo === "string" && prJson.repo !== "" && canonicalRepoUrl(prJson.repo)) ||
    `https://github.com/${inputs.nwo}`;
  const identity: BenchPrIdentity = {
    repo,
    prNumber: inputs.prNumber,
    base: inputs.base,
    head: inputs.head,
  };
  return {
    identity,
    title: typeof prJson?.title === "string" ? prJson.title : "",
    body: typeof prJson?.body === "string" ? prJson.body : "",
  };
}

/**
 * stageOpenRouterKey writes the run's OpenRouter credential to a
 * 0400 file and returns its path. The runner reads the key from a
 * file, never env — the same rule production and the local review
 * use. Accepted sources, in order: RB_CONFIG_OPENROUTER_API_KEY (the
 * portal passes the manifest's declared credentials as env) and
 * OPENROUTER_API_KEY. The path defaults under the OS temp dir and is
 * overridable with BOOP_BENCH_KEY_PATH (tests, a custom mount). The
 * value is never logged.
 */
export async function stageOpenRouterKey(
  env: NodeJS.ProcessEnv,
  fsImpl: typeof fs,
): Promise<string> {
  let key: string | null = null;
  for (const name of BENCH_KEY_ENV_VARS) {
    const value = env[name];
    if (typeof value === "string" && value.trim() !== "") {
      key = value;
      break;
    }
  }
  if (!key) {
    throw new BenchContractError(
      `no OpenRouter credential: set one of ${BENCH_KEY_ENV_VARS.join(" or ")}`,
    );
  }
  const keyPath = env.BOOP_BENCH_KEY_PATH || path.join(os.tmpdir(), "boop-bench-openrouter-key");
  // A previous run may have left the file 0400; loosen before the
  // rewrite (mirrors scripts/review.ts), then restore 0400.
  try {
    await fsImpl.chmod(keyPath, 0o600);
  } catch {
    // Does not exist yet.
  }
  await fsImpl.writeFile(keyPath, `${key}\n`, { mode: 0o400 });
  return keyPath;
}

/**
 * stageReplayKey writes a placeholder provider key for a replay run. The
 * handshake reads a path and the pipeline gates model stages on a
 * non-empty key; the replay never resolves the provider, so the value is
 * a marker rather than a credential. It is still written 0400 through the
 * same file seam, so a replay cannot accidentally depend on a real key.
 */
export async function stageReplayKey(fsImpl: typeof fs): Promise<string> {
  const keyPath = path.join(os.tmpdir(), `boop-replay-key-${randomUUID()}`);
  await fsImpl.writeFile(keyPath, "replay\n", { mode: 0o400 });
  return keyPath;
}

/**
 * runBenchAdapter is the sink: one contract-conformant review run
 * that ends at a findings file instead of a GitHub post.
 *
 * Returns the result; the caller (main, below) maps a throw onto the
 * contract's non-zero exit.
 */
export async function runBenchAdapter(
  env: NodeJS.ProcessEnv,
  opts: BenchAdapterOptions = {},
): Promise<BenchAdapterResult> {
  const runImpl = opts.runImpl ?? run;
  const now = opts.now ?? (() => Date.now());
  const onDeadline = opts.onDeadline ?? (() => process.exit(1));
  const fsImpl = opts.fs ?? fs;

  const inputs = parseBenchInputs(env);
  const { identity, title, body } = await readBenchPrJson(
    inputs.prJsonPath,
    { nwo: inputs.nwo, prNumber: inputs.prNumber, base: inputs.base, head: inputs.head },
    fsImpl,
  );
  const keyPath = opts.replay
    ? await stageReplayKey(fsImpl)
    : await stageOpenRouterKey(env, fsImpl);

  const runnerEnv = buildBenchRunnerEnv({
    nwo: inputs.nwo,
    prNumber: inputs.prNumber,
    base: inputs.base,
    head: inputs.head,
    title,
    body,
    repoDir: inputs.repoDir,
    configSrc: inputs.configSrc,
    keyPath,
    model: inputs.model,
    emission: inputs.emission,
    baseEnv: env,
    wallClockMs: inputs.wallClockMs,
  });

  const startedAt = now();
  const deadline = setTimeout(() => {
    console.error(
      `[bench] wall-clock bound (${Math.round(inputs.wallClockMs / 60000)} min) exhausted; exiting non-zero — the contract counts this pull request as failed`,
    );
    onDeadline();
  }, Math.max(inputs.wallClockMs - DEADLINE_MARGIN_MS, 1000));
  // A cleared-in-time timer must never hold the process open.
  deadline.unref?.();

  // The bound covers the WHOLE run: the pipeline, the pool-anchor
  // verification against the checkout, and the findings write. Slow
  // checkout reads must trip the same timer the review does — the
  // contract counts an over-budget pull request as failed, and the
  // timer is the only enforcement. The timer clears in the outer
  // finally, after the file is on disk.
  try {
    // The decision rows the stages push (the Decisions API's own model
    // calls) are collected here, so the run's cost accounting counts
    // every model call the run made — the packet/expert rows, the
    // decision rows, and the orchestrator stages' rows.
    const decisionRows: LensTelemetry[] = [];
    const state: Awaited<ReturnType<typeof run>> = await runImpl(runnerEnv, {
      ...opts.runnerOverrides,
      // BOOP-90: the per-run collector for the `decisions:*` lens rows.
      // The adapter owns it: the accounting below reads it, and the
      // bench run has no receiver to post it to.
      decideLensTelemetry: decisionRows,
      // #1004: the replay runtime reaches every stage through the shared
      // deps bag. It is applied after the caller's overrides so a replay
      // cannot be half-configured.
      replay: opts.replay,
      // BENCH_OWNED_SEAMS, applied last — the implementations for the
      // names the runnerOverrides type omits. The owned-seams test
      // fails if a name is added to that list without a matching
      // application here. The repo is mounted (or worktree-staged) at
      // RB_REPO already; the runner must not re-clone over it.
      cloneRepo: async (_token, _ctx, deps) => {
        await deps.postStatus("clone");
      },
      // Posts land on the no-op client — the findings file is the
      // only output. No caller override can give the bench run a
      // live GitHub client.
      makeOctokit: () => makeBenchOctokit(),
    });

    const replayReport = opts.replay?.report();
    if (
      replayReport &&
      (replayReport.model_misses > 0 || replayReport.tool_misses > 0 || replayReport.decision_misses > 0)
    ) {
      throw new BenchContractError(
        `the replay missed ${replayReport.model_misses} model request(s), ${replayReport.tool_misses} tool input(s), and ${replayReport.decision_misses} unrecorded decision request(s) — no findings file is written`,
      );
    }

    if (state.parseFailed || !state.review) {
      throw new BenchContractError(
        `the review did not complete (parseFailed=${state.parseFailed ?? "no state"}${state.failureReason ? `: ${state.failureReason}` : ""}) — the contract counts this pull request as failed`,
      );
    }
    const inlineComments: InlineComment[] = state.review.inlineComments ?? [];
    const unanchoredInlines = state.unanchoredInlines?.length ?? state.unanchoredInlineCount ?? 0;

    // The run's cost accounting, summed from the rows the run itself
    // produced. It rides into the findings file's usage block (the
    // judge reads those fields) and into the accounting file beside it
    // (the model-call count has no field in the contract's usage
    // block).
    const usage = summarizeBenchUsage(state, decisionRows);

    // BOOP-465: the post-kill-filter kept pool (posted=true) and the
    // emission profile. `full` — the default, since the adapter's only
    // callers are bench runs — merges the pool into the file; the
    // github comparison profile passes the pool for the funnel only and
    // the file stays inline-only, today's shape.
    const keptFindings = state.findings ?? [];
    const rejectedCount = state.rejectedFindings?.length ?? 0;
    const mergePool = inputs.emission === "full";
    // A value the gate does not recognize is a typo in the run matrix:
    // the behavior stays the comparison shape (the settled rule — only
    // the exact "full" activates the profile), but it says so loudly,
    // because a silently capped narrator corrupts the A/B's baseline.
    if (inputs.emission !== "full" && inputs.emission !== "github") {
      console.error(
        `[bench] BOOP_BENCH_EMISSION='${inputs.emission}' is not a recognized profile (expected "full" or "github") — running the github comparison shape (capped narrator, inline-only file)`,
      );
    }

    // BOOP-465: pool rows anchor at the expert's own post-diff line, and
    // the adapter CAN verify that anchor exists at pr.head — the checkout
    // is mounted right here. The path must exist in the checkout and the
    // line must fall inside the file; anything else (hallucinated path,
    // beyond-EOF line, a path escaping the checkout) is counted, never
    // serialized — the invented-anchor class the line-0 rule exists
    // for. Pre-resolve per distinct path (the probe is sync; a read
    // failure fails closed), keyed by the normalized path the
    // serializer will probe with. Containment is checked on the
    // RESOLVED path: readFile follows symlinks, so a committed symlink
    // pointing outside the checkout must not turn into a read outside
    // it. A checkout whose root cannot be resolved fails closed too —
    // every anchor is then counted, none serialized.
    const probe: CheckoutProbe = {
      repoDir: inputs.repoDir,
      realRoot: await fsImpl.realpath(inputs.repoDir).catch(() => null),
      fsImpl,
    };
    const lineCounts = new Map<string, number | null>();
    await Promise.all(
      [...new Set(keptFindings.map((f) => (f ? normalizeBenchPath(f.path) : null)).filter((p): p is string => p !== null))].map(
        async (relPath) => {
          lineCounts.set(relPath, await fileLineCountAtHead(probe, relPath));
        },
      ),
    );
    const anchorResolvesAtHead = (relPath: string, line: number): boolean => {
      const count = lineCounts.get(relPath);
      return count != null && line >= 1 && line <= count;
    };
    // Wall clock includes the anchor verification above; the serialize
    // is synchronous and the write is one small JSON file — both still
    // bounded by the same armed timer.
    const wallMs = now() - startedAt;

    const { file, skipped, pool } = serializeBenchFindings({
      identity,
      agent: inputs.agent,
      inlineComments,
      keptFindings,
      mergePool,
      anchorResolvesAtHead,
      timeInMs: wallMs,
      // The token spend rides the usage block only when the run made a
      // model call: a run with no recorded call has no token spend to
      // report, and a block of zeros would read as "the run spent
      // nothing" — a different claim from "the run reported nothing".
      tokenUsage:
        usage.modelCalls > 0
          ? {
              promptTokens: usage.promptTokens,
              completionTokens: usage.completionTokens,
              totalTokens: usage.totalTokens,
              cachedTokens: usage.cachedTokens,
              costUsd: usage.costUsd,
            }
          : undefined,
    });
    const rawFindings = pool.kept + rejectedCount;
    const violations = validateBenchFindingsFile(file);
    if (violations.length > 0) {
      throw new BenchContractError(
        `the serialized findings file breaks the contract (${violations.join("; ")}) — refusing to write it`,
      );
    }

    // The write is atomic: write the bytes to a sibling temp path, then
    // rename it into place. The armed deadline can fire mid-write (a
    // slow mount is exactly what the bound exists for), and a
    // non-atomic write would leave a truncated findings file at
    // RB_OUT for a harness that reads the directory without checking
    // the exit code. With the rename, a mid-write kill leaves only an
    // ignored `.tmp` sibling — RB_OUT is either absent or the previous
    // complete file, never a partial JSON document.
    const tmpPath = `${inputs.outPath}.tmp`;
    await fsImpl.mkdir(path.dirname(inputs.outPath), { recursive: true });
    await fsImpl.writeFile(tmpPath, `${JSON.stringify(file, null, 2)}\n`);
    await fsImpl.rename(tmpPath, inputs.outPath);

    // The accounting file beside the findings: the model-call count has
    // no field in the contract's usage block, and the file lives OUTSIDE
    // the judge-scored directory (the judge reads every `.json` under
    // the candidate directory as a candidate file, so an accounting file
    // in there would be scored as a malformed candidate).
    let usagePath: string | null = null;
    if (inputs.usageDir) {
      usagePath = path.join(inputs.usageDir, benchUsageFileName(path.basename(inputs.outPath)));
      const usageFile = {
        pr_key: findingsKey(inputs.nwo, inputs.prNumber, inputs.head),
        model: inputs.model ?? null,
        model_calls: usage.modelCalls,
        prompt_tokens: usage.promptTokens,
        completion_tokens: usage.completionTokens,
        total_tokens: usage.totalTokens,
        cached_tokens: usage.cachedTokens,
        cost_usd: usage.costUsd,
        time_in_ms: Math.round(wallMs),
        rows: usage.rows,
      };
      const usageTmp = `${usagePath}.tmp`;
      await fsImpl.mkdir(inputs.usageDir, { recursive: true });
      await fsImpl.writeFile(usageTmp, `${JSON.stringify(usageFile, null, 2)}\n`);
      await fsImpl.rename(usageTmp, usagePath);
    }

    // One funnel line per pull request (BOOP-465): raw -> kept ->
    // anchored -> inlined -> serialized. The pool-side counts are
    // measured under every profile, so the github comparison run shows
    // exactly what the inline-only shape drops.
    const inlineRows = file.findings.length - pool.mergedFromPool;
    console.log(
      `[bench] ${inputs.nwo}#${inputs.prNumber}: ${file.findings.length} finding(s)` +
        ` (funnel raw ${rawFindings} -> kept ${pool.kept} -> anchored ${pool.keptWithAnchor}` +
        ` -> inlined ${inlineRows} -> serialized ${file.findings.length})` +
        `${pool.unanchoredKept > 0 ? `, ${pool.unanchoredKept} kept finding(s) without a resolvable anchor (counted, never serialized)` : ""}` +
        `${skipped > 0 ? `, ${skipped} inline(s) skipped` : ""}` +
        `${unanchoredInlines > 0 ? `, ${unanchoredInlines} unanchored (folded into the summary, no line guessed)` : ""}` +
        `${!mergePool && pool.kept > 0 ? `, pool not merged (profile ${inputs.emission})` : ""}` +
        `, wall ${(wallMs / 1000).toFixed(1)}s -> ${inputs.outPath}`,
    );
    // The cost line: the model calls the run made and the tokens they
    // spent, from the run's own telemetry rows. The baseline run
    // recorded no cost at all, so a comparison needs this line to have
    // a cost side to compare.
    console.log(
      `[bench] ${inputs.nwo}#${inputs.prNumber}: usage ${usage.modelCalls} model call(s)` +
        `, ${usage.promptTokens} prompt + ${usage.completionTokens} completion token(s)` +
        `, ${usage.cachedTokens} cached, $${usage.costUsd.toFixed(4)}` +
        ` (rows: ${usage.rows.lens} lens, ${usage.rows.decision} decision, ${usage.rows.stage} stage)` +
        `${usagePath ? ` -> ${usagePath}` : ""}`,
    );
    if (replayReport) {
      console.log(
        `[bench] replay: ${replayReport.model_hits}/${replayReport.recorded_model_calls} model call(s),` +
          ` ${replayReport.tool_hits}/${replayReport.recorded_tool_calls} tool call(s),` +
          ` misses ${replayReport.model_misses + replayReport.tool_misses + replayReport.decision_misses}` +
          `${replayReport.unused_model_calls.length + replayReport.unused_tool_calls.length > 0
            ? `, ${replayReport.unused_model_calls.length + replayReport.unused_tool_calls.length} unused recorded row(s)`
            : ""}`,
      );
    }
    if (file.findings.length === 0 && (state.findings?.length ?? 0) > 0) {
      console.log(
        mergePool
          ? `[bench] note: ${state.findings?.length} finding(s) survived the pipeline but none serialized — every kept finding was a verified non-issue or lacked a resolvable anchor or message (no line guessed)`
          : `[bench] note: ${state.findings?.length} finding(s) survived the pipeline but the narrator posted no inline comments — the findings file is empty because every anchor was folded into the summary`,
      );
    }
    return {
      findingsPath: inputs.outPath,
      file,
      skippedInlines: skipped,
      unanchoredInlines,
      rawFindings,
      keptFindingsCount: pool.kept,
      keptWithAnchor: pool.keptWithAnchor,
      serializedFindings: file.findings.length,
      wallMs,
      usage,
      usagePath,
    };
  } finally {
    clearTimeout(deadline);
    // #1004: the replay key is a marker, not a credential; do not leave
    // one behind per replayed pull request.
    if (opts.replay) {
      await fsImpl.rm(keyPath, { force: true }).catch((err: unknown) => {
        console.error(
          `[bench] replay key cleanup failed (${keyPath}): ${err instanceof Error ? err.message : err}`,
        );
      });
    }
  }
}

// The findings file name helper is re-exported so scripts import one
// module for both the name and the shape.
export { findingsKey };

// --- main -----------------------------------------------------------------------

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runBenchAdapter(process.env)
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      console.error(`[bench] failed: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    });
}
