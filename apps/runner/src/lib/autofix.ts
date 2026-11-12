// The fixer agent loop (BOOP-160).
//
// The fix stage's engine: select findings → prep caches → one
// tool-using agent edits the tree and runs the repo's test suite →
// failures fed back → iterate inside the budget slice → hand a
// bounded working tree to BOOP-161. Every stop path returns the best
// effort; the review already posted and must never pay for the
// fixer's failure.
//
// The closest precedent is the STE polisher (agents/ste-polisher.md +
// the adaptive loop in lib/ste-lint-runner.ts): a dedicated agent
// file, a bounded loop, every exit returns the best state seen. The
// fixer adds the edge the polisher lacks — command output from the
// repo itself as feedback — and the risk the polisher lacks: its
// edits become a commit. That is why 385 (caches), 387
// (selection/bounds) and 388 (read-only git) land first: the loop is
// only as safe as its inputs.
//
// One agent call per iteration, sequential — no fan-out; the budget
// slice is small and the failure mode of parallel edits to one tree
// is merge noise. The runner, not the agent, performs the
// authoritative suite re-run between iterations (through the same
// guarded shell the run_command tool uses), because the agent has
// every incentive to report its own run green.

import { prepareToolchainCaches, type CacheFs } from "./cache-prep.ts";
import {
  enforceDiffBounds,
  selectFixableFindings,
  type FixTask,
  type Numstat,
} from "./autofix_select.ts";
import { runGuardedShellCommand, buildAgentTools } from "./tools.ts";
import { stripLeadingChars, stripTrailingChars } from "./strings.ts";
import { shipAutoFix } from "./autofix_ship.ts";
import { availableTestsMessage } from "./setup.ts";
import { AUTO_FIXER_FILE } from "./config.ts";
import { stripOpenRouterPrefix } from "./openrouter/telemetry.ts";
import { callModel as defaultCallModel } from "./llm/call.ts";
import type { CallResult } from "../types.ts";
import type { Ctx, Deps, FixInstruction, State } from "../types.ts";

/** The commit trailer that marks a commit as Boop's own auto-fix. */
export const AUTOFIX_TRAILER = "Auto-fix: boop";

/** The lens name the fixer's telemetry rides (BOOP-160). */
export const AUTOFIX_LENS = "autofix";

/** The fence tag the fixer's final reply must carry. */
const FIX_REPORT_FENCE = "boop-fix-report";

/** Cap on the test-output text fed back into the agent's context. */
export const AUTOFIX_FAILURE_CAP_CHARS = 8_000;

export type AutofixFixedEntry = {
  id: string;
  path: string;
  line: number;
  note: string;
};

export type AutofixSkippedEntry = {
  id: string;
  reason: string;
};

export type AutofixReport = {
  /** False when the pass skipped before the agent ever ran. */
  ran: boolean;
  skipReason?: string;
  fixed: AutofixFixedEntry[];
  skipped: AutofixSkippedEntry[];
  iterations: number;
  /** The last authoritative suite run failed. */
  testFailed: boolean;
  /** The suite was green on the final tree — the gate for shipping. */
  verified: boolean;
  testCommand: string | null;
  bounds: ReturnType<typeof enforceDiffBounds> | null;
  // BOOP-161: what the ship step did with the bounded tree. Absent
  // when the pass never ran; `skip` carries the reason on every
  // non-shipping exit (race / bounds / permission / unverified).
  commitSha?: string;
  pushed?: boolean;
  headRef?: string;
  skip?: { kind: "race" | "bounds" | "permission" | "unverified" | "local"; reason: string };
};

/**
 * True when a commit message marks the commit as a Boop auto-fix.
 * The trailer is the depth-of-one bound: before the fix pass the
 * runner reads the head commit's message and skips when the head is
 * already a fix commit, so review → fix → re-review cannot spin —
 * a re-review can post findings but never commit again, and any
 * human push resets the chain because the head is no longer a fix
 * commit.
 *
 * The accept/reject vocabulary is EXACTLY the receiver gate's
 * (autoFixTrailerRe, apps/receiver/internal/webhook/handler.go):
 * canonical `Auto-fix: boop`, case-insensitive, outer space/tab
 * tolerant, inner whitespace significant. The variant lists in the
 * two tests are a mirrored fixture (review F1 on the wave PR) —
 * keep them identical, or a tolerated variant re-reviews without
 * this skip and burns a fix pass.
 */
