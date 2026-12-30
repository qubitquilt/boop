// BOOP-573 (#1083): the coding runner — takes one durable plan item,
// writes the change, hard-gates on the repository's own tests, pushes
// to the branch the plan item declares, and opens the pull request
// against the repository default branch.
//
// The trust envelope (recorded 2026-12-24 in
// docs/references/2026-12-24-coding-trust-envelope.md) is enforced
// here, structurally:
//   - Branch policy: the push refspec is built only from the declared
//     branch via fixPushRefspec, and freeze refuses the default
//     branch, any protected branch, and any unsafe branch name before
//     the writer spends anything.
//   - Approval gates: none inside the run. The hard gate is the
//     repository's tests — a failing suite ships nothing.
//   - Cost: the run's cost is reported against the plan (success or
//     failed gate alike) via POST /api/runs/{id}/coding-result; the
//     receiver enforces the plan's own cap at dispatch.
//
// Stage shape mirrors planning.ts: deterministic orchestration with
// injectable writer / test-runner / ship steps, dashboard stage
// records, and env-loaded inputs for Job mode.

import { execFile as nodeExecFile } from "node:child_process";
import { readFile as nodeReadFile } from "node:fs/promises";
import { promisify } from "node:util";
import { fixPushRefspec, isSafeFixBranch } from "./autofix_ship.ts";
import {
  postCodingResult,
  postStage,
  postStatus as postDashboardStatus,
} from "./dashboard.ts";
import { callModel as defaultCallModel } from "./llm/call.ts";
import { stripOpenRouterPrefix } from "./openrouter/telemetry.ts";
import { stripTrailingChars } from "./strings.ts";
import { buildAgentTools, runGuardedShellCommand } from "./tools.ts";
import type {
  CallDeps,
  CallResult,
  Ctx,
  ExecFileLike,
  FetchLike,
} from "../types.ts";

export type CodingStageId =
  | "freeze-plan-item"
  | "write-change"
  | "run-tests"
  | "ship-pr";

export type CodingPlanItemInput = {
  id: string;
  plan_id: string;
  ticket_id?: string;
  title: string;
  branch: string;
  scope: string;
  definition_of_done: string;
  state?: string;
  // feedback carries review findings on a foreman iteration round
  // (BOOP-574, #1084): the coder addresses it on top of the scope.
  feedback?: string;
};

export type CodingInput = {
  planItem: CodingPlanItemInput;
  owner: string;
  repo: string;
  defaultBranch: string;
  protectedBranches?: string[];
  repoDir: string;
  testCommand?: string;
};

export type CodingStageRecord = {
  id: CodingStageId;
  status: "passed" | "failed";
  deliverable: string;
  detail: string;
};

export type CodingResultPayload = {
  plan_id: string;
  plan_item_id: string;
  owner: string;
  repo: string;
  pr_number?: number;
  pr_url?: string;
  cost_usd: number;
};

export type CodingWorkflowResult = {
  stages: CodingStageRecord[];
  branch: string;
  testCommand: string | null;
  testsPassed: boolean;
  pushed: boolean;
  prNumber: number;
  prUrl: string;
  costUsd: number;
  resultPosted: boolean;
};

export type CodingFs = {
  readFile: (path: string, encoding: string) => Promise<string>;
};

export type CodingDeps = {
  fetchImpl: FetchLike;
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  execFile?: ExecFileLike;
  fs?: CodingFs;
  env?: Record<string, string | undefined>;
  paths?: { repoDir: string };
  callModel?: (prompt: string, deps: CallDeps) => Promise<CallResult>;
  githubToken?: string;
  githubBaseUrl?: string;
};

export type CodingWorkflowOptions = {
  writeChange?: (
    input: CodingInput,
    repoDir: string,
  ) => Promise<{ costUsd?: number; summary?: string }>;
  runRepoTests?: (
    repoDir: string,
    command: string,
  ) => Promise<{ exitCode: number; output: string }>;
  pushBranch?: (repoDir: string, branch: string) => Promise<void>;
  createPullRequest?: (request: {
    owner: string;
    repo: string;
    head: string;
    base: string;
    title: string;
    body: string;
  }) => Promise<{ number: number; url: string }>;
  testCommand?: string;
};

export class CodingValidationError extends Error {
  readonly code: "invalid_item" | "branch_refused";
  constructor(code: "invalid_item" | "branch_refused", message: string) {
    super(message);
    this.name = "CodingValidationError";
    this.code = code;
  }
}

