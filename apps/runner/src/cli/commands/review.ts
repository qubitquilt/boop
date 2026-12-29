// `boop review`, `boop prompt`, `boop doctor`, `boop self-check`.
//
// `boop review`:
//   - With --remote <pr-ref>: triggers a hosted review on booppr.com.
//   - With <pr-ref>: fetches remote tenant review context (unless --offline
//     or unauthenticated) and runs the local review pipeline via scripts/review.ts.
//   - With no PR ref (or --base <ref>): snapshots the local git branch /
//     working tree into an isolated worktree under $BOOP_HOME, fetches remote
//     tenant review context (unless --offline or unauthenticated), and runs
//     the same runner pipeline locally.

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildOrchestratorLensRow, run } from "../../index.ts";
import type { LensTelemetry } from "../../types.ts";
import { makeArtifactRecorder } from "../../../scripts/artifact-octokit.ts";
import { writeArtifact } from "../../../scripts/artifact-writer.ts";
import { main as runPrReview } from "../../../scripts/review.ts";
import { resolveSkillSource, skillSourceCandidates } from "../../local-cli/assets.ts";
import { runDoctor } from "../../local-cli/doctor.ts";
import { stageSkillCatalog } from "../../local-cli/skill-assets.ts";
import { loadCliConfig } from "../config.ts";
import {
  getFlag,
  loadConfigAndClient,
  parseFlags,
  parsePRRef,
  UsageError,
  type CliContext,
} from "../ctx.ts";
import { prepareLocalGitReview } from "../local-git.ts";
import { formatKeyValues, renderOutput } from "../render.ts";
import { fetchRemoteReviewContext, reviewContextToEnv } from "../review-context.ts";
import { isSessionExpired, loadSession } from "../session.ts";
import { cmdPRs } from "./prs.ts";

