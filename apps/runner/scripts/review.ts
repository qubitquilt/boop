// `bun run review` — local PR reviewer.
//
// Usage:
//   bun run review <PR_URL_or_owner_repo_number> [--out <dir>] [--model <id>]
//   bun run review https://github.com/qubitquilt/boop/pull/191
//   bun run review qubitquilt/boop#191 --out /tmp/boop-qa
//
// What this does:
//   1. Resolves the PR via `gh` (the operator's token, not the
//      GitHub App — fully local, no App credentials needed).
//   2. Clones the repo at the PR head SHA into a temp workdir.
//   3. Stages the skill mount from apps/k8s/base/runner-config/skills.
//   4. Runs the existing runner pipeline with an injected fake
//      Octokit so summary / inline / status posts land on disk
//      instead of GitHub.
//   5. Writes an artifact bundle (summary, inlines, findings,
//      kill-filter, telemetry, diff snippets) under --out.
//
// This is the "pilot / personal review" mode: the operator drives
// the review without posting to a PR. The K8s-driven flow (the
// receiver's webhook handler) is unchanged.
//
// Required tools on PATH:
//   gh                 — `gh auth status` must succeed
//   git                — for the local clone (depth=1 partial clone)
// Required env:
//   OPENROUTER_API_KEY  — your OpenRouter key

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { run } from "../src/index.js";
import { loadConfig } from "../src/lib/config.ts";
import type { Ctx, Deps, Finding } from "../src/types.ts";
import {
  makeArtifactRecorder,
  type ArtifactRecorder,
} from "./artifact-octokit.ts";
import { writeArtifact } from "./artifact-writer.ts";

const execFile = promisify(execFileCb);

// PR identifier parsing. Two forms accepted:
//   https://github.com/<owner>/<repo>/pull/<number>[/...]
//   <owner>/<repo>#<number>
// Returns null when the input doesn't match either form.
type PRRef = {
  owner: string;
  repo: string;
  number: number;
  url: string;
};

