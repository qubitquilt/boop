// Boop runner.
//
// Orchestrates one PR review:
//   1. Reads the GitHub App private key and OpenRouter API key from
//      their mounted Secret files (not env — env is visible to a
//      prompt-injected LLM via /proc/self/environ).
//   2. Walks the staged workflow (handshake → fetch → sniff →
//      summary → inlines) defined in `./lib/workflow.ts`.
//   3. PATCHes the status comment at each stage with the latest
//      emoji + message.
//   4. Posts the review body to the PR as a single comment, plus
//      the line-specific inline comments.
//
// Structure: this file is the orchestrator. The work is in
// `./lib/*.ts` (config, log, security, git, openrouter, github,
// dashboard, workflow). Each lib module accepts a `ctx` (loaded
// config) and a `deps` bundle so the whole pipeline is
// unit-testable without env vars, real Octokit, real network, or
// real `git`.

import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  configureResolvedSkills,
  configureResolvedBundles,
  resolvedBundleMenu,
} from "./lib/experts/registry.ts";
import { configurePRTypeExperts } from "./lib/experts/pr_type_pools.ts";

import { loadConfig } from "./lib/config.ts";
import { useTokenadeDir } from "./lib/tokenade_cli.ts";
import { resolveCeiling } from "./lib/range_partition.ts";
import { makeLogger, type LogWriter } from "./lib/log.ts";
import { OctokitSlot, StatusCommentSlot } from "./lib/slots.ts";
import { assertSafeRef, assertSafeSha, readSecretFile } from "./lib/security.ts";
import { createCleanupRegistry, createCredentialPaths, cloneRepo } from "./lib/git.ts";
import { runStages } from "./lib/workflow.ts";
import { runSteLint as defaultRunSteLint } from "./lib/ste-lint-runner.ts";
import {
  applyInlineModelsDoc,
  loadAgentSettings,
} from "./lib/agents_config.ts";
import {
  makeCustomExpert,
  parseCustomSkillsDoc,
} from "./lib/experts.ts";
import { mergeExpertOverrides } from "./lib/expert-overrides.ts";
import {
  AUTOFIX_POSTING_HEADROOM_MS,
  STE_POLISHER_TIMEOUT_MS,
  autoFixWorstCaseMs,
  stePolisherWorstCaseMs,
} from "./lib/config.ts";
import { stePolisherAttemptMs, stePolisherFinalGateMs } from "./lib/ste-lint-runner.ts";
import { FLAG_AUTO_FIX, isEnabled } from "./lib/flags.ts";
import { runInitMode } from "./lib/init_mode.ts";

import {
  postStatus,
  ensureStatusComment,
  readWorkflowState,
  writeWorkflowState,
  fetchCurrentPRHead,
} from "./lib/github.ts";
import {
  fetchDurableStageState,
  writeDurableStageState,
} from "./lib/workflow_state.ts";
import {
  acquireReviewAttempt,
  applyAttemptAcquisition,
} from "./lib/attempt.ts";
import {
  formatHaltReason,
  loadWorkflowDefinition,
} from "./lib/workflow_definition.ts";
import {
  compareAttemptFindings,
  fetchAttemptFindings,
  recordAttemptComparison,
} from "./lib/attempt_compare.ts";
import {
  postStatus as postDashboardStatus,
  postTelemetry,
  postLensTelemetry,
  postFindings,
  postPriorFindings,
  postRunStats,
  startHeartbeat,
} from "./lib/dashboard.ts";
import { buildRunStatsBody } from "./lib/run-stats.ts";
import { runRetroMode } from "./lib/retro/run.ts";
import { runTriageMode } from "./lib/triage.ts";
import { runPlanningMode } from "./lib/planning.ts";
import { runCodingMode } from "./lib/coding.ts";
import { runLearningMode } from "./lib/learning.ts";
import { runForemanMode } from "./lib/foreman.ts";
import {
  createArtifactsRuntime,
  postRunnerArtifactsIfAny,
} from "./lib/artifacts.ts";
import { buildSummaryArtifact } from "./lib/summary_artifact.ts";
import { createRunEventSink } from "./lib/run_events.ts";
import { closeEngine } from "./lib/llm/host.ts";
import type { Ctx, Deps, FetchLike, FsLike, OctokitLike, Overrides, State } from "./types.ts";

const execFileAsync = promisify(execFile);

type RunOverrides = Overrides & Partial<Pick<Deps,
  "fs" | "execFile" | "fetchImpl" | "spawnFn" | "getOctokit"
  | "sleep" | "stageMaxAttempts" | "cloneRepo" | "expertOverrides"
  // #1004: a recorded replay reaches callModel and the tool executors
  // through the shared deps bag. A caller supplies it only for a
  // benchmark/dev replay; the Job path never sets it.
  | "replay"
  // BOOP-90: the decision test seams. `decide` injects canned
  // answers; `decideLensTelemetry` supplies the collector when a
  // caller (a test, the local review CLI) wants to read the rows
  // directly instead of letting the flush post them.
  | "decide" | "decideLensTelemetry"
>> & {
  runInitMode?: typeof runInitMode;
  // BOOP-169: the logger's stdout writer. Production leaves this unset,
  // so makeLogger writes each line synchronously to fd 1. Tests pass a
  // capture function to assert the delivered waterfall. It reaches the
  // review, init, and retro loggers; the fatal path after run() rejects
  // has no overrides to thread and keeps the default writer.
  logWriter?: LogWriter;
};

function makeDeps(
  ctx: Ctx,
  log: { log: (stage: string, msg: string, extra?: Record<string, unknown>) => void; errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void },
  cleanup: ReturnType<typeof createCleanupRegistry>,
  credentialPaths: { netrc: string; gitconfig: string },
): Deps {
  const octokitSlot = new OctokitSlot();
  const statusCommentSlot = new StatusCommentSlot(ctx.statusCommentId);
  // Log accumulator for the run.jsonl artifact. Every log
  // call appends the JSON-encoded line so an operator
  // reading the artifact 30 minutes later sees the exact
  // call sequence (model, promptBytes, reasoning chunks,
  // expert failures, etc.) without correlating stdout
  // timestamps by hand. The accumulator is shared across
  // both the structured logger (stdout) and the artifact
  // writer (run.jsonl).
  const runLog: string[] = [];
  const wrapLog = (
    level: "INFO" | "ERROR",
  ): ((stage: string, msg: string, extra?: Record<string, unknown>) => void) =>
    (stage, msg, extra) => {
      const base = {
        level,
        stage,
        msg,
        pr: `${ctx.prOwner}/${ctx.prRepo}#${ctx.prNumber}`,
        sha: ctx.prHeadSha,
      };
      const line = JSON.stringify({ ...base, ...(extra || {}) });
      runLog.push(line);
      if (level === "INFO") log.log(stage, msg, extra);
      else log.errlog(stage, msg, extra);
    };
  // Wrapped loggers — every log line is also appended to
  // runLog so the artifact carries run.jsonl alongside
  // stdout.
  const logInfo = wrapLog("INFO");
  const logErr = wrapLog("ERROR");
  const patchStatusWithCtx = (stage: string, detail?: string) =>
    postStatus(stage, detail, statusCommentSlot.applyTo(ctx), {
      log: logInfo,
      errlog: logErr,
      octokit: octokitSlot.get(),
    });
  const postStatusWrapper = async (stage: string, detail?: string) => {
    if (!octokitSlot.isReady()) {
      logInfo("status", "skip (no octokit yet)", { stage });
      return;
    }
    await ensureStatusComment(
      octokitSlot.get(),
      ctx,
      { log: logInfo, errlog: logErr },
      statusCommentSlot as unknown as { value: number | null },
      ctx.triggeredBy || null,
    );
    await patchStatusWithCtx(stage, detail);
  };
  return {
    fs: fs as unknown as Deps["fs"],
    execFile: execFileAsync,
    spawnFn: spawn,
    fetchImpl: fetch as unknown as FetchLike,
    fetch: fetch as unknown as FetchLike,
    OctokitCtor: undefined,
    env: { OPENROUTER_API_KEY: "" } as Deps["env"],
    paths: {
      repoDir: ctx.repoDir,
      configSrc: ctx.configSrc,
      ...credentialPaths,
    },
    cleanup: cleanup as unknown as Deps["cleanup"],
    log: logInfo,
    errlog: logErr,
    runLog,
    setOctokit: (octokit: OctokitLike | null) => octokitSlot.set(octokit),
    getOctokit: () => octokitSlot.get(),
    currentCtx: () => statusCommentSlot.applyTo(ctx),
    postStatus: postStatusWrapper,
    cloneRepo: (token, c, d) => cloneRepo(token, c, d),
  };
}

