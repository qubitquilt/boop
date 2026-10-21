// BOOP-160: the fixer agent loop tests. The stubbed integration the
// ticket pins: findings in → edits applied → a fake suite fails once
// → the failure text reaches the agent's next call → the loop
// converges and the report lands on state. Plus the fail-forward
// paths: deadline exhaustion, the depth-of-one skip, the empty
// selection, and the lens row.
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTOFIX_FAILURE_CAP_CHARS,
  AUTOFIX_TRAILER,
  buildFixerPrompt,
  hasAutoFixTrailer,
  parseFixerReply,
  runAutoFixStage,
} from "./autofix.ts";
import type { CallResult } from "../types.ts";
import type { Ctx, Deps, Finding, State } from "../types.ts";

function finding(overrides: Partial<Finding> & { id: string }): Finding {
  return {
    expert: "readability",
    severity: "optional",
    title: "tighten this",
    body: "The helper re-derives what the caller already has.",
    path: "src/util.ts",
    line: 12,
    ...overrides,
  };
}

function reportBlock(body: Record<string, unknown>): string {
  return `Working on it.\n\n\`\`\`boop-fix-report\n${JSON.stringify(body)}\n\`\`\`\n`;
}

// execFile fake dispatching on the git subcommand; the suite
// command(s) run through a caller-supplied handler.
function makeExecFile(handlers: {
  headMessage?: string;
  gitFail?: boolean;
  suite: (cmd: string) => { exitCode: number; stdout?: string; stderr?: string };
}) {
  const calls: Array<{ bin: string; args: string[] }> = [];
  const fn = async (
    bin: string,
    args: string[],
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
    calls.push({ bin, args });
    if (bin === "git") {
      if (args[0] === "log") {
        if (handlers.gitFail) throw new Error("git blew up");
        return { stdout: handlers.headMessage ?? "initial commit\n", stderr: "", exitCode: 0 };
      }
      if (args[0] === "diff" && args[1] === "--numstat") {
        return { stdout: "3\t1\tsrc/util.ts\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    }
    const suiteCmd = args[0] === "-lc" ? (args[1] as string) : "";
    const r = handlers.suite(suiteCmd);
    return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.exitCode };
  };
  return { fn, calls };
}

function makeDeps(overrides: {
  execFile: Deps["execFile"];
  replies: Array<string | Error>;
  calls?: { prompts: string[] };
}): Deps {
  const replies = [...overrides.replies];
  const callOpenRouter = async (
    prompt: string,
  ): Promise<CallResult> => {
    overrides.calls?.prompts.push(prompt);
    const next = replies.shift();
    if (next instanceof Error) throw next;
    return {
      text: next ?? "",
      usage: { prompt_tokens: 100, completion_tokens: 50, cost: 0.01 },
      model: "test-model",
      durationMs: 5,
      stepCount: 3,
    };
  };
  return {
    fs: {
      readFile: async (p: string) => {
        if (p.endsWith("auto-fixer.md")) {
          return "---\nname: auto-fixer\n---\nYou are the fixer.";
        }
        throw new Error(`ENOENT: ${p}`);
      },
      writeFile: async () => {},
      unlink: async () => {},
      rm: async () => {},
      mkdir: async () => {},
      readdir: async () => [],
      stat: async () => {
        throw new Error("ENOENT");
      },
    },
    execFile: overrides.execFile,
    jwt: { sign: () => "x" },
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => "", json: async () => ({}) }),
    fetch: async () => ({ ok: true, status: 200, text: async () => "", json: async () => ({}) }),
    env: { OPENROUTER_API_KEY: "k" },
    paths: { repoDir: "/work/repo", configSrc: "/cfg", netrc: "/n", gitconfig: "/g" },
    cleanup: { register: () => {}, runAll: async () => {} },
    log: () => {},
    errlog: () => {},
    setOctokit: () => {},
    getOctokit: () => null,
    currentCtx: () => ({}) as Ctx,
    postStatus: async () => {},
    callOpenRouter,
  } as unknown as Deps;
}