function parsePR(input: string): PRRef | null {
  // URL form
  const urlMatch = input.match(
    /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/.*)?$/i,
  );
  if (urlMatch) {
    return {
      owner: urlMatch[1],
      repo: urlMatch[2],
      number: Number(urlMatch[3]),
      url: input.replace(/\/+$/, ""),
    };
  }
  // owner/repo#number form
  const shortMatch = input.match(/^([^/\s]+)\/([^/\s#]+)#(\d+)$/);
  if (shortMatch) {
    return {
      owner: shortMatch[1],
      repo: shortMatch[2],
      number: Number(shortMatch[3]),
      url: `https://github.com/${shortMatch[1]}/${shortMatch[2]}/pull/${shortMatch[3]}`,
    };
  }
  return null;
}

// parseArgs does a tiny positional + flag parse. We keep it
// dependency-free; the operator ergonomics matter more than a
// full arg-parser library.
function parseArgs(argv: string[]): {
  prArg: string | null;
  outDir: string | null;
  model: string | null;
  workdir: string | null;
  help: boolean;
} {
  const out: ReturnType<typeof parseArgs> = {
    prArg: null,
    outDir: null,
    model: null,
    workdir: null,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out.help = true;
    } else if (a === "--out") {
      out.outDir = argv[++i] || null;
    } else if (a === "--model") {
      out.model = argv[++i] || null;
    } else if (a === "--workdir") {
      out.workdir = argv[++i] || null;
    } else if (a && !a.startsWith("-")) {
      out.prArg = a;
    }
  }
  return out;
}

const HELP = `Usage: bun run review <PR_URL_or_owner/repo#N> [options]

Options:
  --out <dir>      artifact output directory (default: ./boop-artifacts/<owner>-<repo>-<N>-<sha7>-<ts>)
  --model <id>     override the OpenRouter model (default: OPENROUTER_MODEL env or minimax/minimax-m3)
  --workdir <dir>  staging directory for the clone + skill mount (default: $BOOP_REVIEW_WORKDIR or /tmp/boop-review-<ts>)
  --help, -h       show this help

Environment:
  OPENROUTER_API_KEY    required
  gh                    must be authed (gh auth status)

Examples:
  bun run review https://github.com/qubitquilt/boop/pull/191
  bun run review qubitquilt/boop#191 --out /tmp/boop-qa
`;

async function main() {
  const args = parseArgs(process.argv);
  if (args.help || !args.prArg) {
    process.stdout.write(HELP);
    process.exit(args.help ? 0 : 2);
  }
  const pr = parsePR(args.prArg);
  if (!pr) {
    console.error(`[review] unrecognized PR reference: ${args.prArg}`);
    console.error("[review] expected a github.com PR URL or owner/repo#number");
    process.exit(2);
  }

  if (!process.env.OPENROUTER_API_KEY) {
    console.error("[review] OPENROUTER_API_KEY is not set.");
    process.exit(2);
  }

  // Resolve PR metadata via gh. The JSON shape differs slightly
  // between `gh pr view --json ...` versions; we use the named-
  // field form so the columns are stable across gh versions.
  let ghJson: {
    headRefName?: string;
    baseRefName?: string;
    headRefOid?: string;
    baseRefOid?: string;
    title?: string;
    state?: string;
  };
  try {
    const { stdout } = await execFile(
      "gh",
      [
        "pr",
        "view",
        String(pr.number),
        "--repo",
        `${pr.owner}/${pr.repo}`,
        "--json",
        "headRefName,baseRefName,headRefOid,baseRefOid,title,state",
      ],
      { maxBuffer: 1 << 20 },
    );
    ghJson = JSON.parse(stdout);
  } catch (err) {
    console.error("[review] gh pr view failed:", String(err));
    console.error("[review] is `gh auth status` succeeding? Does the PR exist?");
    process.exit(2);
  }
  const headSha = ghJson.headRefOid;
  const baseRef = ghJson.baseRefName || "main";
  const baseSha = ghJson.baseRefOid;
  const state = ghJson.state;
  if (!headSha) {
    console.error("[review] gh returned no headRefOid — JSON:", JSON.stringify(ghJson));
    process.exit(2);
  }
  if (state && state !== "OPEN") {
    console.warn(`[review] PR is ${state}; running anyway because that's what was asked.`);
  }

  // Stage the workdir. We use a partial clone so the artifact's
  // memory footprint stays bounded for repos with long histories.
  const workdir =
    args.workdir ||
    process.env.BOOP_REVIEW_WORKDIR ||
    path.join(os.tmpdir(), `boop-review-${randomUUID().slice(0, 8)}`);
  const repoDir = path.join(workdir, "repo");
  const skillSrc = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../k8s/base/runner-config/skills",
  );
  // Mirror local-run.ts / .env.local.example: the runner
  // reads ${BOOP_CONFIG_SRC}/skills/boop/SKILL.md, so we copy
  // the skill source (".../skills/") into a destination that
  // produces that exact path. With skillMountRoot =
  // workdir/skill-mnt and a copy into skillMountRoot/skills,
  // the file lands at workdir/skill-mnt/skills/boop/SKILL.md
  // and the runner's ${skillMountRoot}/skills/boop/SKILL.md
  // resolves cleanly.
  const skillMountRoot = path.join(workdir, "skill-mnt");
  const skillDst = path.join(skillMountRoot, "skills");

  await fs.mkdir(workdir, { recursive: true });
  console.log(`[review] staging in ${workdir}`);

  // Clone (or update) the repo at the PR head SHA.
  await cloneOrFetch(pr, headSha, baseRef, baseSha, repoDir);

  // Copy the skill mount into place.
  await fs.mkdir(skillDst, { recursive: true });
  await fs.cp(skillSrc, skillDst, { recursive: true });
  const configSrc = skillMountRoot;

  // Lay out the env the runner reads. We suppress every
  // GitHub-side effect: status comment id is 0 (no POST),
  // dashboard URL is empty (no telemetry), no App credentials
  // (the runner's handshake stage reads env vars and skips
  // the App-required fields when the gate sees local mode).
  const headShort = headSha.slice(0, 7);
  const ts = new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace(/Z$/, "");
  const outDir =
    args.outDir ||
    path.join(
      process.cwd(),
      "boop-artifacts",
      `${pr.owner}-${pr.repo}-${pr.number}-${headShort}-${ts}`,
    );

  // Stage the OpenRouter key into the runner's secret path
  // (the runner reads it from a file, not env, via
  // readSecretFile). The mode 0400 is enforced by the runner's
  // safe-stat check.
  const keyPath = path.join(workdir, "openrouter-api-key");
  await fs.writeFile(keyPath, process.env.OPENROUTER_API_KEY + "\n", {
    mode: 0o400,
  });

  // Tell the runner this is a local review (skip the GitHub App
  // mint). The handshake stage sees localMode=true and uses
  // makeOctokit()'s return value verbatim. BOOP_LOCAL_REVIEW=1
  // gates the loadConfig throws above.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PR_OWNER: pr.owner,
    PR_REPO: pr.repo,
    PR_NUMBER: String(pr.number),
    PR_HEAD_SHA: headSha,
    PR_BASE_REF: baseRef,
    PR_PREVIOUS_HEAD_SHA: "",
    BOOP_REPO_DIR: repoDir,
    BOOP_CONFIG_SRC: configSrc,
    BOOP_LOCAL_REVIEW: "1",
    BOOP_OPENROUTER_API_KEY_PATH: keyPath,
    BOOP_STATUS_COMMENT_ID: "0",
    BOOP_REACTION_COMMENT_ID: "0",
    BOOP_NO_STATUS_COMMENT: "1",
    BOOP_DASHBOARD_URL: "",
    BOOP_DASHBOARD_TOKEN: "",
    BOOP_REVIEW_NUMBER: "1",
    BOOP_BOT_LOGIN: "",
    BOOP_SENDER_LOGIN: "",
    BOOP_JOB_NAME: `boop-review-${pr.number}-${headShort}`,
  };
  // GITHUB_APP_ID and friends stay unset; the local-mode
  // exemption in loadConfig relaxes the throws.
  // GITHUB_APP_PRIVATE_KEY file is not staged — handshakeStage
  // skips the readSecretFile call when localMode is set.
  //
  // boop-210-5 retro: bun auto-loads `apps/runner/.env.local`
  // when running from inside this directory, which leaks
  // GITHUB_APP_ID into process.env even though we want local
  // mode. The handshake stage computes localMode from
  // `!ctx.githubAppId` (workflow.ts:580) — different from
  // config.ts's `BOOP_LOCAL_REVIEW === "1"` check — so leaving
  // GITHUB_APP_ID set routes the runner through the real mint
  // path, which then fails on the missing private key. Strip
  // the App credentials from the env when BOOP_LOCAL_REVIEW=1
  // so both definitions agree and the local-mode branch fires.
  if (env.BOOP_LOCAL_REVIEW === "1") {
    delete env.GITHUB_APP_ID;
    delete env.GITHUB_APP_INSTALLATION_ID;
    delete env.BOOP_GITHUB_APP_PRIVATE_KEY_PATH;
  }
  // Default the model so the runner log line shows it.
  if (!env.OPENROUTER_MODEL) env.OPENROUTER_MODEL = "minimax/minimax-m3";
  if (args.model) env.OPENROUTER_MODEL = args.model;

  // Build the fake Octokit and inject it via the runner's
  // makeOctokit override. makeOctokit is the seam — the runner
  // calls it in handshake to build the production client; we
  // short-circuit and hand back our recorder.
  const recorder = makeArtifactRecorder();

  console.log("[review] starting runner");
  console.log(`  PR:           ${pr.owner}/${pr.repo}#${pr.number}`);
  console.log(`  Head:         ${headSha.slice(0, 12)}  Base: ${baseRef}`);
  console.log(`  Model:        ${env.OPENROUTER_MODEL}`);
  console.log(`  Repo dir:     ${repoDir}`);
  console.log(`  Skill mount:  ${configSrc}/skills/boop/SKILL.md`);
  console.log(`  Output:       ${outDir}`);
  console.log("");

  const startedAt = new Date().toISOString();
  let reviewId: string | null = null;
  let finalState: Awaited<ReturnType<typeof run>> | null = null;

  try {
    const runnerCtx = loadConfig(env);
    runnerCtx.reviewId = randomUUID();
    reviewId = runnerCtx.reviewId;
    finalState = await run(env, {
      // Skip the real cloneRepo — we cloned manually above.
      cloneRepo: async (_token, _ctx, deps) => {
        await deps.postStatus("clone");
      },
      // Inject the recorder Octokit. makeOctokit is called by
      // the handshake stage to assemble the real client; the
      // fake satisfies OctokitLike so the runner uses it for
      // every subsequent API call.
      makeOctokit: (_token: string) => recorder.octokit,
      // No retries / pauses in tests — speed up the local
      // loop.
      stageMaxAttempts: 1,
      sleep: async () => {},
    });
  } catch (err) {
    console.error(`[review] runner failed: ${String(err instanceof Error ? err.message : err)}`);
  }
  const finishedAt = new Date().toISOString();
  const parseFailed = !!(finalState && finalState.parseFailed);
  const failureReason = (finalState && finalState.failureReason) || null;

  // Re-derive pieces from the runner's state. The runner
  // returns the State object as of QUB-XXX; populated fields:
  //   review.confidence             summary body
  //   review.inlineComments         inlines (re-derived below;
  //                                   we use the recorder for
  //                                   artifact fidelity)
  //   findings                      kill-filter survivors + meta-review output
  //   rejectedFindings              kill-filter rejections
  //   lensTelemetry                 per-expert cost rows
  //   walkthrough + classification  walkthrough output
  //   priorFindingsSummary          only on re-review
  //   coverage gaps                  only when rtk disabled etc.
  const review = finalState?.review;
  const findingsPosted = finalState?.findings ?? [];
  const rejectedFindings = finalState?.rejectedFindings ?? [];
  const lensTelemetry = finalState?.lensTelemetry ?? [];
  const orchestratorTelemetry =
    finalState?.review?.telemetry
      ? {
          lens: "orchestrator",
          model: finalState.review.telemetry.model || "",
          provider: finalState.review.telemetry.provider || "",
          inputTokens: finalState.review.telemetry.inputTokens || 0,
          outputTokens: finalState.review.telemetry.outputTokens || 0,
          reasoningTokens: finalState.review.telemetry.reasoningTokens || 0,
          cacheReadTokens: finalState.review.telemetry.cacheReadTokens || 0,
          cacheWriteTokens: finalState.review.telemetry.cacheWriteTokens || 0,
          costUsd: finalState.review.telemetry.costUsd || 0,
          stepCount: finalState.review.telemetry.stepCount || 0,
        }
      : null;
  const walkthrough = finalState?.walkthrough || "";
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
  // Pull coverage gaps from the runner's state. The narrate
  // sub-stage populates `state.coverageGaps` from
  // walkthroughCoverageGaps (rtk disabled, failed experts,
  // etc.). The boop-210-5 retro: this used to be a hard-coded
  // `[]` and the artifact's coverage.json always lied about
  // what was surfaced. Read the real value when present; fall
  // back to `[]` only when the runner failed before the
  // narrate stage (state is null).
  const walkthroughCoverageGaps: string[] =
    finalState?.coverageGaps || [];
  // Reasoning content emitted by the narrator model. Empty
  // when the model has reasoning disabled (most models
  // today) or when BOOP_DEBUG was not set on the runner. The
  // artifact writer only materialises `reasoning.md` when
  // both debug=true and reasoning has content.
  const reasoning: string[] = finalState?.review?.reasoning || [];
  // BOOP_DEBUG=1 surfaces the operator's intent to audit
  // the model's reasoning. Read it from the env directly
  // (the runner's Ctx.debug is also 1 but stays internal).
  const debug = !!env.BOOP_DEBUG;
  // Full run log (every JSON line the runner emitted). The
  // runner attaches a live reference to state.runLog; we
  // snapshot the lines here so a future deps.log call
  // (rare, but possible from background cleanup tasks)
  // doesn't leak into a finalized artifact. Empty when
  // the runner failed before handshake (state is null).
  const runLog: string[] = finalState?.runLog
    ? finalState.runLog.slice()
    : [];
  // Per-stage timing rows. Surfaced as timing.json by the
  // artifact writer. Empty when the runner failed before
  // the macro stage executor entered.
  const stageTiming = finalState?.stageTiming || [];
  // Expert failures (the dispatch stage populates this).
  // Surfaced as expert-failures.json by the artifact writer.
  // The placeholder summary already surfaces these in the
  // body; the artifact gives the operator the same data
  // without re-running.
  const expertFailures: Array<{ name: string; err: unknown }> =
    finalState?.failedExperts || [];

  // First pass: write the static pieces (manifest, summary,
  // status, inlines, telemetry). The dir is initialised here so
  // the empty-state manifests exist even when the runner failed.
  await writeArtifact(
    {
      prOwner: pr.owner,
      prRepo: pr.repo,
      prNumber: pr.number,
      prHeadSha: headSha,
      prBaseRef: baseRef,
      prBaseSha: baseSha,
      prUrl: pr.url,
      startedAt,
      finishedAt,
      durationMs:
        new Date(finishedAt).getTime() - new Date(startedAt).getTime(),
      model: env.OPENROUTER_MODEL || "minimax/minimax-m3",
      toolsEnabled: process.env.BOOP_TOOLS_ENABLED !== "0",
      debug,
      inlineCount: recorder.inlines.length,
      findingEmitted: findingsPosted.length + rejectedFindings.length,
      findingPosted: findingsPosted.length,
      findingRejected: rejectedFindings.length,
      confidence: review?.confidence ?? null,
      parseFailed,
      outDir,
      reviewId,
      reasoning: reasoning.length > 0 ? reasoning : undefined,
      // New: full run log + per-stage timing + expert
      // failures. The artifact writer materializes these
      // to run.jsonl / timing.json / expert-failures.json
      // so an operator reading the artifact 30 minutes later
      // sees the same call sequence they would have seen
      // by tailing stdout.
      runLog,
      stageTiming,
      expertFailures,
    },
    recorder,
    walkthrough,
    walkthroughCoverageGaps,
    findingsPosted,
    rejectedFindings,
    priorSummary,
    orchestratorTelemetry,
    lensTelemetry,
    repoDir,
    headSha,
    [], // changedPaths filled in below; second pass
    {
      parseError: review?.parseError ?? null,
      rawLlmOutput: review?._rawLlmOutput ?? null,
    },
  );

  // changedPaths: walk the diff metadata so the operator can
  // see the changed surface locally.
  //
  // `git diff A..B` and `git diff A...B` both require a merge
  // base — with a partial clone that has only A and B at
  // --depth=1, the merge base is often absent (e.g. when the PR
  // was rebased onto a stale base ref, or when A and B are
  // unrelated). We use `git diff A B` (no dots, direct
  // two-commit compare) which ignores merge base entirely.
  // Falls back to fetching the base ref name when the SHA
  // isn't known, and to merging A and B at depth 0 as a last
  // resort.
  let changedPaths: string[] = [];
  let diffRange = `${baseSha || baseRef} ${headSha}`;
  try {
    const { stdout: namesOut } = await execFile(
      "git",
      ["diff", "--name-only", ...diffRange.split(" ")],
      { cwd: repoDir, maxBuffer: 1 << 20 },
    );
    changedPaths = namesOut.split("\n").map((s) => s.trim()).filter(Boolean);
  } catch (err) {
    console.warn(
      `[review] git diff ${diffRange} failed (${(err as Error).message?.split("\n")[0] ?? ""}); trying fetch-and-merge-base.`,
    );
    // Last-resort: unshallow the clone (fetch deeper history
    // up to 50 commits) so git can locate a merge base. Costs
    // network + a few seconds, but only on the unhappy path.
    try {
      await execFile(
        "git",
        ["fetch", "--deepen=50", "origin", headSha, baseSha || baseRef],
        { cwd: repoDir },
      );
      const { stdout: mergeBase } = await execFile(
        "git",
        ["merge-base", baseSha || baseRef, headSha],
        { cwd: repoDir },
      );
      const mb = mergeBase.stdout.trim();
      diffRange = `${mb}..${headSha}`;
      const { stdout: namesOut2 } = await execFile(
        "git",
        ["diff", "--name-only", diffRange],
        { cwd: repoDir, maxBuffer: 1 << 20 },
      );
      changedPaths = namesOut2.split("\n").map((s) => s.trim()).filter(Boolean);
    } catch (_err2) {
      console.warn(
        `[review] could not compute changedPaths; artifact will record this gap.`,
      );
    }
  }

  // Second pass: re-emit with the changedPaths populated so the
  // artifact has the diff/snippets directory.
  await writeArtifact(
    {
      prOwner: pr.owner,
      prRepo: pr.repo,
      prNumber: pr.number,
      prHeadSha: headSha,
      prBaseRef: baseRef,
      prBaseSha: baseSha,
      prUrl: pr.url,
      startedAt,
      finishedAt,
      durationMs:
        new Date(finishedAt).getTime() - new Date(startedAt).getTime(),
      model: env.OPENROUTER_MODEL || "minimax/minimax-m3",
      toolsEnabled: process.env.BOOP_TOOLS_ENABLED !== "0",
      debug,
      inlineCount: recorder.inlines.length,
      findingEmitted: findingsPosted.length + rejectedFindings.length,
      findingPosted: findingsPosted.length,
      findingRejected: rejectedFindings.length,
      confidence: review?.confidence ?? null,
      parseFailed,
      outDir,
      reviewId,
      reasoning: reasoning.length > 0 ? reasoning : undefined,
      runLog,
      stageTiming,
      expertFailures,
    },
    recorder,
    walkthrough,
    walkthroughCoverageGaps,
    findingsPosted,
    rejectedFindings,
    priorSummary,
    orchestratorTelemetry,
    lensTelemetry,
    repoDir,
    headSha,
    changedPaths,
    {
      parseError: review?.parseError ?? null,
      rawLlmOutput: review?._rawLlmOutput ?? null,
    },
  );

  console.log("");
  console.log(`[review] artifact written to ${outDir}`);
  if (parseFailed) {
    if (failureReason) {
      console.log(`[review] runner FAILED: ${failureReason}`);
    }
    console.log(`[review] see ${outDir}/summary.md for the failure reason`);
    process.exit(1);
  }
  console.log(
    `[review] summary: 1, inlines: ${recorder.inlines.length}, status PATCHes: ${recorder.calls.updateComment}`,
  );
}