export async function run(
  env: NodeJS.ProcessEnv = process.env,
  overrides: RunOverrides = {},
): Promise<State> {
  try {
    return await runMode(env, overrides);
  } finally {
    // Session cleanup alone leaves the embedded host's timers alive.
    // Release the process-wide host after any mode completes or fails.
    await closeEngine();
  }
}

async function runMode(env: NodeJS.ProcessEnv, overrides: RunOverrides): Promise<State> {
  // BOOP-14: tenant-repo onboarding init mode. The
  // receiver's onboarding helper (apps/receiver/internal/
  // webhook/onboarding.go) submits an init Job with
  // BOOP_INIT_MODE=1; the orchestrator short-circuits
  // every LLM stage and runs the heavy clone + LFS
  // pull into the PVC. Once the working tree is ready
  // the init path POSTs the receiver's internal
  // /api/internal/onboarding/{tenant}/{owner}/{name}/complete
  // route to flip tenant_repos.onboarding_state from
  // "provisioning" to "ready". The init mode shares the
  // runner image so a toolchain bump (BOOP-9) rolls
  // the init path along with the review path.
  if (env.BOOP_INIT_MODE === "1") {
    const initCtx = loadConfig(env);
    const log = makeLogger(initCtx, overrides.logWriter);
    const cleanup = createCleanupRegistry({ errlog: log.errlog });
    const initFs = (overrides.fs as unknown as FsLike) ?? (fs as unknown as FsLike);
    let installToken = env.BOOP_INSTALLATION_TOKEN || env.BOOP_LOCAL_INSTALLATION_TOKEN || "";
    if (!installToken) {
      // Production init Jobs carry the narrowed installation token as
      // a mounted file (BOOP-564), never a GitHub token in the Job
      // spec and never the App key. Local runs can still supply a
      // token via the env vars above.
      installToken = await readSecretFile(
        "GITHUB_TOKEN",
        initCtx.githubTokenPath,
        initFs,
      );
    }
    const credentialPaths = await createCredentialPaths(cleanup, env.BOOP_WORKDIR || "/work/repo");
    try {
      const runInit = overrides.runInitMode ?? runInitMode;
      await runInit({
        ctx: initCtx,
        fs: initFs,
        execFile: (overrides.execFile as typeof execFileAsync) ?? execFileAsync,
        paths: {
          repoDir: env.BOOP_WORKDIR || "/work/repo",
          ...credentialPaths,
        },
        installationToken: installToken,
        dashboardUrl: initCtx.dashboardUrl || "",
        dashboardToken: initCtx.dashboardToken || "",
        tenantId: env.BOOP_TENANT_ID || "",
        jobName: initCtx.jobName || "",
        log: log.log,
        errlog: log.errlog,
      });
      // Init failures must propagate to the Job.
      return {} as State;
    } finally {
      await cleanup.runAll();
    }
  }

  // BOOP-101: the retrospective mode. The receiver's sampler
  // (BOOP-99) submits a Job with BOOP_RETRO_MODE=1 that
  // deep-dives one COMPLETED review run's artifacts for how
  // effective the review was, and POSTs the result (BOOP-102).
  //
  // It shares this image for the same reason the init mode
  // does: a toolchain bump (BOOP-9) rolls the retro path
  // along with the review path, with no new image and no new
  // digest to track through ArgoCD.
  //
  // Placed after the init branch and BEFORE the review
  // branch's loadConfig, so an unset BOOP_RETRO_MODE leaves
  // the review path byte-identical.
  if (env.BOOP_RETRO_MODE === "1") {
    const retroCtx = loadConfig(env);
    const retroLog = makeLogger(retroLoggerCtx(env), overrides.logWriter);
    const retroCleanup = createCleanupRegistry({ errlog: retroLog.errlog });
    // A throw on failure is load-bearing, exactly as init mode does: K8s
    // surfaces the failed Job, and there is no runs row to update.
    await runRetroMode({
      ctx: retroCtx,
      env,
      log: retroLog.log,
      errlog: retroLog.errlog,
      cleanup: retroCleanup,
      fetchImpl: overrides.fetchImpl as never,
    });
    return {} as State;
  }

  // BOOP-571 (#1081): triage workflow mode. Selected when the Job runs
  // under the `triage` profile or `triage` workflow name. Placed before
  // PR review's loadConfig so issue-anchored triage Jobs do not require
  // PR_NUMBER / PR_HEAD_SHA while leaving default PR review untouched.
  if (
    env.BOOP_PROFILE === "triage" ||
    env.BOOP_RUNNER_PROFILE === "triage" ||
    env.BOOP_WORKFLOW_NAME === "triage"
  ) {
    const triageLog = makeLogger(
      {
        prOwner: env.BOOP_REPO_OWNER || env.PR_OWNER || "",
        prRepo: env.BOOP_REPO_NAME || env.PR_REPO || "",
        prNumber: Number.parseInt(env.BOOP_ISSUE_NUMBER || "0", 10) || 0,
        prHeadSha: "",
      },
      overrides.logWriter,
    );
    await runTriageMode(env, {
      fetchImpl: overrides.fetchImpl,
      log: triageLog.log,
      errlog: triageLog.errlog,
    });
    return {} as State;
  }

  // BOOP-572 (#1082): planning workflow mode. Selected when the Job runs
  // under the `planning` profile or `planning` workflow name. Placed before
  // PR review's loadConfig so ticket-anchored planning Jobs do not require
  // PR_NUMBER / PR_HEAD_SHA while leaving default PR review untouched.
  if (
    env.BOOP_PROFILE === "planning" ||
    env.BOOP_RUNNER_PROFILE === "planning" ||
    env.BOOP_WORKFLOW_NAME === "planning"
  ) {
    const planningLog = makeLogger(
      {
        prOwner: env.BOOP_REPO_OWNER || env.PR_OWNER || "",
        prRepo: env.BOOP_REPO_NAME || env.PR_REPO || "",
        prNumber: Number.parseInt(env.BOOP_ISSUE_NUMBER || "0", 10) || 0,
        prHeadSha: env.BOOP_REPO_SHA || "",
      },
      overrides.logWriter,
    );
    await runPlanningMode(env, {
      fetchImpl: overrides.fetchImpl,
      log: planningLog.log,
      errlog: planningLog.errlog,
    });
    return {} as State;
  }

  // BOOP-575 (#1085): learning workflow mode. Selected when the Job
  // runs under the `learning` profile or `learning` workflow name.
  // Placed before PR review's loadConfig (like planning/coding) so
  // commit-anchored learning Jobs do not require PR_NUMBER.
  if (
    env.BOOP_PROFILE === "learning" ||
    env.BOOP_RUNNER_PROFILE === "learning" ||
    env.BOOP_WORKFLOW_NAME === "learning"
  ) {
    const learningLog = makeLogger(
      {
        prOwner: env.BOOP_REPO_OWNER || env.PR_OWNER || "",
        prRepo: env.BOOP_REPO_NAME || env.PR_REPO || "",
        prNumber: 0,
        prHeadSha: env.BOOP_REPO_SHA || env.PR_HEAD_SHA || "",
      },
      overrides.logWriter,
    );
    await runLearningMode(env, {
      fetchImpl: overrides.fetchImpl,
      log: learningLog.log,
      errlog: learningLog.errlog,
    });
    return {} as State;
  }
  // BOOP-574 (#1084): coding-foreman stage-slice mode. Selected when
  // the Job runs under the `coding-foreman` profile or workflow name;
  // placed before PR review's loadConfig (like coding) so slice Jobs
  // need no PR_NUMBER/PR_HEAD_SHA.
  if (
    env.BOOP_PROFILE === "coding-foreman" ||
    env.BOOP_RUNNER_PROFILE === "coding-foreman" ||
    env.BOOP_WORKFLOW_NAME === "coding-foreman"
  ) {
    const foremanLog = makeLogger(
      {
        prOwner: env.BOOP_REPO_OWNER || env.PR_OWNER || "",
        prRepo: env.BOOP_REPO_NAME || env.PR_REPO || "",
        prNumber: 0,
        prHeadSha: env.BOOP_REPO_SHA || "",
      },
      overrides.logWriter,
    );
    await runForemanMode(env, {
      fetchImpl: overrides.fetchImpl,
      log: foremanLog.log,
      errlog: foremanLog.errlog,
      getOctokit: overrides.getOctokit,
    });
    return {} as State;
  }

  // BOOP-573 (#1083): coding workflow mode. Selected when the Job runs
  // under the `coding` profile or `coding` workflow name. Placed before
  // PR review's loadConfig so plan-item-anchored coding Jobs do not
  // require PR_NUMBER / PR_HEAD_SHA while leaving default PR review
  // untouched.
  if (
    env.BOOP_PROFILE === "coding" ||
    env.BOOP_RUNNER_PROFILE === "coding" ||
    env.BOOP_WORKFLOW_NAME === "coding"
  ) {
    const codingLog = makeLogger(
      {
        prOwner: env.BOOP_REPO_OWNER || env.PR_OWNER || "",
        prRepo: env.BOOP_REPO_NAME || env.PR_REPO || "",
        prNumber: 0,
        prHeadSha: env.BOOP_REPO_SHA || "",
      },
      overrides.logWriter,
    );
    await runCodingMode(env, {
      fetchImpl: overrides.fetchImpl,
      log: codingLog.log,
      errlog: codingLog.errlog,
    });
    return {} as State;
  }

  const ctx: Ctx = loadConfig(env);
  // BOOP-551: the structural index belongs to this review alone.
  // The image pins it under the shared volume, so the override
  // has to happen before the first index build — which the fetch
  // stage runs, right after the checkout.
  if (ctx.tokenadeDir) useTokenadeDir(ctx.tokenadeDir);
  // BOOP-65: the caller may pin the run id (the local review CLI
  // mints one up-front so the artifact manifest and the stream
  // dirs reference the same id).
  //
  // Otherwise the id is derived from BOOP_JOB_NAME, not minted per
  // pod: the review-id marker is how a resumed pod recognizes the
  // dead pod's summary, inline threads, and fix comments, so the id
  // MUST survive a pod restart. The Job name is stable for the same
  // run (a re-review gets its own -r{N} name). A plain UUID is the
  // last resort for a caller with neither env var.
  ctx.reviewId = env.BOOP_REVIEW_ID || env.BOOP_JOB_NAME || randomUUID();
  const log = makeLogger(ctx, overrides.logWriter);
  const cleanup = createCleanupRegistry({ errlog: log.errlog });
  const credentialPaths = await createCredentialPaths(cleanup, ctx.repoDir);
  try {
    return await runReview(env, overrides, ctx, log, cleanup, credentialPaths);
  } finally {
    await cleanup.runAll();
  }
}