export function hasAutoFixTrailer(commitMessage: string): boolean {
  return commitMessage
    .split("\n")
    .some(
      (line) =>
        stripTrailingChars(stripLeadingChars(line, " \t"), " \t").toLowerCase() ===
        AUTOFIX_TRAILER.toLowerCase(),
    );
}

// parseFixerReply: extract the ```boop-fix-report fenced JSON block
// from the agent's final text and validate its shape defensively.
// Missing/extra fields degrade — a malformed report costs the
// iteration, never the run.
export type FixerReply = {
  fixed: AutofixFixedEntry[];
  skipped: AutofixSkippedEntry[];
  testCommand: string | null;
  testPassed: boolean | null;
};

export function parseFixerReply(text: string | undefined | null): FixerReply | null {
  if (!text) return null;
  const marker = "```" + FIX_REPORT_FENCE;
  const start = text.indexOf(marker);
  if (start < 0) return null;
  const openEnd = start + marker.length;
  const close = text.indexOf("```", openEnd);
  if (close < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(openEnd, close).trim());
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const fixed: AutofixFixedEntry[] = [];
  if (Array.isArray(obj.fixed)) {
    for (const e of obj.fixed) {
      if (!e || typeof e !== "object") continue;
      const o = e as Record<string, unknown>;
      if (typeof o.id !== "string") continue;
      fixed.push({
        id: o.id,
        path: typeof o.path === "string" ? o.path : "",
        line: typeof o.line === "number" ? o.line : 0,
        note: typeof o.note === "string" ? o.note : "",
      });
    }
  }
  const skipped: AutofixSkippedEntry[] = [];
  if (Array.isArray(obj.skipped)) {
    for (const e of obj.skipped) {
      if (!e || typeof e !== "object") continue;
      const o = e as Record<string, unknown>;
      if (typeof o.id !== "string") continue;
      skipped.push({
        id: o.id,
        reason: typeof o.reason === "string" ? o.reason : "",
      });
    }
  }
  const testCommand =
    typeof obj.test_command === "string" && obj.test_command.trim() !== ""
      ? obj.test_command.trim()
      : null;
  const testPassed = typeof obj.test_passed === "boolean" ? obj.test_passed : null;
  return { fixed, skipped, testCommand, testPassed };
}

/**
 * renderFixInstruction renders the structured remediation block the
 * auto-fixer acts on.
 *
 * The format is stable: the fixer reads a summary, a class, the steps
 * and the hints, and does not re-derive the fix from the finding's
 * prose. Exported so the format is pinned by a test.
 */
export function renderFixInstruction(instruction: FixInstruction): string {
  const lines: string[] = [`  fix (${instruction.kind}): ${instruction.summary}`];
  for (const step of instruction.steps) {
    lines.push(`    - ${step}`);
  }
  if (instruction.hints.length > 0) {
    lines.push(`    hints: ${instruction.hints.join(", ")}`);
  }
  return lines.join("\n");
}

// buildFixerPrompt is deterministic: same inputs produce the same
// prompt. The agent file (skills/boop/agents/auto-fixer.md) carries
// the rules; this carries the data.
export function buildFixerPrompt(opts: {
  tasks: readonly FixTask[];
  maxFiles: number;
  maxLines: number;
  availableTests: string;
  failureFeedback: string;
  iteration: number;
}): string {
  const parts: string[] = [];
  parts.push(
    `Fix pass, iteration ${opts.iteration}. Apply the mechanical findings below to the working tree, then verify with the repo's test suite.`,
  );
  parts.push("\n## Fix tasks\n");
  for (const t of opts.tasks) {
    parts.push(`- ${t.id} — ${t.path}:${t.line} (${t.severity}) — ${t.title}`);
    const body = t.body.length > 600 ? `${t.body.slice(0, 600)}…` : t.body;
    if (t.fixInstruction) {
      // The instruction is the task. The finding's prose is the
      // evidence behind it, and it carries what the structured block
      // does not: the concrete snippet and the observed failure.
      // Dropping it would leave the fixer to re-derive the edit on a
      // branch the runner commits. The instruction leads, so the
      // evidence reads as supporting detail.
      parts.push(renderFixInstruction(t.fixInstruction));
      parts.push(`  finding: ${body.replaceAll("\n", "\n  ")}`);
      continue;
    }
    parts.push(`  ${body.replaceAll("\n", "\n  ")}`);
  }
  parts.push(
    `\n## Bounds\nThe runner will commit at most ${opts.maxFiles} files / ${opts.maxLines} changed lines. If the fixes will not fit, fix the most valuable subset and report the rest skipped.`,
  );
  if (opts.availableTests.trim() !== "") {
    parts.push(`\n## Available tests\n${opts.availableTests}`);
  } else {
    parts.push(
      "\n## Available tests\nThe repo declares no test commands; discover one from the repo's own scripts (package.json, Makefile, go.mod) before running it.",
    );
  }
  if (opts.failureFeedback !== "") {
    parts.push(
      "\n## Last suite output (capped)\n```" + "\n" +
        opts.failureFeedback +
        "\n```\nRead the failures. Fix your code — never weaken or delete a test to make it pass. If a failure shows the fix was wrong and you cannot repair it, revert that edit and report the finding skipped.",
    );
  }
  parts.push(
    `\nEnd your reply with the \`${FIX_REPORT_FENCE}\` JSON block the agent file specifies (fixed / skipped / test_command / test_passed).`,
  );
  return parts.join("\n");
}