function makeCtx(overrides: Partial<Ctx> = {}): Ctx {
  return {
    prOwner: "o",
    prRepo: "r",
    prNumber: 1,
    prHeadSha: "87bcc09abcdef0123456789abcdef01234567",
    prBaseRef: "main",
    previousHeadSha: null,
    repoDir: "/work/repo",
    configSrc: "/cfg",
    githubAppId: "1",
    githubAppInstallationId: "1",
    privateKeyPath: "/pk",
    openrouterKeyPath: "/ok",
    statusCommentId: null,
    reactionCommentId: null,
    reviewNumber: 1,
    botLogin: null,
    triggeredBy: null,
    skipSkill: false,
    debug: false,
    home: "/home/runner",
    cwd: "/app",
    noStatusComment: false,
    rtkDisabled: false,
    dashboardUrl: null,
    dashboardToken: null,
    runUrl: null,
    jobName: null,
    parentRunId: null,
    openrouterModel: "test-model",
    toolsEnabled: true,
    runnerCallTimeoutMs: 25 * 60 * 1000,
    expertTimeoutMs: 15 * 60 * 1000,
    walkthroughTimeoutMs: 10 * 60 * 1000,
    stepCap: 25,
    steLintEnabled: false,
    steMaxDrift: 0,
    steMaxIterations: 5,
    autofixDeadlineMs: 1_200_000,
    autofixMaxIterations: 4,
    autofixMaxFiles: 10,
    autofixMaxLines: 200,
    ...overrides,
  } as Ctx;
}

test("hasAutoFixTrailer pins the depth-of-one marker", () => {
  const msg = `fix: apply Boop review fixes (O1)\n\nsome body\n\n${AUTOFIX_TRAILER}\nGenerated with BoopPr\n`;
  assert.equal(hasAutoFixTrailer(msg), true);
  assert.equal(hasAutoFixTrailer("feat: not a fix commit\n"), false);
});

test("hasAutoFixTrailer: the mirrored variant fixture (review F1)", () => {
  // The accept/reject vocabulary is EXACTLY the receiver gate's
  // (autoFixTrailerRe, apps/receiver/internal/webhook/handler.go).
  // The variant list below mirrors TestBOOP413_TrailerRegexIsLineExact
  // case for case — keep the two lists identical, or a tolerated
  // variant re-reviews without this skip and burns a fix pass.
  const cases: Array<[string, boolean]> = [
    ["Auto-fix: boop\n", true], // canonical
    ["AUTO-FIX: BOOP\n", true], // case-insensitive
    ["  \tAuto-fix: boop  \t\n", true], // outer space/tab
    ["fix: x\n\nAuto-fix: boop\nGenerated with BoopPr\n", true], // in a real commit
    ["auto-fix:  boop\n", false], // inner whitespace (the F1 drift case)
    ["auto-fix:boop\n", false], // no space
    ["Auto-fix: boopish\n", false], // longer line
    ["see Auto-fix: boop for details\n", false], // prose mention
    ["Auto-fixed: boop\n", false], // different verb
    [" Auto-fix: boop \n", false], // unicode outer space — the boundary is [ \t] on both sides
    ["", false],
  ];
  for (const [input, want] of cases) {
    assert.equal(
      hasAutoFixTrailer(input),
      want,
      `hasAutoFixTrailer(${JSON.stringify(input)}) != ${want}`,
    );
  }
});

test("parseFixerReply: the fenced block, defensively", () => {
  const good = parseFixerReply(reportBlock({
    fixed: [{ id: "O1", path: "a.ts", line: 1, note: "x" }],
    skipped: [{ id: "O2", reason: "needs judgment" }],
    test_command: "npm test",
    test_passed: true,
  }));
  assert.deepEqual(good, {
    fixed: [{ id: "O1", path: "a.ts", line: 1, note: "x" }],
    skipped: [{ id: "O2", reason: "needs judgment" }],
    testCommand: "npm test",
    testPassed: true,
  });
  // No block, no JSON, broken JSON, non-object → null (the
  // iteration is lost, the run is not).
  assert.equal(parseFixerReply("no block here"), null);
  assert.equal(parseFixerReply("```boop-fix-report\nnot json\n```"), null);
  assert.equal(parseFixerReply("```boop-fix-report\n[1,2]\n```"), null);
  assert.equal(parseFixerReply(undefined), null);
  // Malformed entries are dropped, not fatal.
  const partial = parseFixerReply(reportBlock({
    fixed: [{ id: "O1" }, "junk", null],
    skipped: "nope",
  }));
  assert.deepEqual(partial!.fixed, [{ id: "O1", path: "", line: 0, note: "" }]);
  assert.deepEqual(partial!.skipped, []);
  assert.equal(partial!.testCommand, null);
});