async function runReview(
  env: NodeJS.ProcessEnv,
  overrides: RunOverrides,
  ctx: Ctx,
  log: ReturnType<typeof makeLogger>,
  cleanup: ReturnType<typeof createCleanupRegistry>,
  credentialPaths: { netrc: string; gitconfig: string },
): Promise<State> {
  // BOOP-169: the first line of the pod log. It is emitted before every
  // other boot line so `kubectl logs` opens with the run's coordinates
  // even when a later stage never returns.
  log.log("start", "boop runner starting", {
    status_comment_id: ctx.statusCommentId,
    reaction_comment_id: ctx.reactionCommentId,
    review_number: ctx.reviewNumber,
    previous_head_sha: ctx.previousHeadSha,
    bot_login: ctx.botLogin,
    version: ctx.boopVersion ?? "dev",
    commit: ctx.boopCommit ?? "unknown",
    review_id: ctx.reviewId,
  });

  // BOOP-49: bind the receiver's resolved skill set. The
  // dispatch ceiling and the dispatchable menu become
  // DB-driven for this run; absent env keeps the static
  // catalog. The summary line surfaces the D7 numbers
  // (skills=<count> ceiling=<quota> tier=<plan>).
  const resolvedSkills = configureResolvedSkills(ctx.skillsJson, ctx.skillQuota);
  if (resolvedSkills) {
    log.log("skill", "resolved skill set bound", {
      skills: resolvedSkills.count,
      ceiling: resolvedSkills.ceiling,
      tier: ctx.skillsTier || "(unset)",
    });
  } else if (typeof ctx.skillsJson === "string" && ctx.skillsJson.trim() !== "") {
    log.log("skill", "BOOP_SKILLS_JSON unreadable; static catalog applies", {});
  }

  // BOOP-1378: bind the receiver's resolved packet set as the run's
  // bundle menu. The concern bundles the tenant's tier may dispatch
  // become the menu the plan assigns from and a packet dispatches
  // under; absent env keeps the static catalog. The log line surfaces
  // the packet numbers (bundles=<count> ceiling=<ceiling>
  // plan=<plan>) and the menu itself.
  const resolvedBundles = configureResolvedBundles(ctx.packetSetJson);
  if (resolvedBundles) {
    log.log("bundle", "resolved packet set bound", {
      bundles: resolvedBundles.namedBundles,
      ceiling: resolvedBundles.documentCeiling,
      plan: resolvedBundles.plan || "(unset)",
      menu: (resolvedBundleMenu() ?? []).join(","),
    });
    // The packet ceiling rides the Job twice: BOOP_SKILL_QUOTA (the
    // number the plan applies) and the packet set's quota.
    // They are the same tier row, read twice, so they agree — unless
    // the tier changed between the two reads. The comparison is
    // against the ceiling the plan applies: the Job's own value when
    // it has one, the tier ladder when it does not. Say so rather
    // than let the log show two numbers and no word about which one
    // is used.
    const appliedCeiling = resolveCeiling(ctx.skillQuota, ctx.skillsTier);
    if (
      resolvedBundles.documentCeiling > 0 &&
      appliedCeiling !== null &&
      appliedCeiling !== resolvedBundles.documentCeiling
    ) {
      log.log("bundle", "the packet set's ceiling and the Job's quota disagree", {
        packet_set_ceiling: resolvedBundles.documentCeiling,
        applied: appliedCeiling,
      });
    }
  } else if (typeof ctx.packetSetJson === "string" && ctx.packetSetJson.trim() !== "") {
    log.log("bundle", "BOOP_PACKET_SET_JSON unreadable; static catalog applies", {});
  }

  // BOOP-49: bind the receiver's pr_type_experts table. The
  // per-type fallback pools become DB-driven (admin editable);
  // absent env keeps the static map. A corrupt document logs and
  // falls through to the static pools rather than failing the run.
  const boundPRTypeExpertCount = configurePRTypeExperts(ctx.prTypeExpertsJson);
  if (boundPRTypeExpertCount) {
    log.log("skill", "pr_type_experts bound", { prTypeCount: boundPRTypeExpertCount.prTypeCount });
  } else if (
    typeof ctx.prTypeExpertsJson === "string" &&
    ctx.prTypeExpertsJson.trim() !== ""
  ) {
    log.log("skill", "BOOP_PR_TYPE_EXPERTS_JSON unreadable; static pools apply", {});
  }

  // BOOP-30 / BOOP-341: tenant-authored lenses. Each entry
  // {name, prompt, model?, temperature?} becomes a dispatchable
  // lens: the name joins the panel (dispatchSubStage) and the
  // prompt body is the lens checklist. Injected via
  // deps.expertOverrides so runExperts' pool lookup picks them up
  // ahead of the registry — tenant intent beats the shipped
  // catalog. A corrupt document logs through errlog and keeps the
  // run on the shipped catalog.
  const parsedLensDoc = parseCustomSkillsDoc(ctx.customSkillsJson);
  const tenantExpertOverrides = Object.keys(parsedLensDoc.lenses).length > 0
    ? Object.fromEntries(
        Object.values(parsedLensDoc.lenses).map((lens) => [lens.name, makeCustomExpert(lens)]),
      )
    : undefined;

  // GH-953 re-review #3 F1/F2: the per-name merge lives in
  // mergeExpertOverrides. Tenant entries seed the map; a caller
  // function wins a same-named collision; a caller non-function never
  // erases a tenant function, and caller-only non-function keys remain
  // own keys so runExperts validation preserves ExpertOverrideValue's
  // fallback. The helper owns precedence, independent of key position
  // in the deps literal.
  // Keep the raw map out of the deps spread below: the merge is the
  // only writer of deps.expertOverrides, so its precedence does not
  // depend on where the field sits in the object literal.
  const { expertOverrides: callerExpertOverrides, ...overridesForDeps } = overrides;
  const mergedExpertOverrides = mergeExpertOverrides(
    tenantExpertOverrides,
    callerExpertOverrides,
  );
  if (
    mergedExpertOverrides.tenant.length > 0 &&
    (mergedExpertOverrides.callerEntries.length > 0 ||
      mergedExpertOverrides.callerShadowedByTenant.length > 0)
  ) {
    log.log("skills", "custom lenses merged with caller expert overrides", {
      source: "BOOP_CUSTOM_SKILLS_JSON",
      tenant: mergedExpertOverrides.tenant,
      callerEntries: mergedExpertOverrides.callerEntries,
      callerNonFunctionWritten: mergedExpertOverrides.callerNonFunctionWritten,
      callerShadowedByTenant: mergedExpertOverrides.callerShadowedByTenant,
    });
  }

  // BOOP-90: the per-run `decisions:<name>` lens rows. Every
  // stage that serves a decision pushes here; the end-of-run
  // flush in postRunnerTelemetryIfAny posts them.
  const decisionRows: import("./types.ts").LensTelemetry[] = [];
  const deps: Deps = {
    ...makeDeps(ctx, log, cleanup, credentialPaths),
    // Merge the `env` argument into deps.env so seams that
    // read deps.env (workflow.ts's BOOP_LOCAL_INSTALLATION_TOKEN
    // gate, downstream SDK wrappers) see every BOOP_* var the
    // caller passed. Without this, only the placeholder
    // `{ OPENROUTER_API_KEY: "" }` from makeDeps is on
    // deps.env, and any env-var seam we add in workflow.ts
    // silently never fires in local mode. Production
    // callers pass `process.env` here so this merge is a
    // no-op in K8s.
    env: { ...env, OPENROUTER_API_KEY: env.OPENROUTER_API_KEY ?? "" } as Deps["env"],
    // Q3 2026 in-flight dispatch snapshot. When the env
    // points at a file path, runExperts reads it on entry
    // (skipping experts already completed by a prior attempt)
    // and writes it back after each expert finishes. The
    // review.ts CLI defaults this to <workdir>/expert-progress.json.
    // The receiver does NOT set it today, so in production the
    // snapshot is disabled and a retried run starts the panel
    // over; set BOOP_DISPATCH_SNAPSHOT_PATH to a Job-local path to
    // have a retried run pick up where the previous attempt
    // crashed. Empty string disables the feature (runExperts
    // becomes the pre-Q3 behaviour with no disk side effect).
    ...(env.BOOP_DISPATCH_SNAPSHOT_PATH
      ? { dispatchSnapshotPath: env.BOOP_DISPATCH_SNAPSHOT_PATH }
      : {}),
    // BOOP-90: the shared per-run collector for `decisions:*`
    // lens rows. One array on the deps bag every stage already
    // shares, flushed once at end of run — the same shape the
    // expert lens rows use, so a decision costs one dashboard
    // row and no new endpoint.
    decideLensTelemetry: overrides.decideLensTelemetry ?? decisionRows,
    // The raw caller expert map is intentionally absent from this
    // spread; expertOverrides comes only from the helper's merge.
    ...(overridesForDeps as Partial<Deps>),
    // BOOP-30 / GH-953: tenant custom skills join the dispatch pool
    // via the expertOverrides seam. Caller functions win per name,
    // tenant-only lenses survive, and caller-only non-function keys
    // retain the ExpertOverrideValue fallback.
    ...(mergedExpertOverrides.overrides
      ? { expertOverrides: mergedExpertOverrides.overrides }
      : {}),
    // Per-call timeout / step-cap overrides threaded into
    // the SDK wrapper, walkthrough, experts, and narrator.
    // The wrapper reads `stepCap` + `timeoutMs` off deps;
    // walkthrough/experts read their own dedicated overrides
    // off ctx. Centralising the env-var parsing here means
    // an operator's BOOP_*_TIMEOUT_MS change reaches every
    // call site without the per-call wiring chasing it.
    stepCap: ctx.stepCap,
    timeoutMs: ctx.runnerCallTimeoutMs,
    // BOOP-59: per-Job prompt-cache key. workflow stages
    // spread `...deps` into their callOpenRouter args, so
    // setting this once on the runtime deps gives every
    // dispatch stage (walkthrough, classify, expert,
    // narrator, ste polisher, validator) the same cache
    // prefix. Operators disable caching with
    // BOOP_OPENROUTER_PROMPT_CACHE_KEY="" on the Job.
    promptCacheKey: `boop-${ctx.jobName ?? "ad-hoc"}`,
    // Broadcast session id. The raw jobName — the same value
    // the Decisions client sends (`decisions/client.ts`
    // resolves sessionId off ctx.jobName) — so chat calls and
    // decision calls group under one OpenRouter Broadcast
    // session per run. Ad-hoc local runs without a jobName
    // send nothing, matching the decisions path's null.
    sessionId: ctx.jobName ?? undefined,
    // BOOP-65: run id + stream root. When BOOP_STREAMS_DIR is
    // set (the local review CLI points it at
    // <outDir>/streams/<reviewId>), every dispatch stage's SDK
    // call streams its raw events + summary digest there.
    // Unset on production K8s runs today — the sinks disable
    // themselves and nothing is written.
    runId: ctx.reviewId,
    ...(env.BOOP_STREAMS_DIR ? { streamsDir: env.BOOP_STREAMS_DIR } : {}),
  };
  const eventSink = createRunEventSink(ctx, deps.fetchImpl, deps.errlog);
  if (eventSink) deps.runEvents = { sink: eventSink, scope: "unscoped", stage: "unscoped" };
  // BOOP-19: the per-Job artifact runtime. Built only when
  // the dashboard credentials exist (production K8s always;
  // ad-hoc local runs without a receiver skip it) and
  // attached to the deps bag so the call sites' existing
  // `...deps` spread threads it into callOpenRouter and
  // buildAgentTools without further plumbing.
  if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
    deps.artifacts = createArtifactsRuntime(
      { jobName: ctx.jobName, dashboardUrl: ctx.dashboardUrl, dashboardToken: ctx.dashboardToken },
      { fetchImpl: deps.fetchImpl, log: deps.log, errlog: deps.errlog },
    );
    log.log("artifacts", "capture runtime attached", {
      job_name: ctx.jobName,
    });
  }
  // Wire the default STE polisher loop into overrides so
  // tests can inject a stub the same way they override
  // classify / narrate / generateWalkthrough. Production
  // relies on the default reading the polisher's system
  // prompt from the ConfigMap mount. A test that injects
  // `runSteLint` on the overrides arg wins — we only
  // set the default when the caller didn't provide one.
  if (typeof overrides.runSteLint !== "function") {
    (overrides as RunOverrides).runSteLint = defaultRunSteLint;
  }


  // Per-agent model + temperature overrides from the
  // runner-config ConfigMap, with env vars (.env.local on
  // a workstation, BOOP_AGENT_* on a Job) winning over the
  // YAML values. Missing file = no overrides, and every
  // call site falls through to ctx.openrouterModel and
  // the SDK's default temperature. Loaded once at boot;
  // the call sites cache by closure, no per-call fs hit.
  ctx.agentSettings = await loadAgentSettings(ctx, deps, env);

  // BOOP-30: merge the per-tenant models doc over the
  // file + env settings. The tenant admin's stage tuning is
  // the most specific layer, so it wins per (stage, field).
  // A corrupt doc keeps the file/env settings and logs the
  // reason — a tenant config typo must not fail a review.
  const inlineModels = applyInlineModelsDoc(ctx.agentSettings, ctx.modelsJson);
  if (inlineModels.entries < 0) {
    log.errlog("agents_config", "load failed", {
      reason: "parse-failed",
      source: "BOOP_MODELS_JSON",
    });
  } else if (inlineModels.entries > 0) {
    ctx.agentSettings = inlineModels.settings;
    log.log("agents_config", "inline models doc applied", {
      source: "BOOP_MODELS_JSON",
      entries: inlineModels.entries,
    });
  }

  // BOOP-30 / BOOP-341: surface the parsed custom lenses + a
  // corrupt-doc parse failure on the boot log (the parse itself
  // ran above the deps assembly so the expertOverrides seam could
  // carry them).
  if (parsedLensDoc.error) {
    log.errlog("skills", "parse failed", {
      source: "BOOP_CUSTOM_SKILLS_JSON",
      reason: parsedLensDoc.error,
    });
  }
  if (Object.keys(parsedLensDoc.lenses).length > 0) {
    ctx.customLenses = parsedLensDoc.lenses;
    log.log("skills", "custom lenses registered", {
      source: "BOOP_CUSTOM_SKILLS_JSON",
      names: Object.keys(parsedLensDoc.lenses),
    });
  }

  // Surface the worst-case STE polisher loop budget at boot.
  // The loop is bounded by steMaxIterations * the cost of one
  // attempt; logging the numbers (rather than the literal
  // constants) makes the contract greppable and turns an operator's
  // "did this fit in activeDeadlineSeconds?" check into a single
  // dashboard query. This is the ceiling over ANY draft — a
  // near-clean draft's loop is bounded lower (BOOP-66's small-drift
  // cap), and the budget gate uses that lower bound. The attempt
  // cost includes the span check's decision call when that check
  // is armed (BOOP-455), and the ceiling adds the final whole-draft
  // gate's one call when the meaning check is armed.
  if (ctx.steLintEnabled) {
    const attemptMs = stePolisherAttemptMs(deps.env);
    const finalGateMs = stePolisherFinalGateMs(deps.env);
    const worstCaseMs = stePolisherWorstCaseMs(ctx.steMaxIterations, attemptMs, finalGateMs);
    log.log("runner-budget", "ste polisher loop ceiling", {
      steMaxIterations: ctx.steMaxIterations,
      perIterationTimeoutMs: STE_POLISHER_TIMEOUT_MS,
      perAttemptMs: attemptMs,
      finalGateMs,
      worstCaseLoopMs: worstCaseMs,
      worstCaseLoopMin: Math.ceil(worstCaseMs / 60000),
    });
  }

  // BOOP-157: surface the auto-fix slice's worst-case arithmetic at
  // boot — review ceiling + fixer slice + posting headroom must fit
  // the tenant's runner_resources.active_deadline_seconds. Advisory
  // only: the deadline itself is tenant-tuned in the settings UI,
  // and a longer fixer slice holds the repo Lease longer
  // (docs/operations.md, "Auto-fix lease queueing"). Logged only
  // when the flag is on, mirroring the polisher block above; the
  // arithmetic itself is autoFixWorstCaseMs (tested in config.test.ts).
  if (isEnabled(ctx.featureFlags ?? {}, FLAG_AUTO_FIX)) {
    const worstCaseMs = autoFixWorstCaseMs(
      ctx.autofixDeadlineMs,
      ctx.runnerCallTimeoutMs,
    );
    log.log("runner-budget", "auto-fix slice ceiling", {
      reviewCeilingMs: ctx.runnerCallTimeoutMs,
      autofixDeadlineMs: ctx.autofixDeadlineMs,
      postingHeadroomMs: AUTOFIX_POSTING_HEADROOM_MS,
      worstCaseTotalMs: worstCaseMs,
      worstCaseTotalMin: Math.ceil(worstCaseMs / 60000),
      autofixMaxIterations: ctx.autofixMaxIterations,
      autofixMaxFiles: ctx.autofixMaxFiles,
      autofixMaxLines: ctx.autofixMaxLines,
    });
  }

  const stopHeartbeat = startHeartbeat(ctx, deps);

  assertSafeRef("PR_BASE_REF", ctx.prBaseRef);
  if (ctx.previousHeadSha) {
    assertSafeSha("PR_PREVIOUS_HEAD_SHA", ctx.previousHeadSha);
  }

  const state: State = { passed: [], sub: {} };

  // BOOP-433: a deadline kill (Job activeDeadlineSeconds) deletes the
  // pod — kubelet SIGTERMs the process, waits out the grace period,
  // then SIGKILLs. The end-of-run flush never runs in that path, so
  // the expert-failure bundle — the diagnostic that exists only when
  // a run dies mid-flight — uploads here. flush() settles the
  // enqueued upload (and any other pending captures) before the
  // process exits 143 so the killed run does not resume past its
  // deadline. Best-effort: if RustFS is slow, SIGKILL lands first and
  // the bundle is lost the way it always was. A SIGKILL without the
  // SIGTERM window (grace already exhausted) is unhandleable.
  const onSigterm = (): void => {
    void (async () => {
      try {
        await eventSink?.flush();
        deps.artifacts?.recordExpertFailure(state.failedExperts);
        await deps.artifacts?.flush();
      } catch {
        // Nothing left to fail into — the process is dying.
      }
      await cleanup.runAll();
      // process.exit bypasses run()'s finally block on this path.
      await closeEngine();
      process.exit(143);
    })();
  };
  process.on("SIGTERM", onSigterm);

  // BOOP-533: resolve and verify the workflow definition before the
  // first stage. With neither bytes nor digest this is the bundled
  // parity definition; with either one, both are required and the
  // digest is checked over the exact bytes. Every refusal lands on
  // the terminal status as a machine-readable halt reason, and no
  // stage runs.
  const definitionLoad = await loadWorkflowDefinition({
    digest: ctx.workflowDigest,
    path: ctx.workflowDefinitionPath,
    readFile: (path) => fs.readFile(path),
  });
  if (!definitionLoad.ok) {
    state.haltReason = definitionLoad.halt;
    state.failureReason = formatHaltReason(definitionLoad.halt);
    stopHeartbeat();
    process.removeListener("SIGTERM", onSigterm);
    await postDashboardStatus(
      "failed",
      ctx,
      { log: deps.log, errlog: deps.errlog, fetchImpl: deps.fetchImpl },
      state.failureReason,
    );
    await deps.postStatus("failed", state.failureReason);
    await cleanup.runAll();
    return state;
  }
  state.workflowDefinition = definitionLoad.definition;
  state.workflowDigest = definitionLoad.digest;
  log.log("workflow", `definition resolved (${definitionLoad.source})`, {
    digest: definitionLoad.digest,
    stages: definitionLoad.definition.stages.length,
  });

  // #1005: acquire the immutable review attempt before any stage runs.
  // A running attempt with matching digests is resumed; a changed digest
  // records digest_mismatch at the receiver and stops this pod here,
  // before its first stage. An unreachable store is a degraded run, not
  // a refusal, so the existing durable-state fallback still applies.
  const attemptAcquisition = await acquireReviewAttempt(ctx, deps);
  if (!applyAttemptAcquisition(state, attemptAcquisition, deps)) {
    const reason = state.failureReason || "review attempt digest mismatch";
    stopHeartbeat();
    process.removeListener("SIGTERM", onSigterm);
    await postDashboardStatus(
      "failed",
      ctx,
      { log: deps.log, errlog: deps.errlog, fetchImpl: deps.fetchImpl },
      reason,
    );
    await deps.postStatus("failed", reason);
    await cleanup.runAll();
    return state;
  }

  // BOOP-370: the durable store is the source of truth for the
  // passed-stage list. The GitHub status comment carries the same
  // state in a hidden marker, but a status-comment PATCH is
  // best-effort, so a pod death between two PATCHes used to lose
  // the state of the stages that already passed. The comment stays
  // the user-visible mirror and the fallback when the store cannot
  // be reached.
  const durableState = await fetchDurableStageState(ctx, deps);
  if (durableState) {
    state.passed = [...durableState.passed];
    state.sub = { ...durableState.sub };
    state.stageAttempts = { ...durableState.attempts };
    // BOOP-368 / BOOP-369: the stages a prior pod passed. The
    // cascade turns on the difference between "a prior pod passed
    // this" and "this pod passed this": a prior pod's output is
    // gone, so a fresh pod has to rebuild it.
    state.inheritedPassed = [...durableState.passed];
    state.inheritedSub = { ...durableState.sub };
    if (durableState.passed.length > 0 || Object.keys(durableState.sub).length > 0) {
      log.log("state", "resuming from the durable store", {
        passed: durableState.passed,
        sub: durableState.sub,
      });
    }
  } else {
    // BOOP-373: without the durable state the runner does not know
    // what a stage has already spent, so every stage starts with a
    // fresh budget. That is the pre-BOOP-373 behavior, and it has
    // to be visible: an operator must be able to tell a budget that
    // held from a budget that reset.
    //
    // A run with NO durable store configured is not a degraded
    // budget — there was never one. That is every local review
    // (`bun run review` sets no dashboard URL), and logging it as
    // an ERROR put a red line in the middle of a healthy local
    // run's log. A configured store that failed to answer is a
    // different thing, and it still errors.
    if (ctx.dashboardUrl && ctx.dashboardToken) {
      log.errlog("state", "durable store unreachable; the retry budget starts fresh for this pod", {
        run: ctx.jobName,
      });
    } else if (ctx.dashboardUrl || ctx.dashboardToken) {
      // Half-configured: exactly one of the two env vars is set. That
      // is a deployment mistake, not the no-store case — logging it
      // as "never configured" would hide a store that was meant to
      // exist while the budget still resets.
      const missing = ctx.dashboardUrl ? "BOOP_DASHBOARD_TOKEN" : "BOOP_DASHBOARD_URL";
      log.errlog(
        "state",
        `durable store misconfigured (${missing} is unset); the retry budget starts fresh for this pod`,
        { run: ctx.jobName, hasUrl: Boolean(ctx.dashboardUrl), hasToken: Boolean(ctx.dashboardToken) },
      );
    } else {
      log.log("state", "no durable store configured; the retry budget starts fresh for this pod", {
        run: ctx.jobName,
      });
    }
    state.retryBudgetDegraded = true;
  }

  // stateInitialized flips once the prior state has been read from
  // somewhere. A durable read already did it, so the status comment
  // is only read when the store could not be reached.
  let stateInitialized = durableState !== null;
  // The durable store is only usable while it answers. A write that
  // did not land means the store is not holding the state, so the
  // comment becomes the source of truth again: a pod that dies then
  // resumes from the mirror instead of repeating every stage.
  let durableUsable = durableState !== null;
  const onStagePassed = async (_stageId: string): Promise<void> => {
    const octokit = deps.getOctokit();
    const liveCtx = deps.currentCtx();
    // The durable write comes first: it is the source of truth, and
    // a pod death must not lose a stage that already passed.
    const write = await writeDurableStageState(liveCtx, deps, {
      passed: state.passed || [],
      sub: state.sub || {},
      stageAttempts: state.stageAttempts || {},
      attempt: state.reviewAttempt?.attempt,
    });
    const outcome = write.outcome;
    if (write.budgetNotPersisted) {
      // The attempt budget rides in the same payload, so a store
      // that fails at pass-time can reset the budget silently. The
      // run records that, the same way the unreadable store does.
      state.retryBudgetWriteFailed = true;
    }
    if (outcome === "failed") {
      // The store is not holding the state. The comment is the
      // mirror, and it becomes the source of truth: a pod that dies
      // resumes from it instead of repeating every stage.
      //
      // The attempt budget rides in the same payload, so a store
      // that fails at pass-time can reset the budget silently. The
      // writer logs the fact; the run records it, the same way the
      // unreadable store does.
      if (durableUsable) {
        log.log("state", "durable store write did not land; the status comment is the source of truth");
      }
      durableUsable = false;
    } else if (outcome === "written") {
      // A write landed, so the store is holding the state again. The
      // decision is per write: one failed write on an early stage
      // must not send every later stage through the comment read
      // when the store is working again.
      durableUsable = true;
    }
    if (!stateInitialized || !durableUsable) {
      if (octokit && liveCtx.statusCommentId) {
        const prior = await readWorkflowState(octokit, liveCtx, {
          log: deps.log,
          errlog: deps.errlog,
        });
        if (prior.passed && prior.passed.length > 0) {
          state.passed = [
            ...prior.passed.filter((id) => !(state.passed || []).includes(id)),
            ...(state.passed || []),
          ];
        }
        if (prior.sub && Object.keys(prior.sub).length > 0) {
          for (const [macroId, subs] of Object.entries(prior.sub)) {
            const subArr = subs as string[];
            state.sub = state.sub || {};
            const existing = state.sub[macroId] || [];
            state.sub[macroId] = [
              ...subArr.filter((id) => !existing.includes(id)),
              ...existing,
            ];
          }
        }
        // BOOP-368 / BOOP-369: the stages a prior pod passed, as
        // opposed to the ones this pod passed.
        state.inheritedPassed = [...(state.passed || [])];
        state.inheritedSub = { ...(state.sub || {}) };
        if ((state.passed || []).length > 0 || Object.keys(state.sub || {}).length > 0) {
          log.log("state", "resuming from prior run", {
            passed: state.passed,
            sub: state.sub,
          });
        }
      }
      stateInitialized = true;
    }
    // The status comment is written after the durable state, as the
    // mirror.
    if (!octokit || !liveCtx.statusCommentId) return;
    await writeWorkflowState(
      octokit,
      liveCtx,
      { log: deps.log, errlog: deps.errlog },
      { passed: state.passed || [], sub: state.sub || {} },
    );
  };

  try {
    await postDashboardStatus("running", ctx, {
      log: deps.log,
      errlog: deps.errlog,
      fetchImpl: deps.fetchImpl,
    });
    await runStages(ctx, deps, overrides, state, {
      onStagePassed: (stageId) => onStagePassed(stageId),
    });

    if (state.parseFailed) {
      await postRunnerTelemetryIfAny(state, ctx, deps);
      // BOOP-303: the parse-failure terminal path still observes the
      // head, so a push that arrived mid-run is not lost with the run.
      const latestHead = await fetchCurrentPRHead(ctx, deps);
      await postDashboardStatus(
        "failed",
        ctx,
        { log: deps.log, errlog: deps.errlog, fetchImpl: deps.fetchImpl },
        state.failureReason,
        latestHead ?? undefined,
      );
      return state;
    }

    await postRunnerTelemetryIfAny(state, ctx, deps);
    // BOOP-303: if the author pushed after checkout, name the new head
    // on the terminal POST so the receiver can coalesce one follow-up.
    // A failed read is an observation, not a review failure.
    const latestHead = await fetchCurrentPRHead(ctx, deps);
    await postDashboardStatus("done", ctx, { log: deps.log, errlog: deps.errlog, fetchImpl: deps.fetchImpl }, undefined, latestHead ?? undefined);
  } catch (err) {
    log.errlog("review", "staged workflow failed", { error: String(err instanceof Error ? err.message : err) });
    await postRunnerTelemetryIfAny(state, ctx, deps);
    const reason = state.failureReason || String(err instanceof Error ? err.message : err);
    const latestHead = await fetchCurrentPRHead(ctx, deps);
    await postDashboardStatus(
      "failed",
      ctx,
      { log: deps.log, errlog: deps.errlog, fetchImpl: deps.fetchImpl },
      reason,
      latestHead ?? undefined,
    );
    await deps.postStatus("failed", reason);
    throw err;
  } finally {
    stopHeartbeat();
    process.removeListener("SIGTERM", onSigterm);
    await eventSink?.flush();
    await cleanup.runAll();
  }
  return state;
}