// The branch policy guard (trust envelope decision 1). The declared
// branch must be a safe branch name, must not be the repository
// default branch, and must not be protected. Anything else is refused
// before the writer runs.
export function validateCodingBranch(
  branch: string,
  opts: { defaultBranch: string; protectedBranches?: readonly string[] },
): { ok: true } | { ok: false; reason: string } {
  const declared = (branch || "").trim();
  if (!declared) {
    return { ok: false, reason: "the plan item declares no branch; refusing to push" };
  }
  if (!isSafeFixBranch(declared)) {
    return { ok: false, reason: `refusing to push: ${JSON.stringify(declared)} is not a safe branch name` };
  }
  const defaultBranch = (opts.defaultBranch || "").trim();
  if (defaultBranch && declared === defaultBranch) {
    return {
      ok: false,
      reason: `refusing to push: ${JSON.stringify(declared)} is the repository default branch`,
    };
  }
  const protectedBranches = (opts.protectedBranches ?? []).map((b) => b.trim()).filter(Boolean);
  if (protectedBranches.includes(declared)) {
    return {
      ok: false,
      reason: `refusing to push: ${JSON.stringify(declared)} is a protected branch`,
    };
  }
  return { ok: true };
}

// The one refspec the coder may push. Built only from the declared
// branch after the guard passes; a refused branch throws here too, so
// no caller can push to an undeclared, default, or protected branch.
export function codingPushRefspec(
  declaredBranch: string,
  opts: { defaultBranch: string; protectedBranches?: readonly string[] },
): string {
  const guard = validateCodingBranch(declaredBranch, opts);
  if (!guard.ok) {
    throw new CodingValidationError("branch_refused", guard.reason);
  }
  return fixPushRefspec(declaredBranch.trim());
}

function validatePlanItem(item: CodingPlanItemInput): void {
  const required: Array<[string, string]> = [
    ["id", item.id || ""],
    ["plan_id", item.plan_id || ""],
    ["title", item.title || ""],
    ["branch", item.branch || ""],
    ["scope", item.scope || ""],
    ["definition_of_done", item.definition_of_done || ""],
  ];
  for (const [field, value] of required) {
    if (!value.trim()) {
      throw new CodingValidationError(
        "invalid_item",
        `plan item must include a non-empty ${field}`,
      );
    }
  }
}

const nodeExecFileAsync = promisify(nodeExecFile);

export const defaultExecFile: ExecFileLike = async (cmd, args, opts) => {
  const options = (opts ?? {}) as { cwd?: string; timeout?: number; env?: Record<string, string> };
  try {
    const result = await nodeExecFileAsync(cmd, args, {
      cwd: options.cwd,
      timeout: options.timeout,
      env: options.env,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? "") };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; code?: unknown };
    const exitCode = typeof e.code === "number" ? e.code : 1;
    return {
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? err),
      exitCode,
    };
  }
};

export const defaultCodingFs: CodingFs = {
  readFile: (path, encoding) => nodeReadFile(path, encoding as BufferEncoding),
};

async function readOrNull(fs: CodingFs, path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, "utf8");
  } catch {
    return null;
  }
}

// Detect the repository's own test command: a Makefile `test` target,
// else an npm test script, else `go test ./...` for a Go module. No
// detectable command means the hard gate cannot pass — the coder
// ships nothing rather than guessing.
export async function detectRepoTestCommand(
  repoDir: string,
  fs: CodingFs,
): Promise<string | null> {
  const base = stripTrailingChars(repoDir, "/");
  const makefile = await readOrNull(fs, `${base}/Makefile`);
  // GNU Make assignment forms (`test =`, `test :=`, `test ::=`,
  // `test :::=`) must not be mistaken for a `test:` / `test::` target.
  if (makefile && makefile.split("\n").some((line) => /^test\s*:(?!:?[=:]?=)/.test(line))) {
    return "make test";
  }
  const pkgRaw = await readOrNull(fs, `${base}/package.json`);
  if (pkgRaw) {
    try {
      const pkg = JSON.parse(pkgRaw) as { scripts?: Record<string, unknown> };
      if (typeof pkg.scripts?.test === "string" && pkg.scripts.test.trim()) {
        return "npm test";
      }
    } catch {
      // A malformed package.json is not a test command.
    }
  }
  if ((await readOrNull(fs, `${base}/go.mod`)) !== null) {
    return "go test ./...";
  }
  return null;
}