// loadFixerSystem reads the agent file the same way the STE polisher
// loads agents/ste-polisher.md: from the runner-config ConfigMap
// mount, with fs.readFile (lib/ste-lint-runner.ts is the precedent;
// the shapes mirror deliberately).
async function loadFixerSystem(ctx: Ctx, deps: Deps): Promise<string | null> {
  const cfgSrc = deps.paths?.configSrc || ctx.configSrc || "/home/runner/.config/runner";
  const path = `${cfgSrc}/skills/boop/${AUTO_FIXER_FILE}`;
  try {
    const data = await deps.fs.readFile(path, "utf8");
    return typeof data === "string" ? data : data.toString("utf8");
  } catch (err) {
    deps.errlog?.("autofix", "auto-fixer agent file unreadable; using the built-in fallback prompt", {
      path,
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}

// The built-in fallback prompt, used only when the ConfigMap mount
// is missing (a misconfigured deployment). It restates the
// mechanical gate so a degraded deployment degrades to
// conservative-and-working, not to unbounded.
const FALLBACK_SYSTEM = [
  "You are the BoopPr auto-fixer. Fix the selected mechanical findings in the working tree and prove each fix with the repo's own test suite.",
  "Optional findings: fix. Blocking findings: fix only when mechanical and provable by the suite. Anything needing product judgment: skip with a one-line reason.",
  "Never edit or delete a test to make it pass. Git is read-only for you; the runner commits and pushes.",
  "End your reply with a ```" + FIX_REPORT_FENCE + "``` block: {fixed:[{id,path,line,note}], skipped:[{id,reason}], test_command, test_passed}.",
].join("\n");

// gitStdout runs one read-only git command and returns stdout, or
// null on any failure (the caller decides what null means — both
// call sites treat it as skip/fail-safe).
async function gitStdout(
  deps: Deps,
  repoDir: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<string | null> {
  try {
    const out = await deps.execFile("git", args, {
      cwd: repoDir,
      timeout: timeoutMs,
      maxBuffer: 1_000_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME } as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (typeof out?.exitCode === "number" && out.exitCode !== 0) return null;
    return String(out?.stdout ?? "");
  } catch {
    return null;
  }
}

function parseNumstat(stdout: string): Numstat[] {
  const rows: Numstat[] = [];
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const [a, d, ...rest] = line.split("\t");
    const p = rest.join("\t");
    if (!p) continue;
    rows.push({
      path: p,
      // A binary file renders as "-"; count it as a touched file with
      // zero counted lines — conservative on the file cap, honest
      // about the line cap.
      added: a === "-" || a === undefined ? 0 : Number(a) || 0,
      deleted: d === "-" || d === undefined ? 0 : Number(d) || 0,
    });
  }
  return rows;
}

function capText(s: string, cap: number): string {
  if (s.length <= cap) return s;
  return `${s.slice(0, cap)}\n… (output truncated at ${cap} chars)`;
}

/**
 * The fix stage's engine (BOOP-160). Fail-forward by contract: any
 * throw becomes an errlog + the best report so far, and the run's
 * exit state is untouched — `postDashboardStatus` stays `done`.
 * The report lands on `state.autofixReport` for BOOP-161 (commit +
 * push + fix summary) to consume.
 */
export async function runAutoFixStage(ctx: Ctx, deps: Deps, state: State): Promise<void> {
  const repoDir = deps.paths.repoDir;
  const report: AutofixReport = {
    ran: false,
    fixed: [],
    skipped: [],
    iterations: 0,
    testFailed: false,
    verified: false,
    testCommand: null,
    bounds: null,
  };
  const seenFixed = new Set<string>();
  const seenSkipped = new Set<string>();
  const mergeReply = (reply: FixerReply) => {
    for (const f of reply.fixed) {
      if (seenFixed.has(f.id)) continue;
      seenFixed.add(f.id);
      report.fixed.push(f);
    }
    for (const s of reply.skipped) {
      if (seenSkipped.has(s.id)) continue;
      seenSkipped.add(s.id);
      report.skipped.push(s);
    }
  };

  // Telemetry rides the existing lens POST as lens "autofix" so the
  // dogfood can price the feature per PR. Accumulated across
  // iterations; flushed by the workflow's lens-row path.
  const tel = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0,
    steps: 0,
  };

  try {
    // Depth-of-one: a fix commit's head must not fix again. A
    // failed probe also skips — an unreadable message is a spin
    // risk, and skipping costs one pass, never a review.
    const headMessage = await gitStdout(deps, repoDir, ["log", "-1", "--format=%B"]);
    if (headMessage === null) {
      report.skipReason = "could not read the head commit message; skipping the fix pass";
      deps.log("autofix", report.skipReason);
      return;
    }
    if (hasAutoFixTrailer(headMessage)) {
      report.skipReason = "head commit is a Boop auto-fix; depth of one";
      deps.log("autofix", report.skipReason);
      return;
    }

    // Selection (BOOP-158). Empty selection is a correct silence:
    // the review already spoke.
    const selection = selectFixableFindings(state.findings ?? []);
    for (const s of selection.skipped) {
      report.skipped.push({ id: s.finding.id, reason: s.reason });
      seenSkipped.add(s.finding.id);
    }
    if (selection.fixable.length === 0) {
      report.skipReason = "no mechanically fixable findings";
      deps.log("autofix", report.skipReason);
      return;
    }

    // Writable toolchain caches (BOOP-156) — the suite run is the
    // first heavy consumer; a cold cache here is a slow review.
    await prepareToolchainCaches({
      fs: deps.fs as unknown as CacheFs,
      env: deps.env,
      log: deps.log,
      errlog: deps.errlog,
    });

    const system = (await loadFixerSystem(ctx, deps)) ?? FALLBACK_SYSTEM;
    const availableTests =
      ctx.availableTests || (state.setupManifest ? availableTestsMessage(state.setupManifest) : "");
    const maxIterations = ctx.autofixMaxIterations;
    const deadlineMs = ctx.autofixDeadlineMs;
    const start = Date.now();
    let failureFeedback = "";
    const callModelFn = deps.callOpenRouter || defaultCallModel;
    const fixerTools = buildAgentTools(ctx, deps, { surface: "fixer" });

    for (let iteration = 1; iteration <= maxIterations; iteration++) {
      const elapsed = Date.now() - start;
      if (elapsed >= deadlineMs) {
        deps.log("autofix", "deadline reached; stopping the loop", {
          iteration,
          elapsedMs: elapsed,
          deadlineMs,
        });
        break;
      }
      const call: CallResult = await callModelFn(
        buildFixerPrompt({
          tasks: selection.fixable,
          maxFiles: ctx.autofixMaxFiles,
          maxLines: ctx.autofixMaxLines,
          availableTests,
          failureFeedback,
          iteration,
        }),
        {
          ...deps,
          model: stripOpenRouterPrefix(ctx.openrouterModel || ""),
          stage: AUTOFIX_LENS,
          system,
          tools: fixerTools,
          // The call must never outlive the slice: the remaining
          // wall clock is the ceiling, floored at 1s so a degenerate
          // config still gets one attempt.
          timeoutMs: Math.max(1_000, Math.min(deadlineMs - elapsed, ctx.runnerCallTimeoutMs)),
          stepCap: ctx.stepCap,
        },
      );
      report.iterations = iteration;
      const u = call?.usage || {};
      tel.inputTokens += (u["prompt_tokens"] as number) ?? 0;
      tel.outputTokens += (u["completion_tokens"] as number) ?? 0;
      tel.reasoningTokens += (u["reasoning_tokens"] as number) ?? 0;
      tel.cacheReadTokens += (u["cached_tokens"] as number) ?? 0;
      tel.costUsd += (u["cost"] as number) ?? 0;
      tel.steps += typeof call?.stepCount === "number" && call.stepCount > 0 ? call.stepCount : 1;

      const reply = parseFixerReply(call?.text);
      if (!reply) {
        deps.errlog("autofix", "fixer reply carried no parsable report; stopping the loop", {
          iteration,
          replyBytes: (call?.text || "").length,
        });
        break;
      }
      mergeReply(reply);
      if (reply.testCommand) report.testCommand = reply.testCommand;
      if (!reply.testCommand) {
        // Nothing to verify — either the agent changed nothing or it
        // declined to name a verification command. Both leave the
        // tree unverified, which is the not-shipping state.
        deps.log("autofix", "fixer named no test command; the tree stays unverified", {
          iteration,
          fixed: reply.fixed.length,
        });
        break;
      }
      // The runner's authoritative re-run — through the same guarded
      // shell run_command uses, so the suite command passes the same
      // denylist + fixer git rules the agent's own runs passed.
      const res = await runGuardedShellCommand(
        deps.execFile,
        repoDir,
        reply.testCommand,
        { timeoutMs: 10 * 60_000, outputCapBytes: 20_000 },
        "fixer",
      );
      report.testFailed = res.exitCode !== 0;
      if (res.exitCode === 0) {
        report.verified = true;
        deps.log("autofix", "suite green; the loop converges", {
          iteration,
          testCommand: reply.testCommand,
        });
        break;
      }
      failureFeedback = capText(
        `${res.stdout}\n${res.stderr}`.trim() || `(suite exited ${res.exitCode} with no output)`,
        AUTOFIX_FAILURE_CAP_CHARS,
      );
      deps.log("autofix", "suite failed; feeding failures back", {
        iteration,
        exitCode: res.exitCode,
        testCommand: reply.testCommand,
        feedbackBytes: failureFeedback.length,
      });
    }
    report.ran = true;

    // Bounds (BOOP-158) over the resulting diff. The numstat is the
    // working tree vs HEAD — unstaged by construction, because the
    // agent cannot stage (BOOP-159).
    const numstatOut = await gitStdout(deps, repoDir, ["diff", "--numstat"], 60_000);
    report.bounds = enforceDiffBounds(
      numstatOut === null ? [] : parseNumstat(numstatOut),
      { maxFiles: ctx.autofixMaxFiles, maxLines: ctx.autofixMaxLines },
    );
    deps.log("autofix", "fix pass finished", {
      iterations: report.iterations,
      fixed: report.fixed.length,
      skipped: report.skipped.length,
      verified: report.verified,
      testFailed: report.testFailed,
      boundsOk: report.bounds.ok,
      files: report.bounds.files,
      changedLines: report.bounds.changedLines,
    });

    // Ship the bounded tree (BOOP-161): commit + push + fix summary
    // when verified and in bounds; skip comments (or silence) and a
    // clean tree on every other exit. Never throws — the ship is
    // fail-soft internally.
    if (report.ran) {
      await shipAutoFix(ctx, deps, state, report);
    }
  } catch (err) {
    // Fail-forward: the review already posted. A throw here costs
    // the fix pass its report, never the run its status.
    deps.errlog("autofix", "fix pass failed; failing forward", {
      err: String(err instanceof Error ? err.message : err),
    });
    if (!report.skipReason) {
      report.skipReason = "fix pass threw; best effort kept";
    }
  } finally {
    state.autofixReport = report;
    if (tel.inputTokens > 0 || tel.outputTokens > 0) {
      state.lensTelemetry = state.lensTelemetry || [];
      state.lensTelemetry.push({
        lens: AUTOFIX_LENS,
        model: stripOpenRouterPrefix(ctx.openrouterModel || ""),
        provider: "openrouter",
        inputTokens: tel.inputTokens,
        outputTokens: tel.outputTokens,
        reasoningTokens: tel.reasoningTokens,
        cacheReadTokens: tel.cacheReadTokens,
        cacheWriteTokens: 0,
        costUsd: tel.costUsd,
        stepCount: tel.steps,
        // BOOP-372: the fixer's spend belongs to the fix stage.
        stage: "fix",
      });
    }
  }
}