/**
 * postAttemptComparisonIfAny records the live A/B report when a new
 * attempt is linked to a source attempt and both are bound to the same
 * frozen input digest. It never fails the review: the output is already
 * posted, and a missing comparison is a missing measurement.
 */
async function postAttemptComparisonIfAny(
  findings: import("./types.ts").Finding[],
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<void> {
  const target = state.reviewAttempt;
  if (!target || !target.sourceAttempt || target.sourceAttempt < 1) return;
  const inputDigest = target.inputDigest || state.freezeAttempt?.input || "";
  const sourceInputDigest = target.sourceInputDigest || "";
  if (inputDigest === "" || sourceInputDigest === "" || inputDigest !== sourceInputDigest) {
    deps.log("attempt-compare", "skipped: source and target frozen inputs differ", {
      target_attempt: target.attempt,
      source_attempt: target.sourceAttempt,
      target_input_digest: inputDigest,
      source_input_digest: sourceInputDigest,
    });
    return;
  }
  const source = await fetchAttemptFindings(ctx, deps, target.sourceAttempt);
  if (!source) {
    deps.errlog("attempt-compare", "skipped: source attempt findings unavailable", {
      source_attempt: target.sourceAttempt,
    });
    return;
  }
  const report = compareAttemptFindings(
    source,
    findings,
    {
      attempt: target.sourceAttempt,
      inputDigest: sourceInputDigest,
      configurationDigest: target.sourceConfigurationDigest || "",
      codeDigest: target.sourceCodeDigest || "",
      sourceRunID: target.sourceRunID || "",
      model: target.sourceModel || "",
      provider: target.sourceProvider || "",
    },
    target,
    ctx.jobName ?? "",
  );
  const recorded = await recordAttemptComparison(ctx, deps, target.attempt, report);
  deps.log("attempt-compare", recorded ? "comparison recorded" : "comparison not recorded", {
    source_attempt: target.sourceAttempt,
    target_attempt: target.attempt,
    source_findings: report.counts.source,
    target_findings: report.counts.target,
    added: report.counts.added,
    removed: report.counts.removed,
    changed: report.counts.changed,
    unchanged: report.counts.unchanged,
    source_model: report.source_model,
    target_model: report.model,
    source_provider: report.source_provider,
    target_provider: report.provider,
  });
}

async function postRunnerTelemetryIfAny(state: State, ctx: Ctx, deps: Deps): Promise<void> {
  // Flush execution events before the persisted run log, so dropped-event
  // counts are captured there as well as in the pod log.
  await deps.runEvents?.sink.flush();
  // BOOP-19: at end-of-run, settle the pending artifact
  // uploads and post the batched index (the artifact list
  // with byte counts and sha256s). Best-effort: a RustFS
  // outage degrades to stderr lines + the circuit-breaker,
  // never to a failed review.
  // BOOP-124: the structured summary artifact rides the same
  // end-of-run path — assembled from state, uploaded as
  // summary.json with its parsed payload inline on the index
  // POST, so the receiver upserts pr_summaries for the next
  // run of this PR to read back. Every step is best-effort;
  // a failure here degrades to a log line.
  if (deps.artifacts) {
    // BOOP-433: the expert-failure bundle rides every run exit —
    // the catch block, the parseFailed early return, and the
    // success-with-failed-experts (partial dispatch) path, which
    // production previously served from no upload at all. Serialized
    // inside recordExpertFailure; the runtime dedupes repeats.
    deps.artifacts.recordExpertFailure(state.failedExperts);
    try {
      const summary = await buildSummaryArtifact(state, ctx, deps);
      deps.artifacts.recordSummary(summary as unknown as Record<string, unknown>);
    } catch (err) {
      deps.errlog("summary-artifact", "build failed", {
        err: String(err instanceof Error ? err.message : err),
      });
    }
  }
  await postRunnerArtifactsIfAny(deps.artifacts);
  if (state.review && state.review.telemetry) {
    await postTelemetry(state.review.telemetry, ctx, {
      log: deps.log,
      errlog: deps.errlog,
      fetchImpl: deps.fetchImpl,
    });
  }
  // One lens-telemetry POST for the whole run. Three sources feed
  // the same endpoint — the expert lenses, the decision rows
  // (BOOP-90: `decisions:<name>`, one row per served decision, with
  // the provider's `usage.cost` verbatim), and a single synthetic
  // "orchestrator" row that collapses walkthrough + classify +
  // narrate (cost/tokens summed; model/provider taken from the
  // narrate row, the longest-running call). The receiver REPLACES a
  // run's rows on every delivery, so posting these as three separate
  // batches left only the last one — the orchestrator — standing,
  // and the per-skill spend table showed a single row. Concatenate
  // and send once.
  const decisionRows = deps.decideLensTelemetry ?? [];
  const orchestrator = buildOrchestratorLensRow(state);
  const lensRows = [
    ...(state.lensTelemetry ?? []),
    ...decisionRows,
    ...(orchestrator ? [orchestrator] : []),
  ];
  if (lensRows.length > 0) {
    await postLensTelemetry(lensRows, ctx, {
      log: deps.log,
      errlog: deps.errlog,
      fetchImpl: deps.fetchImpl,
    });
  }
  // Findings batch (published + kill-filter rejected).
  // The dashboard's "kill filter ratio" panel reads
  // this; without it the emitted/kept split is unknown.
  const findings = state.findings || [];
  const rejected = state.rejectedFindings || [];
  const allFindings = findings.concat(rejected);
  if (allFindings.length > 0) {
    await postFindings(allFindings, ctx, {
      log: deps.log,
      errlog: deps.errlog,
      fetchImpl: deps.fetchImpl,
    });
  }
  // #1006: when this execution is a new attempt against a source attempt
  // on the same frozen inputs, compare the findings and record the report
  // with both attempts' lineage and provider/model. A source that cannot
  // be read, or an input digest that differs, is a logged non-comparison
  // rather than a guessed pairing.
  await postAttemptComparisonIfAny(allFindings, ctx, deps, state);
  // BOOP-96: the prior-findings classification. Posted here, beside the
  // findings batch, because it is the other half of the same question —
  // not here because of where the sub-stage ran, which is three stages
  // earlier and would have to be duplicated across its three exit paths.
  //
  // Fire-and-forget: postPriorFindings never throws, so an unreachable
  // receiver cannot fail a review that has already been posted.
  const priorFindings = state.priorFindings || [];
  if (priorFindings.length > 0) {
    await postPriorFindings(priorFindings, state.priorFindingsSummary ?? null, ctx, {
      log: deps.log,
      errlog: deps.errlog,
      fetchImpl: deps.fetchImpl,
    });
  }
  // BOOP-135: the analysis-conditions report, one POST at
  // end-of-run. Best-effort with the same failure discipline as
  // the artifacts — a lost measurement is a lost measurement,
  // never a failed review.
  await postRunStats(buildRunStatsBody(state.runStatsDraft, state.tokenadeIndexStats), ctx, {
    log: deps.log,
    errlog: deps.errlog,
    fetchImpl: deps.fetchImpl,
  });
  // BOOP-136: run.jsonl goes LAST, after the telemetry index
  // flush — a failed log upload must never delay or evict the
  // cost/finding payloads. It rides the same circuit breaker;
  // when the breaker is open, the log is simply lost (stdout
  // had it).
  await deps.artifacts?.uploadRunLog(state.runLog, deps.log);
}

// Exported for its own test: the model/provider fallback chain is a
// pure function of State, and reaching it through run() would mean
// wiring the whole pipeline to assert one ordering.
export function buildOrchestratorLensRow(state: State): import("./types.ts").LensTelemetry | null {
  const wt = state.walkthroughTelemetry;
  const ct = state.classificationTelemetry;
  const nt = state.review?.telemetry;
  // BOOP-299: the reflection turn is an orchestrator stage of the
  // same kind, so its cost belongs in the same aggregate.
  const rt = state.reflectionTelemetry;
  const sources = [wt, ct, nt, rt].filter((t): t is NonNullable<typeof t> => !!t);
  if (sources.length === 0) return null;
  // rt is in the chain too: it is one of the sources the cost
  // aggregate sums, so a reflection-only run would otherwise report
  // cost with an empty model.
  const model = nt?.model ?? wt?.model ?? ct?.model ?? rt?.model ?? "";
  const provider = nt?.provider ?? wt?.provider ?? ct?.provider ?? rt?.provider ?? "";
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd = 0;
  let stepCount = 0;
  for (const t of sources) {
    inputTokens += t.inputTokens || 0;
    outputTokens += t.outputTokens || 0;
    reasoningTokens += t.reasoningTokens || 0;
    cacheReadTokens += t.cacheReadTokens || 0;
    cacheWriteTokens += t.cacheWriteTokens || 0;
    costUsd += t.costUsd || 0;
    stepCount += t.stepCount || 0;
  }
  return {
    lens: "orchestrator",
    model,
    provider,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
    stepCount,
  };
}

// The basename guard matters for the standalone local CLI: Bun's
// compiler collapses every bundled module's import.meta.url to the
// executable path, so the old argv equality check would make this
// module start a second runner inside `boop-review`. Production still
// enters through dist/index.js and development through src/index.ts.
const runnerModuleUrl = fileURLToPath(import.meta.url);
if (
  process.argv[1] === runnerModuleUrl &&
  /^index\.(?:js|ts)$/.test(path.basename(runnerModuleUrl))
) {
  run().catch(async (err) => {
    const ctx = (() => {
      try { return loadConfig(process.env); } catch { return {} as Partial<Ctx>; }
    })();
    const log = makeLogger({
      prOwner: ctx.prOwner || "?",
      prRepo: ctx.prRepo || "?",
      prNumber: ctx.prNumber || "?",
      prHeadSha: ctx.prHeadSha || "?",
    });
    try {
      log.errlog("fatal", "boop runner failed", { error: String(err instanceof Error ? err.message : err) });
    } finally {
      process.exit(1);
    }
  });
}

/**
 * retroLoggerCtx (BOOP-101) builds a Ctx-shaped object from the reviewed
 * run's coordinates so makeLogger can stamp `pr` and `sha` on every line.
 *
 * Supplying the REVIEWED PR's coordinates is not a fudge: it makes every
 * retro log line greppable alongside the original review's lines, which is
 * the first thing anyone will want when a retrospective surprises them.
 * makeLogger requires all four fields (log.ts:22).
 */
export function retroLoggerCtx(env: NodeJS.ProcessEnv) {
  return {
    prOwner: env.BOOP_RETRO_OWNER || "unknown",
    prRepo: env.BOOP_RETRO_REPO || "unknown",
    prNumber: Number(env.BOOP_RETRO_PR || 0),
    prHeadSha: env.BOOP_RETRO_SHA || "",
  };
}