export function buildCodingPrompt(item: CodingPlanItemInput): string {
  const lines = [
    `Implement this plan item in the current repository checkout.`,
    ``,
    `Title: ${item.title}`,
    ``,
    `Scope:`,
    item.scope,
    ``,
    `Definition of done:`,
    item.definition_of_done,
  ];
  const feedback = (item.feedback ?? "").trim();
  if (feedback) {
    lines.push(``, `Review feedback to address:`, feedback);
  }
  lines.push(
    ``,
    `Edit only the files the scope describes. Do not commit, push, or open pull requests; the ship stage does that after the test gate passes.`,
  );
  return lines.join("\n");
}

const CODING_SYSTEM = [
  "You are the BoopPr coding runner. You write the change a stored plan item describes, in the current repository checkout.",
  "Use the file tools to read before editing and to make the smallest change that satisfies the definition of done.",
  "Do not commit, push, branch, or run destructive shell commands.",
  "When the change is written, reply with a short summary of what changed.",
].join("\n");

async function defaultWriteChange(
  input: CodingInput,
  deps: CodingDeps,
): Promise<{ costUsd?: number; summary?: string }> {
  const execFile = deps.execFile ?? defaultExecFile;
  const fs = deps.fs ?? defaultCodingFs;
  const repoDir = deps.paths?.repoDir ?? input.repoDir;
  let tools: unknown[] = [];
  try {
    tools = buildAgentTools(
      {},
      { paths: { repoDir }, execFile, fs, env: deps.env } as Parameters<typeof buildAgentTools>[1],
      { surface: "fixer" },
    ) as unknown[];
  } catch {
    tools = [];
  }
  const env = deps.env ?? {};
  const call = deps.callModel ?? defaultCallModel;
  const result = await call(buildCodingPrompt(input.planItem), {
    ...(deps as unknown as CallDeps),
    env,
    model: stripOpenRouterPrefix(env.OPENROUTER_MODEL || ""),
    stage: "coding",
    system: CODING_SYSTEM,
    tools,
    timeoutMs: 25 * 60_000,
    stepCap: 25,
  });
  const usage = (result?.usage ?? {}) as Record<string, unknown>;
  const cost = usage["cost"];
  return {
    costUsd: typeof cost === "number" && Number.isFinite(cost) ? cost : 0,
    summary: result?.text ?? "",
  };
}

async function defaultRunRepoTests(
  repoDir: string,
  command: string,
  deps: CodingDeps,
): Promise<{ exitCode: number; output: string }> {
  const res = await runGuardedShellCommand(
    deps.execFile ?? defaultExecFile,
    repoDir,
    command,
    { timeoutMs: 10 * 60_000, outputCapBytes: 20_000 },
    "fixer",
  );
  const output = `${res.stdout}\n${res.stderr}`.trim();
  return { exitCode: res.exitCode, output: output.slice(-4_000) };
}

async function gitOrThrow(
  execFile: ExecFileLike,
  repoDir: string,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  const res = await execFile("git", args, { cwd: repoDir, timeout: timeoutMs });
  if (res.exitCode && res.exitCode !== 0) {
    throw new Error(
      `git ${args[0]} failed (${res.exitCode}): ${(res.stderr || res.stdout || "").trim().slice(0, 500)}`,
    );
  }
  return res.stdout ?? "";
}

export async function defaultPushBranch(
  repoDir: string,
  branch: string,
  input: CodingInput,
  execFile: ExecFileLike,
): Promise<void> {
  const refspec = codingPushRefspec(branch, {
    defaultBranch: input.defaultBranch,
    protectedBranches: input.protectedBranches,
  });
  await gitOrThrow(execFile, repoDir, ["add", "-A"], 60_000);
  const status = await gitOrThrow(execFile, repoDir, ["status", "--porcelain"], 60_000);
  if (!status.trim()) {
    throw new Error("the coding run wrote no changes; nothing to ship");
  }
  const message = [
    `boop(coding): ${input.planItem.title}`,
    ``,
    `Plan item ${input.planItem.id} (plan ${input.planItem.plan_id})`,
  ].join("\n");
  await gitOrThrow(
    execFile,
    repoDir,
    [
      "-c",
      "user.name=BoopPr[bot]",
      "-c",
      "user.email=BoopPr[bot]@users.noreply.github.com",
      "commit",
      "-m",
      message,
    ],
    60_000,
  );
  await gitOrThrow(execFile, repoDir, ["push", "origin", refspec], 120_000);
}

