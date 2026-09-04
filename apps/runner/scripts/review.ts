// `bun run review` — local PR reviewer.
//
// Usage:
//   bun run review <PR_URL_or_owner_repo_number> [--out <dir>] [--model <id>] [--mode <name>]
//   bun run review https://github.com/qubitquilt/boop/pull/191
//   bun run review qubitquilt/boop#191 --out /tmp/boop-qa
//   bun run review qubitquilt/boop#191 --mode runner-clone --out /tmp/boop-clone-check
//
// What this does:
//   1. Resolves the PR via `gh` (the operator's token, not the
//      GitHub App — fully local, no App credentials needed).
//   2. Clones the repo at the PR head SHA into a temp workdir.
//      In default (`local`) mode, the script clones with the
//      operator's `gh auth` token; in `runner-clone` mode, the
//      runner's real cloneRepo(token, ctx, deps) runs
//      end-to-end (use this to verify apps/runner/src/lib/git.ts
//      changes — e.g. the credential-format fix at commit
//      2797fac — without a K8s cluster).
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
//   For --mode=runner-clone:
//     gh                — `gh auth token` must return a non-empty token
//                          (or set BOOP_LOCAL_INSTALLATION_TOKEN manually)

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
import { verifyArtifact, writeArtifact } from "./artifact-writer.ts";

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

// Mode determines whether `bun run review` clones the repo
// itself (default) or lets the runner's real cloneRepo path
// run end-to-end.
//
//   local        — script clones with the operator's `gh auth`
//                  token via plain `git clone`, then stubs
//                  deps.cloneRepo to a no-op + postStatus.
//                  Default. Cheapest, but never exercises
//                  cloneRepo (so credential-format bugs there
//                  go undetected).
//
//   runner-clone — script does NOT clone. The runner's real
//                  cloneRepo(token, ctx, deps) runs end-to-end:
//                  it writes the credential helper file,
//                  gitconfig, then `git clone`s github.com
//                  using the operator's `gh auth token` (passed
//                  through BOOP_LOCAL_INSTALLATION_TOKEN).
//                  Use this to verify the production clone path
//                  without a K8s cluster — e.g. after changing
//                  apps/runner/src/lib/git.ts or the credential
//                  format. Requires the repo to be private OR
//                  the token to have read access; public repos
//                  clone fine without a token, so the
//                  credential-format code path runs but auth is
//                  trivially satisfied.
type ReviewMode = "local" | "runner-clone";

