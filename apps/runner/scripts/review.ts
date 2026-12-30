// `bun run review` — local PR reviewer.
//
// Usage:
//   bun run review <PR_URL_or_owner_repo_number> [--out <dir>] [--model <id>] [--mode <name>]
//   bun run review https://github.com/qubitquilt/boop/pull/191
//   bun run review qubitquilt/boop#191
//   bun run review qubitquilt/boop#191 --mode runner-clone
//
// Path convention (paths.ts) — zero configuration:
//   $BOOP_HOME (default ~/.boop) roots everything:
//     $BOOP_HOME/reviews/<org>-<repo>/<pr#>/<commit-hash>/workdir
//     $BOOP_HOME/reviews/<org>-<repo>/<pr#>/<commit-hash>/output
//   Dirs are created automatically. Re-running the same PR
//   resolves the same dirs, which makes runs resumable: the
//   clone is fetched/checked out in place (not re-cloned) and
//   the dispatch snapshot inside workdir records what each
//   expert already did.
//
// Crash recovery (resume.ts):
//   default        resume — experts whose last attempt threw are
//                  retried; successful experts' findings carry
//                  forward; the narrator re-runs automatically
//   --rerun-partial  a triage LLM call reads the failure evidence
//                  (thrown errors, empty results, run log tail)
//                  and decides at its discretion which experts
//                  to re-run
//   --rerun-full   wipe workdir + output, start from scratch
//
// What this does:
//   1. Resolves the PR via `gh` (the operator's token, not the
//      GitHub App — fully local, no App credentials needed).
//   2. Clones the repo at the PR head SHA into the workdir.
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
//      kill-filter, telemetry, diff snippets) under output.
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
// Optional env:
//   BOOP_HOME           — override the boop home dir (default ~/.boop)

import fs from "node:fs/promises";
import path from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { buildOrchestratorLensRow, run } from "../src/index.ts";
import { stripTrailingChars } from "../src/lib/strings.ts";
import { loadConfig } from "../src/lib/config.ts";
import { REVIEW_CLONE_DEPTH } from "../src/lib/git.ts";
import { lensContributed } from "../src/lib/lens_telemetry.ts";
import { realFailedExperts } from "../src/lib/empty_panel.ts";
import {
  findingsLedgerPath,
  parseRunIndexRows,
  pickPreviousHeadSha,
  type RunIndexRow,
} from "../src/lib/prior_findings.ts";
import type { Ctx, Deps, Finding, LensTelemetry } from "../src/types.ts";
import {
  makeArtifactRecorder,
  type ArtifactRecorder,
} from "./artifact-octokit.ts";
import { verifyArtifact, writeArtifact } from "./artifact-writer.ts";
import {
  FIX_PROMPT_FILENAME,
  loadLocalFixPrompt,
  resolveLatestArtifactDir,
  type FixPromptInclude,
} from "./fix-prompt.ts";
import {
  reviewRunDirs,
  ensureReviewDirs,
  repoCachePath,
  expandTilde,
} from "./paths.ts";
import {
  ensureSharedRepo,
  fetchSha,
  fetchRef,
  bindRef,
  deepenSha,
  addWorktree,
  pruneWorktree,
  gitEnvNoLfs,
} from "./repo-cache.ts";
import { collectPreflight, formatPreflight, scopeMismatch } from "./status.ts";
import { readRange, type RangeMeasurement } from "./diff-range.ts";
import { previewExitCode, renderPreviewTable } from "../src/lib/selection.ts";
import { runSelection } from "../src/lib/selection_collect.ts";
import { resolveDiffScope } from "../src/lib/diff_scope.ts";
import { readPrFileListViaGh } from "./pr_files.ts";
import { resolveSkillSource, skillSourceCandidates } from "../src/local-cli/assets.ts";
import {
  applyOverrides,
  rerunOverrides,
  type RerunRequest,
  type RerunOverrides,
} from "../src/local-cli/commands.ts";
import { runDoctor } from "../src/local-cli/doctor.ts";
import { stageSkillCatalog } from "../src/local-cli/skill-assets.ts";
import { summarizeUsage } from "../src/local-cli/usage.ts";
import { resolveRunCoverage, type FinalSummaryInput } from "../src/local-cli/summary.ts";
import type { RepoContext } from "../src/lib/repo_context.ts";
import type { ProgressWarning } from "../src/local-cli/progress.ts";
import {
  LocalReviewPresenter,
  selectPresenterMode,
  type PresenterMode,
} from "../src/local-cli/presenter.ts";
import {
  inspectPreviousRun,
  applyResume,
  applyPartialResume,
  applyFullWipe,
  clearOutputDir,
  type RerunMode,
} from "./resume.ts";