async function cloneOrFetch(pr: PRRef, headSha: string, baseRef: string, baseSha: string | undefined, repoDir: string) {
  // Use the operator's `gh auth` token for the remote. The
  // runner doesn't need App credentials in local mode (the
  // makeOctokit override returns the fake Octokit directly).
  const remote = `https://github.com/${pr.owner}/${pr.repo}.git`;
  let exists = false;
  try {
    const { stdout } = await execFile("git", ["rev-parse", "HEAD"], { cwd: repoDir });
    if (stdout.trim()) exists = true;
  } catch (_) {
    exists = false;
  }
  if (!exists) {
    console.log(`[review] cloning ${pr.owner}/${pr.repo} into ${repoDir}`);
    // Use --depth=1 + --filter=blob:none so a long history
    // doesn't balloon /tmp. The runner only needs the head
    // commit tree.
    await execFile("git", [
      "clone",
      "--depth=1",
      "--filter=blob:none",
      "--no-checkout",
      remote,
      repoDir,
    ]);
  }
  // Fetch both sides of the PR's diff so `git diff base...head`
  // (used by the artifact writer AND by the prior-findings
  // sub-stage on re-reviews) can find a merge base. A partial
  // clone without these refs errors with "fatal: ...: no merge
  // base". We pass --depth=1 so the fetch is bounded.
  //
  // Prefer fetching the base SHA directly (the canonical
  // "what the PR was branched from" ref); fall back to the
  // base ref name when the SHA isn't known.
  const baseFetch = baseSha || baseRef;
  await execFile("git", ["fetch", "--depth=1", "origin", headSha], { cwd: repoDir });
  await execFile("git", ["fetch", "--depth=1", "origin", baseFetch], { cwd: repoDir });
  // Hard-checkout the head SHA so the runner sees the post-diff
  // tree at the right commit.
  await execFile("git", ["checkout", "-f", headSha], { cwd: repoDir });
  // Make sure the working tree sees the head contents (filter=blob:none
  // partial clones don't always materialize on `git checkout`).
  // Force a sparse-checkout off, then checkout-index. This is
  // a no-op on full clones and a no-op on git ≥2.36 where
  // --filter=blob:none auto-materializes.
  try {
    await execFile("git", ["checkout-index", "-a", "-f"], { cwd: repoDir });
  } catch (_err) {
    // Older git; ignore — the runner's `git show HEAD:path`
    // path doesn't need a working tree.
  }
}

main().catch((err) => {
  console.error("[review] fatal:", err);
  process.exit(1);
});