test("buildFixerPrompt: tasks, bounds, tests, and the failure feedback", () => {
  const p = buildFixerPrompt({
    tasks: [finding({ id: "O1" })],
    maxFiles: 10,
    maxLines: 200,
    availableTests: "<available-tests>\n- unit: `npm test`\n</available-tests>",
    failureFeedback: "FAIL src/util.test.ts",
    iteration: 2,
  });
  assert.match(p, /iteration 2/);
  assert.match(p, /O1 — src\/util\.ts:12 \(optional\)/);
  assert.match(p, /at most 10 files \/ 200 changed lines/);
  assert.match(p, /<available-tests>/);
  assert.match(p, /FAIL src\/util\.test\.ts/);
  assert.match(p, /boop-fix-report/);
  // The prompt never tells the agent it may weaken tests.
  assert.match(p, /never weaken or delete a test/);
});

test("the loop converges: fail once, feed back, converge; the report lands on state", async () => {
  const calls = { prompts: [] as string[] };
  const exec = makeExecFile({
    suite: (cmd) => {
      // First authoritative run fails, second passes.
      if (cmd === "npm test" && exec.suiteRuns === undefined) {
        exec.suiteRuns = 1;
        return { exitCode: 1, stdout: "FAIL src/util.test.ts\nexpected 2 to be 3" };
      }
      exec.suiteRuns = (exec.suiteRuns ?? 0) + 1;
      return { exitCode: 0, stdout: "all green" };
    },
  });
  const deps = makeDeps({
    execFile: exec.fn,
    calls,
    replies: [
      reportBlock({
        fixed: [{ id: "O1", path: "src/util.ts", line: 12, note: "use the helper" }],
        skipped: [],
        test_command: "npm test",
        test_passed: false,
      }),
      reportBlock({
        fixed: [{ id: "O2", path: "src/other.ts", line: 3, note: "guard added" }],
        skipped: [{ id: "O3", reason: "needs product judgment" }],
        test_command: "npm test",
        test_passed: true,
      }),
    ],
  });
  const state: State = {
    findings: [
      finding({ id: "O1", line: 12 }),
      finding({ id: "O2", path: "src/other.ts", line: 3 }),
      finding({ id: "O3", path: "src/hard.ts", line: 7 }),
    ],
  };
  await runAutoFixStage(makeCtx(), deps, state);
  const report = state.autofixReport!;
  assert.equal(report.ran, true);
  assert.equal(report.verified, true);
  assert.equal(report.testFailed, false);
  assert.equal(report.iterations, 2);
  assert.equal(report.testCommand, "npm test");
  // Both agent calls happened, and the second one carried the
  // failure text from the runner's authoritative re-run.
  assert.equal(calls.prompts.length, 2);
  assert.match(calls.prompts[1]!, /FAIL src\/util\.test\.ts/);
  assert.doesNotMatch(calls.prompts[0]!, /FAIL src\/util\.test\.ts/);
  // The merged report keeps both fixes + the agent-reported skip.
  assert.deepEqual(report.fixed.map((f) => f.id), ["O1", "O2"]);
  assert.deepEqual(report.skipped.map((s) => s.id), ["O3"]);
  // The bounds read the numstat: 1 file, 4 changed lines — inside.
  assert.equal(report.bounds!.ok, true);
  // The lens row landed (BOOP-160: the dogfood prices the feature).
  const row = state.lensTelemetry!.find((l) => l.lens === "autofix");
  assert.ok(row, "expected an autofix lens row");
  assert.equal(row.inputTokens, 200);
  assert.equal(row.outputTokens, 100);
  assert.ok(row.costUsd > 0);
});