export async function defaultCreatePullRequest(
  input: CodingInput,
  deps: CodingDeps,
): Promise<{ number: number; url: string }> {
  const token = deps.githubToken ?? "";
  if (!token) {
    throw new Error("no GitHub token available to open the pull request");
  }
  const base = stripTrailingChars(deps.githubBaseUrl || "https://api.github.com", "/");
  const { owner, repo } = input;
  // Iteration rounds (BOOP-574, #1084): the declared branch may
  // already carry an open pull request from the first coding run.
  // Reuse it instead of failing creation — the push that precedes
  // this call has already updated the branch the PR reads.
  const headBranch = input.planItem.branch.trim();
  try {
    const listUrl = `${base}/repos/${owner}/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${headBranch}`)}`;
    const listRes = await deps.fetchImpl(listUrl, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
      },
    });
    if (listRes.status < 300) {
      const listed = JSON.parse(await listRes.text()) as Array<{
        number?: unknown;
        html_url?: unknown;
      }>;
      const first = Array.isArray(listed) ? listed[0] : undefined;
      if (
        first &&
        typeof first.number === "number" &&
        typeof first.html_url === "string" &&
        first.html_url
      ) {
        return { number: first.number, url: first.html_url };
      }
    }
  } catch {
    // Lookup is best-effort: fall through to creation below.
  }
  const body = [
    `Opened by the BoopPr coding runner.`,
    ``,
    `Plan item: ${input.planItem.id} (plan ${input.planItem.plan_id}${input.planItem.ticket_id ? `, ticket ${input.planItem.ticket_id}` : ""})`,
    ``,
    `Definition of done: ${input.planItem.definition_of_done}`,
  ].join("\n");
  const res = await deps.fetchImpl(`${base}/repos/${owner}/${repo}/pulls`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      title: `boop: ${input.planItem.title}`,
      head: input.planItem.branch.trim(),
      base: input.defaultBranch.trim(),
      body,
    }),
  });
  const text = await res.text();
  if (res.status >= 300) {
    throw new Error(`opening the pull request failed (${res.status}): ${text.slice(0, 500)}`);
  }
  let parsed: { number?: unknown; html_url?: unknown } = {};
  try {
    parsed = JSON.parse(text) as { number?: unknown; html_url?: unknown };
  } catch {
    throw new Error("opening the pull request returned an unparsable response");
  }
  const number = typeof parsed.number === "number" ? parsed.number : 0;
  const url = typeof parsed.html_url === "string" ? parsed.html_url : "";
  if (!number || !url) {
    throw new Error("opening the pull request returned no PR number or URL");
  }
  return { number, url };
}

/**
 * Orchestrate the coding workflow: freeze-plan-item (branch guard),
 * write-change, run-tests (hard gate), ship-pr (push to the declared
 * branch, open the PR against the default branch), and report the
 * outcome against the plan.
 */
export async function runCodingWorkflow(
  input: CodingInput,
  ctx: Pick<Ctx, "dashboardUrl" | "dashboardToken" | "jobName">,
  deps: CodingDeps,
  options: CodingWorkflowOptions = {},
): Promise<CodingWorkflowResult> {
  const stages: CodingStageRecord[] = [];
  const item = input.planItem;
  const guardOpts = {
    defaultBranch: input.defaultBranch,
    protectedBranches: input.protectedBranches,
  };
  const result: CodingWorkflowResult = {
    stages,
    branch: (item.branch || "").trim(),
    testCommand: null,
    testsPassed: false,
    pushed: false,
    prNumber: 0,
    prUrl: "",
    costUsd: 0,
    resultPosted: false,
  };

  const reportStage = async (
    id: CodingStageId,
    status: "running" | "passed" | "failed",
    detail: string,
  ): Promise<void> => {
    deps.log(id, detail, {
      status,
      plan_id: item.plan_id,
      plan_item_id: item.id,
      branch: result.branch,
    });
    if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
      await postStage(id, ctx as Ctx, deps, { status });
    }
  };

  const reportResult = async (): Promise<boolean> => {
    if (!(ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName)) return false;
    if (!item.plan_id || !item.id) return false;
    return postCodingResult(
      {
        plan_id: item.plan_id,
        plan_item_id: item.id,
        owner: input.owner,
        repo: input.repo,
        ...(result.prNumber > 0
          ? { pr_number: result.prNumber, pr_url: result.prUrl }
          : {}),
        cost_usd: result.costUsd,
      },
      ctx as Ctx,
      deps,
    );
  };

  const failWithRecordedCost = async (
    stageId: CodingStageId,
    deliverable: string,
    detail: string,
  ): Promise<CodingWorkflowResult> => {
    stages.push({ id: stageId, status: "failed", deliverable, detail });
    await reportStage(stageId, "failed", detail);
    result.resultPosted = await reportResult();
    if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
      await postDashboardStatus("failed", ctx as Ctx, deps, detail);
    }
    return result;
  };

  if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
    await postDashboardStatus("running", ctx as Ctx, deps);
  }

  // Stage 1: freeze-plan-item — validate the item and the branch
  // policy before any spend.
  await reportStage("freeze-plan-item", "running", "validating the plan item and its branch");
  try {
    validatePlanItem(item);
    const guard = validateCodingBranch(item.branch, guardOpts);
    if (!guard.ok) {
      throw new CodingValidationError("branch_refused", guard.reason);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stages.push({
      id: "freeze-plan-item",
      status: "failed",
      deliverable: "frozen-plan-item",
      detail: msg,
    });
    await reportStage("freeze-plan-item", "failed", msg);
    if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
      await postDashboardStatus("failed", ctx as Ctx, deps, msg);
    }
    throw err;
  }
  stages.push({
    id: "freeze-plan-item",
    status: "passed",
    deliverable: "frozen-plan-item",
    detail: `plan item ${item.id} branch ${result.branch} cleared (default ${input.defaultBranch.trim() || "unknown"} excluded)`,
  });
  await reportStage("freeze-plan-item", "passed", stages[stages.length - 1]!.detail);

  // Stage 2: write-change.
  await reportStage("write-change", "running", "writing the change the plan item describes");
  try {
    const written = options.writeChange
      ? await options.writeChange(input, input.repoDir)
      : await defaultWriteChange(input, deps);
    const cost = written.costUsd ?? 0;
    result.costUsd += typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return failWithRecordedCost("write-change", "written-change", `writer failed: ${msg}`);
  }
  stages.push({
    id: "write-change",
    status: "passed",
    deliverable: "written-change",
    detail: `change written for plan item ${item.id}`,
  });
  await reportStage("write-change", "passed", stages[stages.length - 1]!.detail);

  // Stage 3: run-tests — the hard gate. Nothing ships unless the
  // repository's own tests pass on the written tree.
  await reportStage("run-tests", "running", "running the repository's own tests");
  const fs = deps.fs ?? defaultCodingFs;
  const testCommand =
    options.testCommand ||
    input.testCommand ||
    (await detectRepoTestCommand(input.repoDir, fs));
  result.testCommand = testCommand;
  if (!testCommand) {
    return failWithRecordedCost(
      "run-tests",
      "repo-tests-passed",
      "no test command detected for this repository; the hard gate cannot pass, shipping nothing",
    );
  }
  let testOutcome: { exitCode: number; output: string };
  try {
    testOutcome = options.runRepoTests
      ? await options.runRepoTests(input.repoDir, testCommand)
      : await defaultRunRepoTests(input.repoDir, testCommand, deps);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return failWithRecordedCost(
      "run-tests",
      "repo-tests-passed",
      `test command ${JSON.stringify(testCommand)} could not run: ${msg}`,
    );
  }
  if (testOutcome.exitCode !== 0) {
    return failWithRecordedCost(
      "run-tests",
      "repo-tests-passed",
      `repository tests failed (exit ${testOutcome.exitCode}) via ${JSON.stringify(testCommand)}; shipping nothing`,
    );
  }
  result.testsPassed = true;
  stages.push({
    id: "run-tests",
    status: "passed",
    deliverable: "repo-tests-passed",
    detail: `repository tests passed via ${JSON.stringify(testCommand)}`,
  });
  await reportStage("run-tests", "passed", stages[stages.length - 1]!.detail);

  // Stage 4: ship-pr — push only to the declared branch, open the PR
  // against the default branch, record the outcome against the plan.
  await reportStage("ship-pr", "running", "pushing to the declared branch and opening the pull request");
  try {
    const execFile = deps.execFile ?? defaultExecFile;
    const pushBranch =
      options.pushBranch ??
      ((repoDir: string, branch: string) => defaultPushBranch(repoDir, branch, input, execFile));
    await pushBranch(input.repoDir, result.branch);
    result.pushed = true;
    const createPullRequest =
      options.createPullRequest ??
      (() => defaultCreatePullRequest(input, deps));
    const pr = await createPullRequest({
      owner: input.owner,
      repo: input.repo,
      head: result.branch,
      base: input.defaultBranch.trim(),
      title: `boop: ${item.title}`,
      body: `Opened by the BoopPr coding runner for plan item ${item.id}.`,
    });
    result.prNumber = pr.number;
    result.prUrl = pr.url;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return failWithRecordedCost("ship-pr", "pull-request", `ship failed: ${msg}`);
  }
  result.resultPosted = await reportResult();
  stages.push({
    id: "ship-pr",
    status: "passed",
    deliverable: "pull-request",
    detail: `pushed ${result.branch}; opened PR #${result.prNumber} against ${input.defaultBranch.trim()}; outcome persisted=${result.resultPosted}`,
  });
  await reportStage("ship-pr", "passed", stages[stages.length - 1]!.detail);

  if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
    await postDashboardStatus("succeeded", ctx as Ctx, deps);
  }
  return result;
}