const execFile = promisify(execFileCb);
// Wave 1a: `make build-local-cli` exports BOOP_VERSION from git describe
// (the build script bakes it into the compiled binary); the literal is
// the fallback for source-mode runs without the env stamp.
const CLI_VERSION = process.env.BOOP_VERSION || "0.1.0";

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
    const [, owner, repo, number] = urlMatch;
    if (!owner || !repo || !number) return null;
    return {
      owner,
      repo,
      number: Number(number),
      url: stripTrailingChars(input, "/"),
    };
  }
  // owner/repo#number form
  const shortMatch = input.match(/^([^/\s]+)\/([^/\s#]+)#(\d+)$/);
  if (shortMatch) {
    const [, owner, repo, number] = shortMatch;
    if (!owner || !repo || !number) return null;
    return {
      owner,
      repo,
      number: Number(number),
      url: `https://github.com/${owner}/${repo}/pull/${number}`,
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

// commandLineArgs normalizes the two argv shapes the local reviewer
// has: `bun scripts/review.ts <args>` and the compiled `boop-review
// <args>`. The source form carries the script path at argv[1]; the
// compiled form carries the first user argument there.
export function commandLineArgs(argv: string[] = process.argv): string[] {
  const first = argv[1];
  if (!first) return [];
  let scriptPath: string | null = null;
  try {
    scriptPath = fileURLToPath(import.meta.url);
  } catch {
    // The entry path could not be resolved. The compiled shapes below
    // are recognised without it, so the entry still never lands in
    // the PR argument.
  }
  if (isEntryPathArg(first, scriptPath)) {
    return argv.slice(2);
  }
  return argv.slice(1);
}

/**
 * Does this argv entry carry the command's own path rather than a
 * user argument?
 *
 * Bun's compiled executable has shipped more than one argv shape:
 * the first user argument at argv[1], and the embedded entry path
 * ("compiled://root/<name>" or "/$bunfs/root/<name>") at argv[1].
 * Both the script path and the embedded entry path are dropped, so
 * the entry never lands in the PR argument.
 *
 * `scriptPath` is null when the entry path could not be resolved;
 * the compiled shapes are still recognised in that case.
 */
export function isEntryPathArg(
  first: string,
  scriptPath: string | null,
): boolean {
  if (scriptPath && path.resolve(first) === path.resolve(scriptPath)) {
    return true;
  }
  return (
    /\.tsx?$/.test(first) ||
    first.startsWith("compiled://") ||
    first.includes("/$bunfs/")
  );
}

// parseArgs does a tiny positional + flag parse. We keep it
// dependency-free; the operator ergonomics matter more than a
// full arg-parser library.
export function parseArgs(argv: string[]): {
  command: "doctor" | "self-check" | "prompt" | null;
  prArg: string | null;
  outDir: string | null;
  include: FixPromptInclude;
  model: string | null;
  workdir: string | null;
  mode: ReviewMode;
  rerun: RerunMode | null;
  preview: boolean;
  noTui: boolean;
  verbose: boolean;
  version: boolean;
  help: boolean;
} {
  const out: ReturnType<typeof parseArgs> = {
    command: null,
    prArg: null,
    outDir: null,
    include: "actionable",
    model: null,
    workdir: null,
    mode: "local",
    rerun: null,
    preview: false,
    noTui: false,
    verbose: false,
    version: false,
    help: false,
  };
  let promptFilterSpecified = false;
  let reviewOnlyFlag: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      out.help = true;
    } else if (a === "--version") {
      out.version = true;
    } else if (a === "--preview") {
      reviewOnlyFlag ??= a;
      out.preview = true;
    } else if (a === "--no-tui") {
      reviewOnlyFlag ??= a;
      out.noTui = true;
    } else if (a === "--verbose") {
      reviewOnlyFlag ??= a;
      out.verbose = true;
    } else if (a === "--out") {
      out.outDir = argv[++i] || null;
    } else if (a === "--all") {
      promptFilterSpecified = true;
      out.include = "all";
    } else if (a === "--include") {
      promptFilterSpecified = true;
      const v = argv[++i];
      if (v !== "actionable" && v !== "all") {
        console.error(
          `[review] unknown --include '${v}'; local artifacts support 'actionable' or 'all' (nothing is posted to GitHub, so there is no 'posted' filter)`,
        );
        process.exit(2);
      }
      out.include = v;
    } else if (a === "--model") {
      reviewOnlyFlag ??= a;
      out.model = argv[++i] || null;
    } else if (a === "--workdir") {
      reviewOnlyFlag ??= a;
      out.workdir = argv[++i] || null;
    } else if (a === "--mode") {
      reviewOnlyFlag ??= a;
      const v = argv[++i];
      if (v !== "local" && v !== "runner-clone") {
        console.error(`[review] unknown --mode '${v}'; expected 'local' or 'runner-clone'`);
        process.exit(2);
      }
      out.mode = v;
    } else if (a === "--rerun-full" || a === "--rerun-partial") {
      reviewOnlyFlag ??= a;
      const v: RerunMode = a === "--rerun-full" ? "full" : "partial";
      if (out.rerun && out.rerun !== v) {
        console.error("[review] --rerun-full and --rerun-partial are mutually exclusive");
        process.exit(2);
      }
      out.rerun = v;
    } else if (a === "review" && i === 0) {
      // The original boop-review syntax without a subcommand still works.
    } else if (a === "doctor" || a === "self-check" || a === "prompt") {
      out.command = a;
    } else if (a && !a.startsWith("-")) {
      out.prArg = a;
    } else if (a) {
      console.error(`[review] unknown option: ${a}`);
      process.exit(2);
    }
  }
  if (promptFilterSpecified && out.command !== "prompt") {
    console.error("[review] --all and --include are only valid for prompt");
    process.exit(2);
  }
  if (out.command === "prompt" && reviewOnlyFlag) {
    console.error(`[review] ${reviewOnlyFlag} is only valid for review; prompt reads an existing artifact`);
    process.exit(2);
  }
  return out;
}

const HELP = `Usage: boop-local review <PR_URL_or_owner/repo#N> [options]
       boop-local doctor
       boop-local self-check
       boop-local prompt (<PR_URL_or_owner/repo#N> | --out <dir>) [--all | --include actionable|all]

The legacy boop-review command and positional review syntax remain supported.

Prompt:
  prompt           re-render the agent fix prompt from the newest local review
                   artifact, ready to paste to a coding agent or pipe to a file.
                   No gh call or OpenRouter key needed.
  --include <set>  actionable (default): findings that survived the kill
                   filter and the validator. all: also the rejected rows,
                   labeled with their drop reason, in a context-only section.
  --all            shorthand for --include all (prompt only)
  --out <dir>      read this artifact directory instead of resolving the PR's
                   newest one under $BOOP_HOME

Review options:
  --model <id>     override the OpenRouter model (default: OPENROUTER_MODEL env or openrouter/auto)
  --mode <name>    clone behavior (default: local)
                     local        — script clones with \`gh auth\`; deps.cloneRepo is a no-op
                     runner-clone — runner's real cloneRepo() runs end-to-end using \`gh auth token\`
  --workdir <dir>  override the staging directory (default: $BOOP_HOME/reviews/<org>-<repo>/<pr#>/<sha>/workdir)
  --out <dir>      override the artifact output directory (default: $BOOP_HOME/reviews/<org>-<repo>/<pr#>/<sha>/output)
  --rerun-partial  crash recovery: a triage LLM reads the previous run's
                   failures and decides which experts to re-run
  --rerun-full     crash recovery bypass: wipe workdir + output and
                   start this review from scratch
  --preview        dry run: clone the PR, run the deterministic file
                   selector, print one line per changed file with its
                   will-review decision and reason, then exit. No LLM
                   call, no artifact, nothing posted.
  --no-tui         use plain stage output even in a terminal
  --verbose        keep the runner's raw JSON logs

Global options:
  --version        print the local CLI version
  --help, -h       show this help

Interactive keys:
Ctrl/Cmd+K       open commands (model, mode, rerun)
Up/Down + Enter  select and expand stage details

Paths:
  Runs follow the BOOP_HOME convention (see scripts/paths.ts):
    $BOOP_HOME (default ~/.boop)
      reviews/<org>-<repo>/<pr#>/<commit-hash>/
        workdir/    clone + skill mount + expert-progress snapshot
        output/     artifact bundle (summary.md, inlines.json, ...)
  Dirs are created automatically. Re-running the same PR reuses
  the same dirs: the clone is updated in place, experts that
  already succeeded are skipped, and experts whose last attempt
  threw are retried (default resume). The artifact in output/
  always reflects only the most recent run.

Environment:
  OPENROUTER_API_KEY    required
  BOOP_HOME             optional; roots the path tree (default ~/.boop)
  gh                    must be authed (gh auth status)

Examples:
  boop-local review https://github.com/qubitquilt/boop/pull/191
  boop-local review 'qubitquilt/boop#191'
  boop-local review 'qubitquilt/boop#191' --mode runner-clone
  boop-local review 'qubitquilt/boop#191' --rerun-partial
  boop-local review 'qubitquilt/boop#191' --rerun-full
  BOOP_HOME=~/scratch/.boop boop-local review 'qubitquilt/boop#191'
  boop-local prompt 'qubitquilt/boop#191' > fix-prompt.md
`;

// A queued rerun re-enters main() with the settings the palette
// chose. They travel as arguments because main() re-parses argv on
// every entry — mutating the parsed args alone would be discarded.
// The shape is the palette's own override shape, so a new setting
// cannot silently no-op here.
type LocalRunOverrides = Partial<RerunOverrides>;

/**
 * The final summary input, assembled from the run's own numbers.
 *
 * Exported so a test can run the real assembly. The repository
 * context's loss reaches the coverage claim and the summary rows
 * through this function, so that leg is executed by the test rather
 * than re-implemented in it (PR #1408 review, F2). The values are
 * the run's own: the coverage claim the summary stage reported, the
 * counts the run gathered, and the repo context the runner read.
 */
export function buildFinalSummaryInput(params: {
  ok: boolean;
  confidence: string | null;
  verdict: string | null;
  runCoverage: string | null;
  openBlocking: number;
  findingsKept: number;
  findingsRejected: number;
  inlineCount: number;
  failedExperts: number;
  coverageGaps: number;
  unanchoredFindings: number;
  classifierDegraded: boolean;
  warnings: ProgressWarning[];
  durationMs: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  artifactDir: string;
  model: string;
  repoContext: RepoContext | null | undefined;
}): FinalSummaryInput {
  // The local evidence wins over the run's own coverage claim: a gap,
  // a failed expert, an unanchored finding, or a lost repo skill file
  // means the review covered less than "complete", whatever the
  // summary stage reported.
  const { coverage, repoSkillLoss } = resolveRunCoverage({
    gaps: params.coverageGaps,
    failedExperts: params.failedExperts,
    unanchored: params.unanchoredFindings,
    classifierDegraded: params.classifierDegraded,
    runCoverage: params.runCoverage,
    repoContext: params.repoContext,
  });
  return {
    ok: params.ok,
    confidence: params.confidence,
    verdict: params.verdict,
    coverage,
    openBlocking: params.openBlocking,
    findingsKept: params.findingsKept,
    findingsRejected: params.findingsRejected,
    inlineCount: params.inlineCount,
    failedExperts: params.failedExperts,
    coverageGaps: params.coverageGaps,
    unanchoredFindings: params.unanchoredFindings,
    // The loss, in the one shape the summary defines it: derived
    // once from the runner's repo context.
    repoSkillLoss,
    warningCount: params.warnings.length,
    warningMessages: params.warnings.map(
      (warning) =>
        `${warning.stage}: ${warning.message}${warning.detail ? ` — ${warning.detail}` : ""}`,
    ),
    durationMs: params.durationMs,
    costUsd: params.costUsd,
    inputTokens: params.inputTokens,
    outputTokens: params.outputTokens,
    artifactDir: params.artifactDir,
    model: params.model,
  };
}

export async function main(
  overrides: LocalRunOverrides = {},
  argvOverride?: string[],
  extraEnv?: Record<string, string>,
) {
  const args = applyOverrides(parseArgs(argvOverride ?? commandLineArgs()), overrides);
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  if (args.version) {
    process.stdout.write(`boop-local ${CLI_VERSION}\n`);
    return;
  }

  // `boop-local prompt` reads an artifact that already exists: no gh
  // call, no OpenRouter key, no skill catalog. It runs before every
  // preflight the review path needs.
  if (args.command === "prompt") {
    const pr = args.prArg ? parsePR(args.prArg) : null;
    if (args.prArg && !pr) {
      console.error(`[review] unrecognized PR reference: ${args.prArg}`);
      console.error("[review] expected a github.com PR URL or owner/repo#number");
      process.exitCode = 2;
      return;
    }
    let outDir = args.outDir ? expandTilde(args.outDir) : null;
    if (!outDir && pr) {
      try {
        outDir = await resolveLatestArtifactDir(pr);
      } catch (err) {
        console.error(`[review] ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
        return;
      }
    }
    if (!outDir) {
      console.error("[review] usage: boop-local prompt (<PR_URL_or_owner/repo#N> | --out <dir>) [--all | --include actionable|all]");
      process.exitCode = 2;
      return;
    }
    try {
      const { prompt } = await loadLocalFixPrompt(outDir, args.include, pr ?? undefined);
      process.stdout.write(prompt);
    } catch (err) {
      console.error(
        `[review] could not render a fix prompt from ${outDir}: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exitCode = 1;
    }
    return;
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const sourceSkillPath = path.resolve(
    scriptDir,
    "../../k8s/base/runner-config/skills",
  );
  // The skill catalog is what doctor and self-check diagnose, so a
  // missing catalog must be reported as a failed check rather than
  // aborting the command before it runs.
  let skillSource: string | null = null;
  let skillSourceError: string | null = null;
  try {
    skillSource = await resolveSkillSource([
      sourceSkillPath,
      ...skillSourceCandidates(scriptDir),
    ]);
  } catch (err) {
    skillSourceError = err instanceof Error ? err.message : String(err);
  }

  if (args.command) {
    const checks = skillSource
      ? await runDoctor({
          skillSource,
          env: process.env,
          includeExternal: args.command === "doctor",
        })
      : [
          {
            name: "skill catalog",
            ok: false,
            detail: skillSourceError || "not found",
            required: true,
          },
        ];
    process.stdout.write(
      args.command === "doctor" ? "[review] doctor\n" : "[review] self-check\n",
    );
    let failed = false;
    for (const check of checks) {
      if (!check.ok && check.required) failed = true;
      process.stdout.write(
        `[review]   ${check.ok ? "ok" : "FAIL"} ${check.name}: ${check.detail}\n`,
      );
    }
    if (failed) process.exitCode = 1;
    return;
  }

  if (!skillSource) {
    console.error(`[review] ${skillSourceError || "skill catalog not found"}`);
    process.exitCode = 2;
    return;
  }

  if (!args.prArg) {
    process.stdout.write(HELP);
    process.exitCode = 2;
    return;
  }
  const pr = parsePR(args.prArg);
  if (!pr) {
    console.error(`[review] unrecognized PR reference: ${args.prArg}`);
    console.error("[review] expected a github.com PR URL or owner/repo#number");
    process.exitCode = 2;
    return;
  }

  if (!process.env.OPENROUTER_API_KEY) {
    console.error("[review] OPENROUTER_API_KEY is not set.");
    process.exitCode = 2;
    return;
  }

  // A quoted `~` never reaches the shell's tilde expansion, so
  // `--workdir ~/scratch` would otherwise create a directory
  // literally named `~` in the current directory. Expand it here,
  // once, so every consumer sees the real path.
  if (args.workdir) args.workdir = expandTilde(args.workdir);
  if (args.outDir) args.outDir = expandTilde(args.outDir);

  // Resolve PR metadata via gh. The JSON shape differs slightly
  // between `gh pr view --json ...` versions; we use the named-
  // field form so the columns are stable across gh versions.
  let ghJson: {
    headRefName?: string;
    baseRefName?: string;
    headRefOid?: string;
    baseRefOid?: string;
    changedFiles?: number;
    title?: string;
    body?: string;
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
        "headRefName,baseRefName,headRefOid,baseRefOid,changedFiles,title,body,state",
      ],
      { maxBuffer: 1 << 20 },
    );
    ghJson = JSON.parse(stdout);
  } catch (err) {
    console.error("[review] gh pr view failed:", String(err));
    console.error("[review] is `gh auth status` succeeding? Does the PR exist?");
    process.exitCode = 2;
    return;
  }
  const headSha = ghJson.headRefOid;
  const baseRef = ghJson.baseRefName || "main";
  const baseSha = ghJson.baseRefOid;
  const state = ghJson.state;
  if (!headSha) {
    console.error("[review] gh returned no headRefOid — JSON:", JSON.stringify(ghJson));
    process.exitCode = 2;
    return;
  }
  if (state && state !== "OPEN") {
    console.warn(`[review] PR is ${state}; running anyway because that's what was asked.`);
  }

  // A CI job never gets the full-screen view, even when its runner
  // hands it a TTY: the log has to stay readable.
  const presenterMode: PresenterMode = selectPresenterMode({
    verbose: args.verbose,
    noTui: args.noTui,
    preview: args.preview,
    isTTY: !!process.stdout.isTTY,
    ci: !!process.env.CI,
  });
  const presenter = new LocalReviewPresenter({
    mode: presenterMode,
    meta: {
      pr: `${pr.owner}/${pr.repo}#${pr.number}`,
      head: headSha.slice(0, 12),
      base: baseRef,
      model: args.model || process.env.OPENROUTER_MODEL || "openrouter/auto",
      files: typeof ghJson.changedFiles === "number" ? ghJson.changedFiles : null,
    },
    reviewMode: args.mode,
    verbose: args.verbose,
  });
  if (presenterMode === "tui") {
    try {
      const { createTuiController } = await import("../src/local-cli/tui.ts");
      presenter.attachTui(
        await createTuiController(
          presenter.state.meta,
          undefined,
          (command) => presenter.handleCommand(command),
        ),
      );
    } catch (err) {
      presenter.fallbackToPlain(
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  const out = presenter;
  const queuedRerun = (): RerunRequest | null => {
    const request = presenter.takeRerunRequest();
    if (!request) return null;
    process.exitCode = 0;
    return request;
  };

  // Resolve the run dirs from the BOOP_HOME convention (paths.ts).
  // The convention keys on the head SHA, so a re-run of the same
  // PR at the same commit lands in the same dirs. --workdir /
  // --out remain the explicit escapes hatch over the convention.
  const dirs = reviewRunDirs(
    { owner: pr.owner, repo: pr.repo, number: pr.number, headSha },
    process.env,
  );
  const workdir = args.workdir || dirs.workdir;
  const repoDir = path.join(workdir, "repo");
  const skillSrc = skillSource;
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

  try {
  await ensureReviewDirs({
    home: dirs.home,
    runDir: path.dirname(workdir),
    workdir,
    output: args.outDir || dirs.output,
    // The meta dir is a convention-path concept; an explicit
    // --workdir/--out override leaves it unset (and the runner
    // degrades to pre-narrative behavior).
    metaDir: args.workdir || args.outDir ? undefined : dirs.metaDir,
  });
  out.info(`home: ${dirs.home}`);
  out.info(`staging in ${workdir}`);

  // Crash recovery (resume.ts). A re-run of the same PR + SHA
  // lands in the same dirs, so the previous attempt's evidence
  // is on disk. Default is a mechanical resume (retry experts
  // whose last attempt threw, keep the rest); --rerun-partial
  // lets a triage LLM decide what to re-run; --rerun-full wipes
  // the run dirs and starts from scratch.
  const outputDir = args.outDir || dirs.output;
  const rerunMode: RerunMode = args.rerun ?? "resume";
  if (rerunMode === "full") {
    out.info("--rerun-full: wiping workdir + output (clone, skill mount, snapshot, artifact)");
    await applyFullWipe({ workdir, output: outputDir });
    await fs.mkdir(workdir, { recursive: true });
    await fs.mkdir(outputDir, { recursive: true });
  } else {
    const prev = await inspectPreviousRun({ workdir, output: outputDir });
    if (prev.hasPreviousRun) {
      const completedNames = prev.snapshot?.completed ?? [];
      out.info(
        `previous run found · ${completedNames.length} experts completed · ${prev.failedExperts.length} failed`,
      );
      if (prev.emptyResultExperts.length > 0) {
        out.info(`empty results: ${prev.emptyResultExperts.join(", ")}`);
      }
      if (prev.parseFailed) {
        out.warn(
          `previous narrate parse failed${prev.failureReason ? `: ${prev.failureReason}` : ""}`,
        );
      }
      const plan =
        rerunMode === "partial"
          ? await applyPartialResume({ workdir, output: outputDir }, prev, {
              model: args.model || process.env.OPENROUTER_MODEL || "openrouter/auto",
              env: process.env,
            })
          : await applyResume({ workdir, output: outputDir }, prev);
      out.info(
        `${plan.mode} plan · re-run ${plan.rerun.length ? plan.rerun.join(", ") : "none"} · keep ${plan.kept.length} completed`,
      );
      if (plan.notes) {
        out.info(`triage: ${plan.notes}`);
      }
    } else if (rerunMode !== "resume") {
      out.info(`no previous run in ${workdir}; rerun flags are a no-op`);
    }
  }
  // The artifact must reflect only the run that produced it:
  // wipe output/ (derived data) after the previous run's
  // evidence has been consumed above.
  await clearOutputDir(outputDir);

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
  let staged: StagedRepo | null = null;
  if (args.mode === "local") {
    staged = await cloneOrFetch(pr, headSha, baseRef, baseSha, repoDir, out);
    // The pre-spend gate. GitHub's file count is the ground truth
    // for the PR's scope; the staged range's count is what the
    // review will actually walk. A range that reaches far past
    // GitHub's count means the diff is not the PR's diff — the
    // two-dot fallback comparing the wrong two tips — and every
    // expert, the narrative, and the selector would spend real
    // money on the wrong scope. It costs one comparison to catch
    // that before the first LLM call.
    const githubFiles =
      typeof ghJson.changedFiles === "number" ? ghJson.changedFiles : null;
    if (githubFiles !== null) {
      // Names carried through from the helper: `localFiles` and
      // `githubFiles` make a swapped pair visible at a glance, where
      // two counts both called `changedFiles` type-checked.
      const localFiles = staged.changedFiles;
      const widened = scopeMismatch(localFiles, githubFiles);
      out.info(
        `scope: ${localFiles} files in range, ${githubFiles} on GitHub${widened ? " — MISMATCH" : " — ok"}`,
      );
      if (widened) {
        out.error(
          `ABORT: the staged range ${staged.range} covers ${localFiles} files but the PR changes ${githubFiles}.`,
        );
        out.error(
          "the range is wider than the PR — a review here would grade the wrong scope. Re-run with --rerun-full to restage the clone.",
        );
        process.exitCode = 2;
        return;
      }
    } else {
      // A skipped gate must not read like a passing one: name the
      // skip and its reason.
      out.info(
        "scope: GitHub returned no file count; the scope gate is skipped for this run",
      );
    }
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
        out.error(
          `--mode=runner-clone requires \`gh auth token\` to succeed (got: ${String(err)})`,
        );
        out.error(
          "run `gh auth status` first or pass a token via BOOP_LOCAL_INSTALLATION_TOKEN.",
        );
        process.exitCode = 2;
        return;
      }
    }
    if (!localInstallationToken) {
      out.error("no installation token available; aborting.");
      process.exitCode = 2;
      return;
    }
  }

  // BOOP-297: `--preview` is a deterministic dry run. It reuses the
  // exact scope resolver and the exact selector the review pipeline
  // runs (PR review F2), so the preview and the real run cannot
  // drift. No LLM call, no artifact, nothing posted: just the per-file
  // will-review decision and reason. Exit 0 on a resolved scope;
  // exit 1 only when the scope could not be established (PR review
  // O3), which is the one outcome an operator must not mistake for
  // "this PR changes nothing reviewable".
  //
  // BOOP-358: the preview resolves the scope the same way the run
  // does — including the cross-check against the PR's own file list,
  // read through `gh` because the local path holds no Octokit client.
  // A dry run that agreed with the review about the file set but not
  // about whether the review would run at all would be a worse
  // preview than none.
  if (args.preview) {
    const scopeCtx = {
      prOwner: pr.owner,
      prRepo: pr.repo,
      prNumber: pr.number,
      prBaseRef: baseRef,
      prHeadSha: headSha,
      // The local review pins BOOP_REVIEW_NUMBER=1 (the env block below
      // sets it unconditionally), so the real run's range is the base
      // compare even on a re-run of the same PR. The preview derives
      // from the same helper with the same coordinates; if the CLI ever
      // starts pinning a higher review number, this call is the one
      // place to update.
      reviewNumber: 1,
    } as unknown as import("../src/types.ts").Ctx;
    let scope: import("../src/lib/diff_scope.ts").DiffScope;
    try {
      scope = await resolveDiffScope(scopeCtx, {
        execFile,
        repoDir,
        // The PR's changed-file list, read the way the production run
        // reads it. The reader owns the `gh` calls; the freshness rule
        // is diff_scope's own, so the preview and the production
        // refusal cannot drift.
        listPrFiles: (ctx) => readPrFileListViaGh(ctx, execFile),
        errlog: (stage, msg, extra) =>
          out.error(`${stage}: ${msg}${extra ? ` ${JSON.stringify(extra)}` : ""}`),
      });
    } catch (err) {
      out.error(String(err instanceof Error ? err.message : err));
      process.exitCode = previewExitCode(false);
      return;
    }
    // The scope line says whether the cross-check ran. A `gh` that is
    // missing, unauthenticated, or slow skips it, and a skipped check
    // is not a passed one: without this line the preview reads exactly
    // like the pre-BOOP-358 one.
    out.info(
      `scope: ${scope.changedFiles.length} changed file(s) over ${scope.range}` +
        (scope.crossChecked
          ? " — cross-checked against the PR's file list"
          : " — the cross-check was SKIPPED (no file list to check against)"),
    );
    const result = await runSelection({
      execFile,
      fs: fs as unknown as import("../src/types.ts").FsLike,
      repoDir,
      scope,
      env: process.env,
      errlog: (stage, msg, extra) =>
        out.error(`${stage}: ${msg}${extra ? ` ${JSON.stringify(extra)}` : ""}`),
    });
    out.info(renderPreviewTable(result));
    process.exitCode = previewExitCode(true);
    return;
  }

  // Copy the skill mount into place. The standalone binary reads Bun's
  // embedded assets directly; a source run copies the catalog from disk.
  await stageSkillCatalog(skillSrc, skillDst);
  const configSrc = skillMountRoot;

  // Lay out the env the runner reads. We suppress every
  // GitHub-side effect: status comment id is 0 (no POST),
  // dashboard URL is empty (no telemetry), no App credentials
  // (the runner's handshake stage reads env vars and skips
  // the App-required fields when the gate sees local mode).
  const headShort = headSha.slice(0, 7);
  const outDir = outputDir;
  // BOOP-65: mint the run id here (not inside run()) so the
  // artifact manifest, the runner's ctx.reviewId, and the
  // streams dir all reference the same id.
  const reviewId = randomUUID();
  const streamsDir = path.join(outDir, "streams", reviewId);
  presenter.state.meta.streamsDir = streamsDir;
  // The per-PR meta dir is only on the convention path (explicit
  // --workdir/--out overrides opt out). Two consumers:
  //   - the runs.jsonl index (started row below + final row in
  //     postRunBookkeeping), and
  //   - the previous head SHA for the classifier's re-review
  //     diff check: the latest index row at a different head is
  //     the commit the prior review graded, which turns the
  //     prior-findings classifier's "not verifiable" default
  //     into real fixed/still-open calls in local mode
  //     (2026-09-16 retro, action item 1).
  const prMetaDirForRun = args.workdir || args.outDir ? null : dirs.metaDir;
  const priorRows = prMetaDirForRun ? await readRunIndexRows(prMetaDirForRun) : [];
  // The readable-ledger filter lives in pickPreviousHeadSha
  // (src/lib/prior_findings.ts) — the same walk the classifier's
  // reader applies — so the previous head and the seeded findings
  // always name the same run (BOOP-381 review O3, PR #722).
  const previousHeadSha = await pickPreviousHeadSha(
    priorRows,
    prMetaDirForRun ? path.dirname(prMetaDirForRun) : null,
    reviewId,
    headSha,
    fs as unknown as import("../src/types.ts").FsLike,
  );

  // Stage the OpenRouter key into the runner's secret path
  // (the runner reads it from a file, not env, via
  // readSecretFile). The mode 0400 is enforced by the runner's
  // safe-stat check. On an idempotent re-run the previous key
  // file is still 0400, which would make the rewrite fail with
  // EACCES — loosen to 0600 first (mirrors local-run.ts).
  const keyPath = path.join(workdir, "openrouter-api-key");
  try {
    await fs.chmod(keyPath, 0o600);
  } catch {
    // File doesn't exist yet; writeFile creates it below.
  }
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
    PR_PREVIOUS_HEAD_SHA: previousHeadSha,
    // BOOP-PR-META: the per-PR meta dir above the head-SHA run
    // dir (grounding narrative + runs index). Only set on the
    // convention path — explicit --workdir/--out overrides leave
    // it unset so the runner degrades to its pre-meta behavior.
    ...(args.workdir || args.outDir ? {} : { BOOP_PR_META_DIR: dirs.metaDir }),
    // PR intent signal for the classifier + narrative prompts.
    PR_TITLE: ghJson.title || "",
    PR_BODY: ghJson.body || "",
    // Preserve any remote review-context overrides passed by the unified `boop` CLI.
    ...(extraEnv ?? {}),
    BOOP_REPO_DIR: repoDir,
    BOOP_CONFIG_SRC: configSrc,
    BOOP_LOCAL_REVIEW: "1",
    BOOP_OPENROUTER_API_KEY_PATH: keyPath,
    BOOP_STATUS_COMMENT_ID: "0",
    BOOP_REACTION_COMMENT_ID: "0",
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
    // BOOP-65: stream sinks. Every dispatch stage's SDK call
    // appends its raw event stream + summary digest under
    // <outDir>/streams/<reviewId>/<stage>/.
    BOOP_REVIEW_ID: reviewId,
    BOOP_STREAMS_DIR: streamsDir,
  };
  // GITHUB_APP_ID and friends stay unset; the local-mode
  // branch fires without a token pointer — handshakeStage
  // skips the readSecretFile call when ctx.localReview is set.
  //
  // boop-210-5 retro: bun auto-loads `apps/runner/.env.local`
  // when running from inside this directory, which leaks the
  // token pointer into process.env even though we want local
  // mode. Strip it (and the stale App names) when
  // BOOP_LOCAL_REVIEW=1 so the local-mode branches fire.
  if (env.BOOP_LOCAL_REVIEW === "1") {
    delete env.GITHUB_APP_ID;
    delete env.GITHUB_APP_INSTALLATION_ID;
    delete env.BOOP_GITHUB_APP_PRIVATE_KEY_PATH;
    delete env.BOOP_GITHUB_TOKEN_PATH;
  }
  // Default the model so the runner log line shows it.
  if (!env.OPENROUTER_MODEL) env.OPENROUTER_MODEL = "openrouter/auto";
  if (args.model) env.OPENROUTER_MODEL = args.model;

  // App identity defaults (mirror the chart's values.yaml). A
  // local shell exports none of the OPENROUTER_* identity vars —
  // only the cluster's boop-config pins them — so without these
  // buildAppIdentity drops the headers and OpenRouter records
  // the run with app_id: null (anonymous, invisible in
  // rankings). The env wins when the operator overrides.
  if (!env.OPENROUTER_HTTP_REFERER) {
    env.OPENROUTER_HTTP_REFERER = "https://qubitquilt.dev/boop";
  }
  if (!env.OPENROUTER_APP_TITLE) env.OPENROUTER_APP_TITLE = "BoopPr";
  if (!env.OPENROUTER_APP_CATEGORIES) {
    env.OPENROUTER_APP_CATEGORIES = "cloud-agent";
  }

  // Preflight (status.ts): confirm keys + skill mount, and show
  // the model + temperature each call site resolved to, with the
  // layer that decided it (env > agents.yaml > global default).
  // Uses the runner's real agents.yaml loader so the table can't
  // drift from what the pipeline does.
  const preflight = await collectPreflight({
    configSrc,
    env,
    globalModel: env.OPENROUTER_MODEL || "openrouter/auto",
  });
  const failedPreflightKeys = preflight.keys.filter((key) => !key.ok);
  if (failedPreflightKeys.length > 0) {
    for (const key of failedPreflightKeys) {
      out.error(`preflight ${key.name}: ${key.detail}`);
    }
  } else {
    out.info(
      `preflight ok · ${preflight.modelRows.length} model call sites resolved · ${preflight.agentsFile.present ? "agents.yaml loaded" : "agents.yaml absent"}`,
    );
  }
  if (args.verbose) {
    for (const line of formatPreflight(preflight)) {
      out.info(line);
    }
  }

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

  out.info(
    `starting runner · ${args.mode} mode · model ${env.OPENROUTER_MODEL}`,
  );

  const startedAt = new Date().toISOString();
  let finalState: Awaited<ReturnType<typeof run>> | null = null;
  let runError: unknown = null;

  // Started row (2026-09-16 retro, action item 3): the index gets
  // a row BEFORE the run starts. A run killed mid-flight (OOM,
  // laptop lid, SIGKILL) leaves exactly one of these rows with an
  // empty finishedAt — "what state did the last attempt leave?"
  // is answerable even when the crash produced no other artifact.
  if (prMetaDirForRun) {
    await appendRunIndex(prMetaDirForRun, {
      reviewId,
      headSha,
      startedAt,
      finishedAt: "",
      model: env.OPENROUTER_MODEL || "openrouter/auto",
      parseFailed: false,
      expertsCompleted: 0,
      expertsFailed: 0,
      status: "started",
    }, out);
  }

  const decisionTelemetry: LensTelemetry[] = [];
  try {
    // loadConfig here is a pre-flight (surface config errors before
    // the run starts). The runner mints/adopts its own ctx.reviewId
    // from BOOP_REVIEW_ID, which this script set above.
    loadConfig(env);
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
      // The local terminal owns stdout. The runner's structured
      // log lines still accumulate in run.jsonl; this writer feeds
      // the progress model and only echoes them in verbose mode.
      logWriter: out.logWriter(),
      // Keep decision-call telemetry so the final local usage total
      // matches what the run actually spent.
      decideLensTelemetry: decisionTelemetry,
      // Stage transitions use the same hook as the admin waterfall.
      postStage: (stageName, _ctx, _deps, opts) => {
        out.stage({
          id: stageName,
          scope: opts?.scope || "",
          status: opts?.status || "unknown",
          ended: !!opts?.ended,
          attempts: opts?.attempts || 0,
        });
      },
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
    runError = err;
    out.error(`runner failed: ${String(err instanceof Error ? err.message : err)}`);
  }
  const finishedAt = new Date().toISOString();
  // A thrown run leaves finalState null (the loadConfig pre-flight
  // the script expects to throw on bad config, or a stage error
  // with stageMaxAttempts=1). parseFailed alone reads false for
  // that path, which used to fall through to a "completed" index
  // row with zero experts — the third exit path collapsed the
  // started/completed distinction the started row exists to keep
  // (2026-09-16 review, B2). runThrew joins the failed-row branch.
  const runThrew = !finalState;
  const parseFailed = !!(finalState && finalState.parseFailed);
  const failureReason =
    (finalState && finalState.failureReason) ||
    (runError == null
      ? null
      : runError instanceof Error
        ? runError.message
        : String(runError));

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
  //   coverage gaps                  only when a stage could not cover its input
  const review = finalState?.review;
  const findingsPosted = finalState?.findings ?? [];
  const rejectedFindings = finalState?.rejectedFindings ?? [];
  // BOOP-360: the full ledger rides to the writer UNFILTERED — the
  // writer derives the finding totals from these arrays and routes the
  // non-issues into their own findings.json array (PR #729 F7).
  const lensTelemetry = finalState?.lensTelemetry ?? [];
  const orchestratorTelemetry = finalState
    ? buildOrchestratorLensRow(finalState)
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
  // walkthroughCoverageGaps (failed experts, etc.). The boop-210-5 retro: this used to be a hard-coded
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
      model: env.OPENROUTER_MODEL || "openrouter/auto",
      toolsEnabled: process.env.BOOP_TOOLS_ENABLED !== "0",
      debug,
      inlineCount: recorder.inlines.length,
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
      decisionTelemetry,
      stageTiming,
      expertFailures,
      // Q3 2026 in-flight dispatch snapshot. The runner
      // maintained it during dispatch; the artifact writer
      // copies it as expert-progress.json.
      dispatchSnapshotPath: env.BOOP_DISPATCH_SNAPSHOT_PATH,
      // BOOP-356: the narrator inline comments the anchor resolver
      // folded into the summary, with the resolved path-in-diff
      // marker (State.unanchoredInlines). The artifact writer emits
      // them as findings.json's `unanchored` array.
      unanchoredInlines: finalState?.unanchoredInlines,
      // BOOP-83: pre-post summary lint findings (hit count, samples).
      summaryLint: finalState?.summaryLint,
      // BOOP-PR-META provenance: which head the narrative the
      // run was grounded against was authored/amended at.
      narrativeSha: finalState?.prNarrative?.authoredAgainstSha ?? null,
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
    out.warn(
      `git diff ${diffRange} failed (${(err as Error).message?.split("\n")[0] ?? ""}); trying fetch-and-merge-base.`,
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
      const mb = mergeBase.trim();
      diffRange = `${mb}..${headSha}`;
      const { stdout: namesOut2 } = await execFile(
        "git",
        ["diff", "--name-only", diffRange],
        { cwd: repoDir, maxBuffer: 1 << 20 },
      );
      changedPaths = namesOut2.split("\n").map((s) => s.trim()).filter(Boolean);
    } catch (_err2) {
      out.warn("could not compute changedPaths; artifact will record this gap.");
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
      model: env.OPENROUTER_MODEL || "openrouter/auto",
      toolsEnabled: process.env.BOOP_TOOLS_ENABLED !== "0",
      debug,
      inlineCount: recorder.inlines.length,
      confidence: review?.confidence ?? null,
      parseFailed,
      outDir,
      reviewId,
      reasoning: reasoning.length > 0 ? reasoning : undefined,
      runLog,
      decisionTelemetry,
      stageTiming,
      expertFailures,
      dispatchSnapshotPath: env.BOOP_DISPATCH_SNAPSHOT_PATH,
      // Local-review mode: the "posts" landed in the recorder,
      // not on github.com. The manifest records this as
      // run.mode=local-recorder + totals.deliveredToGithub=false
      // so the artifact can't be misread as "the PR has this
      // comment" (2026-09-16 retro, action item 5).
      localMode: true,
      // Folded findings (2026-09-16 retro, action item 4): the
      // dedupe record bridges the findings ledger and the
      // comment's table.
      dedupeRecord: finalState?.dedupeRecord,
      // BOOP-82: the findings the summary renders in the "Also flagged
      // (not inlined)" section — the invariant's visible term, next to
      // the folded record's hidden one.
      overflowRows: finalState?.overflowRows,
      // BOOP-356: the narrator inline comments the anchor resolver
      // folded into the summary's "Findings without a resolved
      // anchor" section, each with the resolved path-in-diff marker
      // (State.unanchoredInlines). Emitted as findings.json's
      // `unanchored` array — the row a consumer acts on without
      // parsing the summary prose.
      unanchoredInlines: finalState?.unanchoredInlines,
      summaryLint: finalState?.summaryLint,
      narrativeSha: finalState?.prNarrative?.authoredAgainstSha ?? null,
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
    out.error(
      `ARTIFACT INCOMPLETE in ${outDir}: missing [${verification.missing.join(", ")}], empty [${verification.empty.join(", ")}]`,
    );
  }

  out.info(`artifact written to ${outDir}`);
  // Degradation is part of the result, not a footnote. Keep every
  // gap visible in the final status and warning count.
  //
  // BOOP-1377: the PR-type classifier left the review path, so the
  // degraded flag means the routing was guessed: the plan could not
  // be produced and the fallback panel ran.
  const degradedRouting = finalState?.classifierDegraded === true;
  const gaps = finalState?.coverageGaps ?? [];
  const unanchored = finalState?.unanchoredInlineCount ?? 0;
  if (degradedRouting) {
    out.warn(
      `the review plan was unavailable — the fallback expert panel ran instead of a plan over the change's contracts`,
    );
  }
  for (const gap of gaps) {
    out.warn(gap);
  }
  if (unanchored > 0) {
    out.warn(
      `${unanchored} finding(s) could not be anchored to a line in the diff and were folded into the summary`,
    );
  }
  // Expert counters for the index row (2026-09-16 retro, action
  // item 3): derived from the dispatch snapshot while the workdir
  // still exists — postRunBookkeeping deletes it.
  const expertCounts = await countExpertsForIndex(
    env.BOOP_DISPATCH_SNAPSHOT_PATH || null,
    finalState,
  );
  const usage = summarizeUsage({
    lens: lensTelemetry,
    decisions: decisionTelemetry,
    orchestrator: orchestratorTelemetry,
  });
  // The repository's own skill files. A failed discovery means the
  // run never learned what the repository ships, and a file it could
  // not read never reached the prompt: either way the review covered
  // less than the repository asked for. The 2026-12-04 retro (R2) saw
  // a run print "Coverage: complete" after losing every one of a
  // monorepo's 51 SKILL.md files, so the loss has to be visible in
  // the final summary, not only in run.jsonl (#1405).
  //
  // The assembly owns the leg from the runner's repo context to the
  // coverage claim and the loss, so a test runs the real thing
  // (scripts/review-repo-context.test.ts).
  const finalSummaryInput = buildFinalSummaryInput({
    ok: !parseFailed && !runThrew,
    confidence: review?.confidence || null,
    verdict:
      out.state.verdict || (parseFailed || runThrew ? "failed" : "complete"),
    // The local evidence wins over the run's own coverage claim: a
    // gap, a failed expert, an unanchored finding, or a lost repo
    // skill file means the review covered less than "complete",
    // whatever the summary stage reported. The assembly owns that
    // leg, so the runner's repo context reaches the claim too
    // (scripts/review-repo-context.test.ts).
    runCoverage: out.state.coverage,
    openBlocking: out.state.openBlocking,
    findingsKept: findingsPosted.length,
    findingsRejected: rejectedFindings.length,
    inlineCount: recorder.inlines.length,
    failedExperts: expertFailures.length,
    coverageGaps: gaps.length,
    unanchoredFindings: unanchored,
    classifierDegraded: degradedRouting,
    warnings: out.state.warnings,
    durationMs:
      new Date(finishedAt).getTime() - new Date(startedAt).getTime(),
    costUsd: usage.costUsd,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    artifactDir: outDir,
    model: env.OPENROUTER_MODEL || "openrouter/auto",
    repoContext: finalState?.repoContext,
  });
  if (parseFailed || runThrew) {
    // Record the failed row BEFORE exiting. Pre-fix, the exit
    // fired before postRunBookkeeping, so a parse-failed run
    // left only the "started" row in the index (or nothing, for
    // pre-started-row runs). Covers the thrown path too: a run
    // that never produced a final state must land as "failed",
    // never as "completed, 0 experts".
    if (prMetaDirForRun) {
      await appendRunIndex(prMetaDirForRun, {
        reviewId,
        headSha,
        startedAt,
        finishedAt,
        model: env.OPENROUTER_MODEL || "openrouter/auto",
        parseFailed,
        expertsCompleted: expertCounts.expertsCompleted,
        expertsFailed: expertCounts.expertsFailed,
        status: "failed",
      }, out);
    }
    await out.finish(finalSummaryInput, [
      ...(failureReason
        ? [`[review] runner FAILED: ${failureReason}`]
        : []),
      `[review] see ${outDir}/summary.md for the failure reason`,
      `[review] artifact written to ${outDir}`,
    ]);
    // A failed run keeps its workdir: the expert-progress
    // snapshot inside it is the resume evidence for the retry.
    const rerunRequest = queuedRerun();
    if (rerunRequest) {
      return await main(
        rerunOverrides(rerunRequest, {
          model: args.model,
          mode: args.mode,
        }),
      );
    }
    process.exitCode = 1;
    return;
  }
  await postRunBookkeeping({
    succeeded: true,
    runSucceeded: true,
    prMetaDir: prMetaDirForRun ?? null,
    runIndexRow: {
      reviewId,
      headSha,
      startedAt,
      finishedAt,
      model: env.OPENROUTER_MODEL || "openrouter/auto",
      parseFailed: false,
      expertsCompleted: expertCounts.expertsCompleted,
      expertsFailed: expertCounts.expertsFailed,
      status: "completed",
    },
    workdir: args.workdir ? null : workdir,
    repoCachePath: repoCachePath(pr, process.env),
    presenter: out,
  });
  const finalLines = [
    `[review] artifact written to ${outDir}`,
    `[review] summary: 1, inlines: ${recorder.inlines.length}, status PATCHes: ${recorder.calls.updateComment}`,
  ];
  if (recorder.summary) {
    finalLines.push(
      `[review] summary + inlines were recorded to the artifact, NOT posted to GitHub (local-review mode).`,
    );
  }
  finalLines.push(
    `[review] agent fix prompt: ${path.join(outDir, FIX_PROMPT_FILENAME)}`,
    `[review] re-print: boop-local prompt --out '${outDir.replaceAll("'", "'\\''")}'`,
  );
  await out.finish(finalSummaryInput, finalLines);
  const rerunRequest = queuedRerun();
  if (rerunRequest) {
    return await main(
      rerunOverrides(rerunRequest, {
        model: args.model,
        mode: args.mode,
      }),
    );
  }
  } finally {
    await presenter.closeTui();
  }
}

// RunIndexRow lives in src/lib/prior_findings.ts — the single
// owner of the runs.jsonl on-disk contract. The lib's
// readPriorFindingsFromMetaDir parses the same file, so the row
// shape and parser must not be defined twice (2026-09-16 review,
// F3: the PR added `status` and had to know both call sites).
export type { RunIndexRow };

// appendRunIndex appends a row to <prMetaDir>/runs.jsonl. Best
// effort: an index write failure is logged, never fatal — the
// review already completed.
export async function appendRunIndex(
  prMetaDir: string,
  row: RunIndexRow,
  presenter?: LocalReviewPresenter,
): Promise<void> {
  try {
    await fs.mkdir(prMetaDir, { recursive: true });
    await fs.appendFile(
      path.join(prMetaDir, "runs.jsonl"),
      `${JSON.stringify(row)}\n`,
    );
  } catch (err) {
    const message = `runs.jsonl append failed (non-fatal): ${String(err instanceof Error ? err.message : err)}`;
    if (presenter) presenter.warn(message);
    else console.warn(`[review] ${message}`);
  }
}

// readRunIndexRows reads the per-PR run index. Missing or corrupt
// file → [] (best effort — callers degrade to pre-index behavior).
// Line-level parsing is shared with the lib reader
// (parseRunIndexRows), so the two readers cannot drift.
async function readRunIndexRows(
  prMetaDir: string,
): Promise<Array<RunIndexRow>> {
  try {
    const raw = await fs.readFile(path.join(prMetaDir, "runs.jsonl"), "utf8");
    return parseRunIndexRows(String(raw));
  } catch {
    return [];
  }
}

// countExpertsForIndex derives the run-index row's expert
// counters. The pre-fix rows all recorded 0/0 because the row
// builder read `finalState.expertProgressSnapshot` — a field
// that never existed on State (2026-09-16 retro, action item 3).
// Truth source is the dispatch snapshot file (written after each
// expert finished): `completed` includes known-failed names, so
// the failed names are subtracted. Falls back to the runner's
// State when the snapshot is unavailable.
//
// Crash-and-resume wrinkle (2026-09-16 review, O1): the snapshot
// carries the `failed` list forward across attempts and a
// recovered expert (re-run after a failure, or resumed with its
// findings on file) keeps a stale entry there. A name that
// resumed successfully — findings or telemetry attributed to it
// in the snapshot — contributed to this run, so it is neither
// subtracted from `completed` nor counted as failed.
async function countExpertsForIndex(
  snapshotPath: string | null,
  finalState: Awaited<ReturnType<typeof run>> | null,
): Promise<{ expertsCompleted: number; expertsFailed: number }> {
  // BOOP-1671: a narrowed mechanical gate records its suppressed-panel
  // reason as a synthetic failed entry, but the security-capable lenses
  // that ran are completed work, not failures. Exclude that marker from
  // the run index's failed-lens count.
  const fromState = (): { expertsCompleted: number; expertsFailed: number } => {
    const dispatched = finalState?.dispatchedExperts || [];
    const failedNames = new Set(
      realFailedExperts(finalState?.failedExperts)
        .map((f) => f?.name)
        .filter((n): n is string => typeof n === "string" && n.length > 0),
    );
    return {
      expertsCompleted: Math.max(dispatched.length - failedNames.size, 0),
      expertsFailed: failedNames.size,
    };
  };
  if (!snapshotPath) return fromState();
  try {
    const raw = await fs.readFile(snapshotPath, "utf8");
    const parsed = JSON.parse(String(raw)) as {
      completed?: unknown;
      failed?: unknown;
      findingsByExpert?: unknown;
      lensTelemetry?: unknown;
    };
    const completed = Array.isArray(parsed.completed)
      ? parsed.completed.filter((s): s is string => typeof s === "string")
      : [];
    const failed = Array.isArray(parsed.failed)
      ? parsed.failed
      : [];
    const findingsByExpert =
      parsed.findingsByExpert &&
      typeof parsed.findingsByExpert === "object"
        ? (parsed.findingsByExpert as Record<string, unknown>)
        : {};
    const lensTelemetry = Array.isArray(parsed.lensTelemetry)
      ? parsed.lensTelemetry
      : [];
    // A failed entry is stale when a later attempt recovered the
    // expert: the snapshot then carries its findings (per-expert
    // bucket) or its telemetry row. Names without either did not
    // resume successfully — they stay failed.
    const recovered = (name: string): boolean => {
      const bucket = findingsByExpert[name];
      if (Array.isArray(bucket) && bucket.length > 0) return true;
      // A row marked failed records a failed attempt's spend, not a
      // recovery — it must not clear the failure it belongs to.
      return lensTelemetry.some(
        (t) =>
          t &&
          typeof t === "object" &&
          (t as { lens?: unknown }).lens === name &&
          lensContributed(t as { failed?: unknown }),
      );
    };
    const failedNames = new Set(
      failed
        .map((f) =>
          f && typeof f === "object" && typeof (f as { name?: unknown }).name === "string"
            ? ((f as { name: string }).name)
            : "",
        )
        .filter((n) => n.length > 0)
        .filter((n) => !recovered(n)),
    );
    return {
      expertsCompleted: Math.max(completed.length - failedNames.size, 0),
      expertsFailed: failedNames.size,
    };
  } catch {
    return fromState();
  }
}

// postRunBookkeeping runs after a successful review:
//   1. Append the run-index row (BOOP-PR-META).
//   2. Delete the run's workdir (repo worktree, skill mount,
//      key file, snapshot copy) — output/ is the canonical
//      record and it verified complete above. This reclaims the
//      largest disk cost per run (a full checkout). A failed run
//      keeps its workdir (resume evidence).
//   3. Prune the shared repo store's worktree registration so
//      deleted workdirs don't leave dead entries.
async function postRunBookkeeping(opts: {
  succeeded: boolean;
  runSucceeded: boolean;
  prMetaDir: string | null;
  runIndexRow: RunIndexRow;
  workdir: string | null;
  repoCachePath: string | null;
  presenter?: LocalReviewPresenter;
}): Promise<void> {
  if (opts.prMetaDir) {
    await appendRunIndex(opts.prMetaDir, opts.runIndexRow, opts.presenter);
  }
  if (!opts.workdir) return;
  try {
    await fs.rm(opts.workdir, { recursive: true, force: true });
    if (opts.presenter) opts.presenter.info(`workdir cleaned: ${opts.workdir}`);
    else console.log(`[review] workdir cleaned: ${opts.workdir}`);
    if (opts.repoCachePath) {
      await pruneWorktree(opts.repoCachePath);
    }
  } catch (err) {
    const message = `workdir cleanup failed (non-fatal, ${opts.workdir}): ${String(err instanceof Error ? err.message : err)}`;
    if (opts.presenter) opts.presenter.warn(message);
    else console.warn(`[review] ${message}`);
  }
}

// StagedRepo describes the diff range the runner will review.
type StagedRepo = {
  /** The range the runner's selector walks (e.g. "develop...head"). */
  range: string;
  /** How many files the range touches. */
  changedFiles: number;
};

// The depth a staged clone fetches. REVIEW_CLONE_DEPTH is the ONE
// number: the local path resolves the same merge base the pod does,
// and two independently-maintained 200s would diverge silently —
// a depth bumped in src but not here (or the reverse) changes only
// the local ladder's reach. It must be > 1: a depth-1 fetch makes
// the fetched commit a shallow root, and two shallow roots have no
// merge base.
const STAGE_DEPTH = REVIEW_CLONE_DEPTH;

// stageSharedWorktree stages the review's worktree out of the
// shared store.
//
// The head — and the PR's base commit — land in the store BEFORE
// the worktree is added. A store created by an earlier review does
// not hold a head pushed since, and `worktree add --detach` fails
// with "invalid reference" on it: the catch in cloneOrFetch then
// dropped the cache and paid a full per-PR clone for every unseen
// head, which is the exact cost the cache exists to avoid. Fetch
// first, then add. establishDiffBase re-issues these fetches
// afterwards; against a store that already holds the commits they
// are cached no-ops.
//
// Exported for review-ladder.test.ts, which drives the ordering the
// 2026-10-21 incident turned on.
export async function stageSharedWorktree(opts: {
  storePath: string;
  remote: string;
  baseSha: string | undefined;
  headSha: string;
  repoDir: string;
}): Promise<"added" | "reused"> {
  if (opts.baseSha) await fetchSha(opts.storePath, opts.remote, opts.baseSha);
  await fetchSha(opts.storePath, opts.remote, opts.headSha);
  return addWorktree(opts.storePath, opts.headSha, opts.repoDir);
}

// establishDiffBase makes the staged repo's diff range usable and
// proves it.//
// Three things have to be true before the runner can walk the
// PR's diff:
//
//   1. The base's ANCESTRY is in the object store. A SHA-only
//      fetch lands one commit with no history, and a merge base
//      needs the history — so the base REF is fetched by name.
//   2. The head's chain reaches the base. A depth-1 fetch of the
//      head grafts it (the head becomes a shallow root), so the
//      head is fetched with a real depth.
//   3. The base ref resolves to a commit that shares history with
//      the head. The shared store's `refs/heads/<baseRef>`
//      mirrors whatever the remote had when the store was
//      created, and that tip goes stale — on 2026-10-21 the
//      store's `develop` was 6 weeks behind the remote. A stale
//      tip still resolves, but as an ANCESTOR of the PR's base,
//      so the range widens to everything that landed on the base
//      branch in between (10,801 files for a 14-file PR). The
//      base ref is therefore fetched by name — which moves it to
//      the remote's current tip — and, when that still does not
//      reconcile, the PR's base SHA (the commit GitHub reports
//      the PR was opened against) is bound to the ref instead.
//
// Returns the measured range, or null when no usable range could
// be established — the caller must then fail loudly rather than
// start a review against a silently wrong scope.
//
// Exported for review-ladder.test.ts, which drives the ladder
// against a fixture remote: the ordering inside it caused the
// 2026-10-21 incident.
export async function establishDiffBase(opts: {
  cwd: string;
  remote: string;
  baseRef: string;
  baseSha: string | undefined;
  headSha: string;
  /** Fetch into the shared store instead of the per-PR clone. */
  storePath?: string;
  presenter?: LocalReviewPresenter;
}): Promise<RangeMeasurement | null> {
  const { cwd, remote, baseRef, baseSha, headSha, storePath } = opts;
  // The shared store when it backs this review, the clone itself
  // otherwise. Both are plain git dirs, so the same helpers stage
  // both.
  const gitDir = storePath ?? cwd;

  // 1: the base ref by name, which brings the base's ancestry.
  // The fetch is best-effort: a base branch that no longer exists
  // on the remote must not abort the review, because the base
  // SHA below anchors the range just as well.
  let baseRefFetched = true;
  try {
    await fetchRef(gitDir, remote, baseRef);
  } catch (err) {
    baseRefFetched = false;
    const message = `could not fetch the base branch '${baseRef}' (${err instanceof Error ? err.message.split("\n")[0] : err}); falling back to the PR's base commit`;
    if (opts.presenter) opts.presenter.warn(message);
    else console.warn(`[review] ${message}`);
  }

  // 2: the head, with a real depth so its chain reaches the base.
  if (baseSha) {
    await fetchSha(gitDir, remote, baseSha);
  }
  await fetchSha(gitDir, remote, headSha);

  // 3a: the branch tip first. It is the anchor GitHub itself
  // uses (the PR's file list is diff(merge-base(base tip, head),
  // head)), so when it reconciles it is exactly right.
  //
  // A zero changedFiles count is a FAILED measurement, not an
  // empty PR: `merge-base` succeeding while the diff call dies
  // (the 32 MB output cap) leaves mergeBase truthy over a count
  // of zero, and accepting it would log ok and review nothing.
  // readRange's own catch only distinguishes the
  // merge-base-failed case.
  let measured: RangeMeasurement = baseRefFetched
    ? await readRange(execFile, cwd, baseRef, headSha)
    : { mergeBase: "", changedFiles: 0 };
  if (measured.mergeBase && measured.changedFiles > 0) {
    return measured;
  }

  // 3b: the branch tip does not reconcile with the head. Bind the
  // ref to the PR's base SHA — the authoritative anchor — and
  // retry.
  if (baseSha) {
    await bindRef(gitDir, baseRef, baseSha);
    measured = await readRange(execFile, cwd, baseRef, headSha);
    if (measured.mergeBase && measured.changedFiles > 0) {
      return measured;
    }
  }

  // Still nothing. Deepen BOTH sides once. The head-side cause is
  // a long-lived branch that fell far behind its base. The
  // base-side cause is the one that bit: an old PR on an active
  // branch has a fork point deeper than the base's fetch. 250
  // commits land on the base after the fork, the base's depth-200
  // fetch carries only the newest 200, and deepening the HEAD to
  // 1,000 still left `merge-base` unresolved — the fork point
  // lives on the base's side of the graph, so no amount of head
  // history reaches it. Re-fetch the base ref at a greater depth
  // and rebind the PR's base SHA, then measure once more.
  // (Reproduced 2026-10-21: main at 300 commits, feature forked
  // at #50 carrying 250 of its own; only the base-side deepen
  // resolved it.)
  try {
    await deepenSha(gitDir, remote, headSha, STAGE_DEPTH * 5);
  } catch {
    // Deepening failed; the range stays unresolved.
  }
  try {
    await fetchRef(gitDir, remote, baseRef, STAGE_DEPTH * 5);
    if (baseSha) await bindRef(gitDir, baseRef, baseSha);
  } catch (err) {
    const message = `could not deepen the base ref '${baseRef}' (${err instanceof Error ? err.message.split("\n")[0] : err}); the range stays unresolved`;
    if (opts.presenter) opts.presenter.warn(message);
    else console.warn(`[review] ${message}`);
  }
  measured = await readRange(execFile, cwd, baseRef, headSha);
  return measured.mergeBase && measured.changedFiles > 0 ? measured : null;
}

async function cloneOrFetch(
  pr: PRRef,
  headSha: string,
  baseRef: string,
  baseSha: string | undefined,
  repoDir: string,
  presenter: LocalReviewPresenter,
): Promise<StagedRepo> {
  // Use the operator's `gh auth` token for the remote. The
  // runner doesn't need App credentials in local mode (the
  // makeOctokit override returns the fake Octokit directly).
  // Every git call runs with GIT_LFS_SKIP_SMUDGE (repo-cache.ts
  // gitEnvNoLfs) — a global `filter.lfs.required=true` gitconfig
  // otherwise smudges ~10 GB of binaries into each worktree.
  const remote = `https://github.com/${pr.owner}/${pr.repo}.git`;
  const gitEnv = gitEnvNoLfs();
  let exists = false;
  try {
    const { stdout } = await execFile("git", ["rev-parse", "HEAD"], { cwd: repoDir });
    if (stdout.trim()) exists = true;
  } catch (_) {
    exists = false;
  }
  // Set when the shared store backs this review. Undefined means
  // the per-PR clone path owns the repo.
  let storePath: string | undefined;
  // The measured diff range. Established before anything else —
  // the runner's diff range is `<PR_BASE_REF>...<PR_HEAD_SHA>`,
  // and PR_BASE_REF is a NAME, so the base ref has to resolve to a
  // commit that shares history with the head. When it does not,
  // the runner falls back to a two-dot range that compares trees
  // and silently widens the review to the whole divergence
  // between the two tips.
  let measured: RangeMeasurement | null = null;
  if (!exists) {
    presenter.info(`cloning ${pr.owner}/${pr.repo} into ${repoDir}`);

    // Shared-repo cache (repo-cache.ts): the object store lives
    // once per repo at $BOOP_HOME/repos/<org>-<repo> and this
    // review's repo dir becomes a git worktree of it. A batch of
    // reviews of the same repo fetches the head tree once, not
    // once per PR. BOOP_REPO_CACHE=0 (or any cache failure)
    // falls back to the per-PR clone below.
    if (process.env.BOOP_REPO_CACHE !== "0") {
      try {
        storePath = repoCachePath(pr, process.env);
        await ensureSharedRepo(remote, storePath);
        const wt = await stageSharedWorktree({ storePath, remote, baseSha, headSha, repoDir });
        presenter.info(`worktree ${wt} from shared store ${storePath}`);
        measured = await establishDiffBase({
          cwd: repoDir,
          remote,
          baseRef,
          baseSha,
          headSha,
          storePath,
          presenter,
        });
      } catch (err) {
        storePath = undefined;
        measured = null;
        presenter.warn(
          `shared repo cache unavailable (${err instanceof Error ? err.message : err}); falling back to a per-PR clone`,
        );
      }
    }

    if (!storePath) {
      // Use a real depth + --filter=blob:none so a long history
      // doesn't balloon disk while the merge base still resolves.
      await execFile("git", [
        "clone",
        `--depth=${STAGE_DEPTH}`,
        "--filter=blob:none",
        "--no-checkout",
        remote,
        repoDir,
      ], { env: gitEnv });
      measured = await establishDiffBase({
        cwd: repoDir,
        remote,
        baseRef,
        baseSha,
        headSha,
        presenter,
      });
    }
  } else {
    // The workdir already holds a clone (a re-run of the same PR
    // at the same head). Re-establish the diff base against it.
    measured = await establishDiffBase({
      cwd: repoDir,
      remote,
      baseRef,
      baseSha,
      headSha,
      presenter,
    });
  }

  if (!measured) {
    throw new Error(
      `could not establish a merge base between '${baseRef}' and ${headSha.slice(0, 12)}; the diff range would silently widen to the whole divergence between them`,
    );
  }
  presenter.info(
    `diff range ${baseRef}...${headSha.slice(0, 12)} → merge base ${measured.mergeBase.slice(0, 12)}, ${measured.changedFiles} files`,
  );

  // Hard-checkout the head SHA so the runner sees the post-diff
  // tree at the right commit.
  await execFile("git", ["checkout", "-f", headSha], { cwd: repoDir, env: gitEnv });
  // Make sure the working tree sees the head contents (filter=blob:none
  // partial clones don't always materialize on `git checkout`).
  // Force a sparse-checkout off, then checkout-index. This is
  // a no-op on full clones and a no-op on git ≥2.36 where
  // --filter=blob:none auto-materializes.
  try {
    await execFile("git", ["checkout-index", "-a", "-f"], { cwd: repoDir, env: gitEnv });
  } catch (_err) {
    // Older git; ignore — the runner's `git show HEAD:path`
    // path doesn't need a working tree.
  }
  return {
    range: `${baseRef}...${headSha}`,
    changedFiles: measured.changedFiles,
  };
}

// The guard is what lets review-ladder.test.ts import this module:
// without it, importing the ladder functions runs the whole local
// review.
if (import.meta.main) {
  main().catch((err) => {
    console.error("[review] fatal:", err);
    process.exit(1);
  });
}