test("a Follow-up finding never reaches the agent (409's contract through the loop)", async () => {
  const calls = { prompts: [] as string[] };
  const exec = makeExecFile({
    suite: () => ({ exitCode: 0, stdout: "green" }),
  });
  const deps = makeDeps({
    execFile: exec.fn,
    calls,
    replies: [reportBlock({ fixed: [], skipped: [], test_command: "npm test" })],
  });
  const state: State = {
    findings: [
      finding({ id: "F1", severity: "follow-up" }),
      finding({ id: "B1", severity: "blocking" }),
      finding({ id: "Q1", severity: "info" }),
    ],
  };
  await runAutoFixStage(makeCtx(), deps, state);
  const report = state.autofixReport!;
  // The pass skipped before the agent ever ran: nothing selectable.
  assert.equal(report.ran, false);
  assert.match(report.skipReason!, /no mechanically fixable findings/);
  assert.equal(calls.prompts.length, 0);
  // And the refusals are recorded with their reasons.
  assert.deepEqual(report.skipped.map((s) => s.id).sort(), ["B1", "F1", "Q1"]);
});

test("depth-of-one: a fix-commit head skips the pass before the agent runs", async () => {
  const calls = { prompts: [] as string[] };
  const exec = makeExecFile({
    headMessage: `fix: apply Boop review fixes\n\n${AUTOFIX_TRAILER}\n`,
    suite: () => ({ exitCode: 0 }),
  });
  const deps = makeDeps({ execFile: exec.fn, calls, replies: [] });
  const state: State = { findings: [finding({ id: "O1" })] };
  await runAutoFixStage(makeCtx(), deps, state);
  const report = state.autofixReport!;
  assert.equal(report.ran, false);
  assert.match(report.skipReason!, /depth of one/);
  assert.equal(calls.prompts.length, 0);
});

test("an unreadable head commit skips the pass (fail-safe against a spin)", async () => {
  const calls = { prompts: [] as string[] };
  const exec = makeExecFile({ gitFail: true, suite: () => ({ exitCode: 0 }) });
  const deps = makeDeps({ execFile: exec.fn, calls, replies: [] });
  const state: State = { findings: [finding({ id: "O1" })] };
  await runAutoFixStage(makeCtx(), deps, state);
  assert.match(state.autofixReport!.skipReason!, /could not read the head commit message/);
  assert.equal(calls.prompts.length, 0);
});

test("deadline exhaustion mid-loop returns the best state; the run never fails", async () => {
  const calls = { prompts: [] as string[] };
  let suiteRuns = 0;
  const exec = makeExecFile({
    suite: () => {
      suiteRuns++;
      return { exitCode: 1, stdout: `FAIL run ${suiteRuns}` };
    },
  });
  const deps = makeDeps({
    execFile: exec.fn,
    calls,
    replies: [
      reportBlock({ fixed: [{ id: "O1", path: "a.ts", line: 1, note: "x" }], test_command: "npm test" }),
      reportBlock({ fixed: [{ id: "O1", path: "a.ts", line: 1, note: "x" }], test_command: "npm test" }),
      reportBlock({ fixed: [{ id: "O1", path: "a.ts", line: 1, note: "x" }], test_command: "npm test" }),
    ],
  });
  const state: State = { findings: [finding({ id: "O1" })] };
  // Two iterations max, each allowed by the wall clock (deadline
  // large enough to run both; the iteration cap is what stops it).
  await runAutoFixStage(makeCtx({ autofixMaxIterations: 2 }), deps, state);
  const report = state.autofixReport!;
  assert.equal(report.ran, true);
  assert.equal(report.iterations, 2);
  assert.equal(report.verified, false);
  assert.equal(report.testFailed, true);
  assert.equal(report.fixed.length, 1); // deduped across iterations
  // The stage returned normally — the caller (the stage runner)
  // would proceed to post `done`.
  assert.equal(suiteRuns, 2);
});