// parseArgs does a tiny positional + flag parse. We keep it
// dependency-free; the operator ergonomics matter more than a
// full arg-parser library.
function parseArgs(argv: string[]): {
  prArg: string | null;
  outDir: string | null;
  model: string | null;
  workdir: string | null;
  mode: ReviewMode;
  help: boolean;
} {
  const out: ReturnType<typeof parseArgs> = {
    prArg: null,
    outDir: null,
    model: null,
    workdir: null,
    mode: "local",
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
    } else if (a === "--mode") {
      const v = argv[++i];
      if (v !== "local" && v !== "runner-clone") {
        console.error(`[review] unknown --mode '${v}'; expected 'local' or 'runner-clone'`);
        process.exit(2);
      }
      out.mode = v;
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
  --mode <name>    clone behavior (default: local)
                     local        — script clones with \`gh auth\`; deps.cloneRepo is a no-op
                     runner-clone — runner's real cloneRepo() runs end-to-end using \`gh auth token\`
  --help, -h       show this help

Environment:
  OPENROUTER_API_KEY    required
  gh                    must be authed (gh auth status)

Examples:
  bun run review https://github.com/qubitquilt/boop/pull/191
  bun run review qubitquilt/boop#191 --out /tmp/boop-qa
  bun run review qubitquilt/boop#191 --mode runner-clone --out /tmp/boop-clone-check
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

  // In local mode, the script clones with the operator's `gh
  // auth` token (cheap, no credential-format code path
  // exercised). In runner-clone mode, the runner's real
  // cloneRepo() does the clone end-to-end using a real token
  // passed via BOOP_LOCAL_INSTALLATION_TOKEN. This is the
  // mode to use after touching apps/runner/src/lib/git.ts —
  // particularly the credential-format fix at commit
  // 2797fac ("writeCredentialFile"). Pre-create repoDir so
  // cloneRepo's fs.mkdir doesn't race; cloneRepo's
  // `fs.rm(..., { recursive: true, force: true })` at line
  // 113 of git.ts will wipe whatever's there.
  let localInstallationToken: string | null = null;
  if (args.mode === "local") {
    await cloneOrFetch(pr, headSha, baseRef, baseSha, repoDir);
  } else {
    await fs.mkdir(repoDir, { recursive: true });
    // Prefer the env override (useful in CI / non-gh setups)
    // over shelling out to `gh auth token`.
    if (process.env.BOOP_LOCAL_INSTALLATION_TOKEN) {
      localInstallationToken = process.env.BOOP_LOCAL_INSTALLATION_TOKEN;
    } else {
      try {
        const { stdout } = await execFile("gh", ["auth", "token"], {
          maxBuffer: 1 << 20,
        });
        localInstallationToken = stdout.trim();
      } catch (err) {
        console.error(
          `[review] --mode=runner-clone requires \`gh auth token\` to succeed (got: ${String(err)})`,
        );
        console.error(
          "[review] run `gh auth status` first or pass a token via BOOP_LOCAL_INSTALLATION_TOKEN.",
        );
        process.exit(2);
      }
    }
    if (!localInstallationToken) {
      console.error("[review] no installation token available; aborting.");
      process.exit(2);
    }
  }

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
    // Q3 2026 in-flight dispatch snapshot. Default to a
    // file under the workdir so a retry of the same run
    // (re-invoke with the same --workdir) skips experts
    // the previous attempt finished. Operators running a
    // fresh review override via BOOP_DISPATCH_SNAPSHOT_PATH=
    // or by changing --workdir.
    BOOP_DISPATCH_SNAPSHOT_PATH: path.join(workdir, "expert-progress.json"),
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

  // runner-clone mode: hand the `gh auth` token to the runner
  // so its real cloneRepo() writes the credential file with a
  // usable value. Without this, handshakeStage defaults to
  // installationToken = "local" and cloneRepo would write
  // `https://x-access-token:local@github.com` into the store
  // helper, which fails auth on real github.com clones.
  if (args.mode === "runner-clone" && localInstallationToken) {
    env.BOOP_LOCAL_INSTALLATION_TOKEN = localInstallationToken;
  }

  // Build the fake Octokit and inject it via the runner's
  // makeOctokit override. makeOctokit is the seam — the runner
  // calls it in handshake to build the production client; we
  // short-circuit and hand back our recorder.
  const recorder = makeArtifactRecorder();

  console.log("[review] starting runner");
  console.log(`  PR:           ${pr.owner}/${pr.repo}#${pr.number}`);
  console.log(`  Head:         ${headSha.slice(0, 12)}  Base: ${baseRef}`);
  console.log(`  Model:        ${env.OPENROUTER_MODEL}`);
  console.log(`  Mode:         ${args.mode}${args.mode === "runner-clone" ? " (runner cloneRepo runs end-to-end)" : " (script pre-cloned; cloneRepo stubbed)"}`);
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
    // Local mode: skip the runner's cloneRepo (the script
    // pre-cloned above with `gh auth`). runner-clone mode:
    // omit the override so the runner's real cloneRepo(token,
    // ctx, deps) runs end-to-end, including the credential-
    // format code path that commit 2797fac fixed.
    const runOverrides: Parameters<typeof run>[1] = {
      // Inject the recorder Octokit. makeOctokit is called by
      // the handshake stage to assemble the real client; the
      // fake satisfies OctokitLike so the runner uses it for
      // every subsequent API call.
      makeOctokit: (_token: string) => recorder.octokit,
      // No retries / pauses in tests — speed up the local
      // loop.
      stageMaxAttempts: 1,
      sleep: async () => {},
    };
    if (args.mode === "local") {
      runOverrides.cloneRepo = async (_token, _ctx, deps) => {
        await deps.postStatus("clone");
      };
    }
    finalState = await run(env, runOverrides);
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
      // Q3 2026 in-flight dispatch snapshot. The runner
      // maintained it during dispatch; the artifact writer
      // copies it as expert-progress.json.
      dispatchSnapshotPath: env.BOOP_DISPATCH_SNAPSHOT_PATH,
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
      dispatchSnapshotPath: env.BOOP_DISPATCH_SNAPSHOT_PATH,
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

  // Verify the artifact actually landed. The 2026-09-04
  // artifact audit found 6 of 18 runs with an empty output
  // dir — the process died between dir creation and the
  // writes, or a write threw, and nothing surfaced it. The
  // review itself is already posted at this point, so this
  // must not change the exit code; it names the gap loudly so
  // the operator (and the review-all summary) sees it.
  const verification = await verifyArtifact(outDir);
  if (verification.missing.length > 0 || verification.empty.length > 0) {
    console.error(
      `[review] ARTIFACT INCOMPLETE in ${outDir}: missing [${verification.missing.join(", ")}], empty [${verification.empty.join(", ")}]`,
    );
  }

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