function parseJsonEnv<T>(raw: string | undefined, fallback: T): T {
  if (!raw || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Parse coding inputs from runner Job environment variables when the
 * runner executes under the `coding` profile (`BOOP_PROFILE=coding` /
 * `BOOP_RUNNER_PROFILE=coding` / `BOOP_WORKFLOW_NAME=coding`).
 */
export function loadCodingInputFromEnv(env: NodeJS.ProcessEnv): CodingInput {
  const item = parseJsonEnv<CodingPlanItemInput>(env.BOOP_CODING_PLAN_ITEM_JSON, {
    id: "",
    plan_id: "",
    title: "",
    branch: "",
    scope: "",
    definition_of_done: "",
  });
  const protectedBranches = (env.BOOP_PROTECTED_BRANCHES || "")
    .split(",")
    .map((b) => b.trim())
    .filter(Boolean);
  return {
    planItem: {
      id: (item.id || "").trim(),
      plan_id: (item.plan_id || "").trim(),
      ticket_id: (item.ticket_id || "").trim() || undefined,
      title: (item.title || "").trim(),
      branch: (item.branch || "").trim(),
      scope: item.scope || "",
      definition_of_done: item.definition_of_done || "",
      state: item.state,
      feedback: (item.feedback || "").trim() || undefined,
    },
    owner: (env.BOOP_REPO_OWNER || env.PR_OWNER || "").trim(),
    repo: (env.BOOP_REPO_NAME || env.PR_REPO || "").trim(),
    defaultBranch: (env.BOOP_DEFAULT_BRANCH || env.PR_BASE_REF || "main").trim(),
    protectedBranches,
    repoDir: (env.BOOP_REPO_DIR || "/work/repo").trim(),
    testCommand: (env.BOOP_CODING_TEST_COMMAND || "").trim() || undefined,
  };
}

export async function runCodingMode(
  env: NodeJS.ProcessEnv,
  deps: {
    fetchImpl?: FetchLike;
    log: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
    errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
    execFile?: ExecFileLike;
    fs?: CodingFs;
    callModel?: (prompt: string, deps: CallDeps) => Promise<CallResult>;
    githubToken?: string;
  },
  options: CodingWorkflowOptions = {},
): Promise<CodingWorkflowResult> {
  const input = loadCodingInputFromEnv(env);
  const fs = deps.fs ?? defaultCodingFs;
  let githubToken = deps.githubToken;
  if (githubToken === undefined && env.BOOP_GITHUB_TOKEN_PATH) {
    const raw = await readOrNull(fs, env.BOOP_GITHUB_TOKEN_PATH);
    githubToken = raw ? raw.trim() : "";
  }
  const ctx = {
    dashboardUrl: stripTrailingChars(env.BOOP_DASHBOARD_URL || "", "/"),
    dashboardToken: env.BOOP_DASHBOARD_TOKEN || "",
    jobName: env.BOOP_JOB_NAME || "",
  };
  return runCodingWorkflow(
    input,
    ctx,
    {
      fetchImpl: deps.fetchImpl ?? (fetch as unknown as FetchLike),
      log: deps.log,
      errlog: deps.errlog,
      execFile: deps.execFile,
      fs,
      env: env as Record<string, string | undefined>,
      paths: { repoDir: input.repoDir },
      callModel: deps.callModel,
      githubToken,
    },
    options,
  );
}