function isPRRefLike(raw: string): boolean {
  return (
    /^https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+/i.test(raw) ||
    /^[^/\s]+\/[^/\s#]+#\d+$/.test(raw)
  );
}

async function findSkillSource(): Promise<string> {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return resolveSkillSource([
    path.resolve(moduleDir, "../../../../k8s/base/runner-config/skills"),
    ...skillSourceCandidates(moduleDir),
  ]);
}

export async function cmdReview(ctx: CliContext, args: readonly string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    ctx.stdout(
      [
        "boop review — run a review locally (PR or local git diff) or trigger hosted review",
        "",
        "Usage:",
        "  boop review [<owner/repo#N | PR_URL>] [options]",
        "  boop review --base <ref> [options]        review local git branch / working tree",
        "  boop review --remote <owner/repo#N>       trigger hosted review on booppr.com",
        "",
        "Options:",
        "  --offline         do not contact booppr.com (use local defaults only)",
        "  --base <ref>      base git ref for local working-tree/branch review",
        "  --model <id>      override model id (overrides remote tenant default)",
        "  --mode <name>     local | runner-clone (PR review only)",
        "  --workdir <dir>   override staging directory",
        "  --out <dir>       override artifact output directory",
        "  --rerun-partial   triage-assisted partial rerun (PR review)",
        "  --rerun-full      wipe previous artifacts and start fresh (PR review)",
        "  --preview         dry-run file selector without calling an LLM (PR review)",
        "  --no-tui          plain stage output even in a terminal",
        "  --verbose         keep raw runner JSON logs",
        "",
      ].join("\n"),
    );
    return;
  }

  const parsed = parseFlags(args, {
    valueFlags: ["--base", "--model", "--mode", "--workdir", "--out"],
    boolFlags: ["--remote", "--offline", "--rerun-partial", "--rerun-full", "--preview", "--no-tui", "--verbose"],
  });
  const prArg = parsed.positionals[0];
  const isRemote = parsed.booleans.has("--remote");
  const offline = ctx.offline || parsed.booleans.has("--offline") || loadCliConfig(ctx.env).offline;

  if (isRemote) {
    if (!prArg) {
      throw new UsageError("boop review --remote: expected <owner>/<repo>#<number>");
    }
    await cmdPRs(ctx, ["review", prArg]);
    return;
  }

  const modelOverride = getFlag(parsed, "--model");
  const { cfg, session, client } = loadConfigAndClient(ctx);

  // Branch A: GitHub PR ref -> reuse scripts/review.ts with remote review-context env
  if (prArg && isPRRefLike(prArg)) {
    const ref = parsePRRef(prArg);
    const remoteCtx = await fetchRemoteReviewContext({
      client: offline ? null : client,
      session,
      tenantId: cfg.tenant_id || session?.tenant_id,
      owner: ref.owner,
      repo: ref.repo,
      offline,
      stderr: (line) => ctx.stderr(`${line}\n`),
    });
    const extraEnv = remoteCtx
      ? reviewContextToEnv(remoteCtx, {
          workdir: getFlag(parsed, "--workdir") ?? process.cwd(),
          modelOverride,
        })
      : undefined;
    if (remoteCtx && !ctx.asJSON) {
      ctx.stderr(
        `boop: loaded review context from tenant ${remoteCtx.tenant_id} (${remoteCtx.approved_mined_rules.length} approved rule(s))\n`,
      );
    }
    const forwardArgs = args.filter((a) => a !== "--offline" && a !== "--remote");
    await runPrReview({}, forwardArgs, extraEnv);
    return;
  }

  if (prArg) {
    throw new UsageError(
      `boop review: unrecognized PR reference ${JSON.stringify(prArg)} (omit it to review the local git repo, or pass <owner/repo#N>)`,
    );
  }

  // Branch B: Local git working-tree / branch review (no gh required!)
  const baseRef = getFlag(parsed, "--base");
  const target = await prepareLocalGitReview({
    baseRef,
    outDirOverride: getFlag(parsed, "--out"),
    workdirOverride: getFlag(parsed, "--workdir"),
  });

  if (target.changedFiles.length === 0) {
    renderOutput(
      ctx.stdout,
      {
        status: "no_changes",
        repo: `${target.owner}/${target.repo}`,
        branch: target.branch,
        base: target.baseRef,
      },
      ctx.asJSON,
      () => `boop review: no changes detected between ${target.baseRef} and ${target.branch}\n`,
    );
    return;
  }

  const remoteCtx = await fetchRemoteReviewContext({
    client: offline ? null : client,
    session,
    tenantId: cfg.tenant_id || session?.tenant_id,
    owner: target.owner,
    repo: target.repo,
    offline,
    stderr: (line) => ctx.stderr(`${line}\n`),
  });
  const remoteEnv = remoteCtx
    ? reviewContextToEnv(remoteCtx, { workdir: target.workdir, modelOverride })
    : {};

  const skillSrc = await findSkillSource();
  const configSrc = path.join(target.workdir, "config");
  await stageSkillCatalog(skillSrc, configSrc);

  const apiKey = ctx.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error("boop review: OPENROUTER_API_KEY is required to run a local review");
  }
  const keyPath = path.join(target.workdir, "openrouter-api-key");
  await fs.writeFile(keyPath, apiKey, { mode: 0o600 });

  const reviewId = randomUUID();
  const startedAt = new Date().toISOString();
  const env: NodeJS.ProcessEnv = {
    ...ctx.env,
    ...remoteEnv,
    PR_OWNER: target.owner,
    PR_REPO: target.repo,
    PR_NUMBER: "0",
    PR_HEAD_SHA: target.headSha,
    PR_BASE_REF: target.baseRef,
    BOOP_REPO_DIR: target.worktreeDir,
    BOOP_CONFIG_SRC: configSrc,
    BOOP_LOCAL_REVIEW: "1",
    BOOP_OPENROUTER_API_KEY_PATH: keyPath,
    BOOP_STATUS_COMMENT_ID: "0",
    BOOP_REACTION_COMMENT_ID: "0",
    BOOP_DASHBOARD_URL: "",
    BOOP_DASHBOARD_TOKEN: "",
    BOOP_REVIEW_NUMBER: "1",
    BOOP_JOB_NAME: `boop-local-${target.headSha.slice(0, 8)}`,
    BOOP_DISPATCH_SNAPSHOT_PATH: path.join(target.workdir, "expert-progress.json"),
    BOOP_REVIEW_ID: reviewId,
    BOOP_STREAMS_DIR: path.join(target.outDir, "streams"),
  };
  delete env.GITHUB_APP_ID;
  delete env.GITHUB_APP_INSTALLATION_ID;
  delete env.BOOP_GITHUB_APP_PRIVATE_KEY_PATH;
  delete env.BOOP_GITHUB_TOKEN_PATH;
  if (!env.OPENROUTER_MODEL) env.OPENROUTER_MODEL = "openrouter/auto";
  if (modelOverride) env.OPENROUTER_MODEL = modelOverride;

  if (!ctx.asJSON) {
    ctx.stderr(
      `boop review: ${target.owner}/${target.repo} (${target.branch}${target.dirty ? " + uncommitted" : ""}) vs ${target.baseRef} — ${target.changedFiles.length} file(s)\n`,
    );
    if (remoteCtx) {
      ctx.stderr(
        `boop: using remote context from tenant ${remoteCtx.tenant_id} (${remoteCtx.approved_mined_rules.length} approved rule(s))\n`,
      );
    } else if (offline) {
      ctx.stderr("boop: offline mode (local defaults only)\n");
    }
  }

  const recorder = makeArtifactRecorder();
  const decisionTelemetry: LensTelemetry[] = [];
  const finalState = await run(env, {
    getOctokit: () => recorder.octokit,
    cloneRepo: async () => undefined,
    decideLensTelemetry: decisionTelemetry,
    ...(parsed.booleans.has("--verbose") ? {} : { logWriter: () => true }),
  });
  const finishedAt = new Date().toISOString();

  const review = finalState?.review;
  const priorSummary = finalState?.priorFindingsSummary
    ? {
        ...finalState.priorFindingsSummary,
        findings: (finalState.priorFindings ?? []).map((f) => ({
          id: f.id,
          expert: f.expert,
          severity: f.severity,
          title: f.title,
          body: f.body,
          path: f.path,
          line: f.line,
          status: f.status,
          rationale: f.rationale,
        })),
      }
    : null;

  await writeArtifact(
    {
      prOwner: target.owner,
      prRepo: target.repo,
      prNumber: 0,
      prHeadSha: target.headSha,
      prBaseRef: target.baseRef,
      prBaseSha: target.baseSha,
      prUrl: target.repoRoot,
      startedAt,
      finishedAt,
      durationMs: new Date(finishedAt).getTime() - new Date(startedAt).getTime(),
      model: env.OPENROUTER_MODEL || "openrouter/auto",
      toolsEnabled: ctx.env.BOOP_TOOLS_ENABLED !== "0",
      debug: !!env.BOOP_DEBUG,
      inlineCount: recorder.inlines.length,
      confidence: review?.confidence ?? null,
      parseFailed: !!finalState?.parseFailed,
      outDir: target.outDir,
      reviewId,
      reasoning: review?.reasoning?.length ? review.reasoning : undefined,
      runLog: finalState?.runLog ? finalState.runLog.slice() : [],
      decisionTelemetry,
      stageTiming: finalState?.stageTiming ?? [],
      expertFailures: finalState?.failedExperts ?? [],
      dispatchSnapshotPath: env.BOOP_DISPATCH_SNAPSHOT_PATH,
      unanchoredInlines: finalState?.unanchoredInlines,
      summaryLint: finalState?.summaryLint,
      narrativeSha: finalState?.prNarrative?.authoredAgainstSha ?? null,
    },
    recorder,
    finalState?.walkthrough || "",
    finalState?.coverageGaps ?? [],
    finalState?.findings ?? [],
    finalState?.rejectedFindings ?? [],
    priorSummary,
    finalState ? buildOrchestratorLensRow(finalState) : null,
    finalState?.lensTelemetry ?? [],
    target.worktreeDir,
    target.headSha,
    target.changedFiles,
    {
      parseError: review?.parseError ?? null,
      rawLlmOutput: review?._rawLlmOutput ?? null,
    },
  );

  renderOutput(
    ctx.stdout,
    {
      status: "ok",
      repo: `${target.owner}/${target.repo}`,
      branch: target.branch,
      base: target.baseRef,
      head_sha: target.headSha,
      changed_files: target.changedFiles.length,
      artifact_dir: target.outDir,
      remote_context: remoteCtx ? remoteCtx.tenant_id : null,
    },
    ctx.asJSON,
    () =>
      formatKeyValues([
        ["status", "ok"],
        ["repo", `${target.owner}/${target.repo}`],
        ["branch", `${target.branch}${target.dirty ? " (working tree)" : ""}`],
        ["base", target.baseRef],
        ["files", target.changedFiles.length],
        ["remote_context", remoteCtx ? remoteCtx.tenant_id : "offline"],
        ["artifacts", target.outDir],
      ]),
  );
}