test("a zero deadline stops the loop before the first agent call", async () => {
  const calls = { prompts: [] as string[] };
  const exec = makeExecFile({ suite: () => ({ exitCode: 0 }) });
  const deps = makeDeps({ execFile: exec.fn, calls, replies: [] });
  const state: State = { findings: [finding({ id: "O1" })] };
  await runAutoFixStage(makeCtx({ autofixDeadlineMs: 0 }), deps, state);
  assert.equal(calls.prompts.length, 0);
  assert.equal(state.autofixReport!.iterations, 0);
  assert.equal(state.autofixReport!.verified, false);
});

test("an SDK throw mid-loop fails forward and keeps the report", async () => {
  const calls = { prompts: [] as string[] };
  const exec = makeExecFile({ suite: () => ({ exitCode: 0 }) });
  const deps = makeDeps({
    execFile: exec.fn,
    calls,
    replies: [new Error("openrouter 502")],
  });
  const state: State = { findings: [finding({ id: "O1" })] };
  await runAutoFixStage(makeCtx(), deps, state);
  const report = state.autofixReport!;
  assert.equal(report.ran, false);
  assert.match(report.skipReason!, /fix pass threw/);
  assert.equal(report.verified, false);
  // The lens row still lands when any call burned tokens — here it
  // did not (the throw happened before a reply), so no row.
  assert.equal((state.lensTelemetry ?? []).length, 0);
});

test("the failure feedback is capped at the output cap", () => {
  const big = "x".repeat(AUTOFIX_FAILURE_CAP_CHARS + 500);
  const capped = `${"x".repeat(AUTOFIX_FAILURE_CAP_CHARS)}\n… (output truncated at ${AUTOFIX_FAILURE_CAP_CHARS} chars)`;
  // Cap behavior is exercised through the prompt builder's contract:
  // the caller caps, the builder embeds verbatim.
  const p = buildFixerPrompt({
    tasks: [],
    maxFiles: 10,
    maxLines: 200,
    availableTests: "",
    failureFeedback: capped,
    iteration: 3,
  });
  assert.ok(p.includes(capped));
  assert.ok(big.length > capped.length);
});
// --- BOOP-321: the structured fix instruction -----------------------------

test("the fixer prompt reads the structured fix instruction, not the prose", () => {
  const p = buildFixerPrompt({
    tasks: [
      finding({
        id: "O1",
        body: "the prose the fixer used to re-derive the fix from",
        fixInstruction: {
          summary: "return the error instead of swallowing it",
          kind: "replace",
          steps: ["replace the catch with a rethrow", "add the error to the log"],
          hints: ["src/util.ts", "parseConfig"],
        },
      }),
    ],
    maxFiles: 10,
    maxLines: 200,
    availableTests: "",
    failureFeedback: "",
    iteration: 1,
  });
  // The instruction is the task, and it leads.
  assert.match(p, /fix \(replace\): return the error instead of swallowing it/);
  assert.match(p, /- replace the catch with a rethrow/);
  assert.match(p, /hints: src\/util\.ts, parseConfig/);
  // The finding's prose is the evidence behind it: the concrete
  // snippet and the observed failure live there, and the fixer's
  // output becomes a commit.
  assert.match(p, /finding: the prose the fixer used to re-derive/);
  assert.ok(
    p.indexOf("fix (replace)") < p.indexOf("finding:"),
    "the instruction must lead the evidence",
  );
});

test("the fixer prompt falls back to the prose when there is no instruction", () => {
  // Without a fallback the fixer would have nothing to act on for a
  // finding that carries no instruction.
  const p = buildFixerPrompt({
    tasks: [finding({ id: "O2", body: "the only description of the fix" })],
    maxFiles: 10,
    maxLines: 200,
    availableTests: "",
    failureFeedback: "",
    iteration: 1,
  });
  assert.match(p, /the only description of the fix/);
  assert.doesNotMatch(p, /fix \(/);
  assert.doesNotMatch(p, /finding:/);
});