export async function cmdPrompt(ctx: CliContext, args: readonly string[]): Promise<void> {
  await runPrReview({}, ["prompt", ...args]);
}

export async function cmdDoctor(ctx: CliContext): Promise<void> {
  let skillSource: string | null = null;
  let skillError: string | null = null;
  try {
    skillSource = await findSkillSource();
  } catch (err) {
    skillError = err instanceof Error ? err.message : String(err);
  }
  const checks = skillSource
    ? await runDoctor({ skillSource, env: ctx.env, includeExternal: true })
    : [{ name: "skill catalog", ok: false, detail: skillError || "missing", required: true }];
  const ok = checks.every((c) => c.ok || !c.required);
  const cfg = loadCliConfig(ctx.env);
  const session = loadSession(ctx.env);
  const sessionStatus = !session
    ? "not logged in (local reviews will use offline mode)"
    : isSessionExpired(session.expires_at)
      ? `expired (${session.expires_at})`
      : `authenticated (tenant: ${cfg.tenant_id || session.tenant_id}, role: ${session.role})`;

  const out = {
    ok,
    checks,
    boop_api_url: cfg.api_url,
    boop_session: sessionStatus,
  };
  if (ctx.asJSON) {
    renderOutput(ctx.stdout, out, true);
    if (!ok) process.exitCode = 1;
    return;
  }
  for (const check of checks) {
    const label = check.ok ? "ok" : check.required ? "fail" : "warn";
    ctx.stdout(`[${label}] ${check.name}: ${check.detail}\n`);
  }
  ctx.stdout(`[info] api_url: ${cfg.api_url}\n`);
  ctx.stdout(`[info] session: ${sessionStatus}\n`);
  if (!ok) {
    process.exitCode = 1;
  }
}

export async function cmdSelfCheck(_ctx: CliContext): Promise<void> {
  await runPrReview({}, ["self-check"]);
}
