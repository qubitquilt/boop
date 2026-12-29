import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readFile, stat } from "node:fs/promises";

import { resolveDiffScope, type DiffScope, type StackScope } from "./diff_scope.ts";
import {
  attributeStackOwnership,
  parseBlameLinePorcelain,
  resolveLineOwnership,
} from "./stack_ownership.ts";
import { buildAgentTools } from "./tools.ts";
import {
  defaultValidateFindings,
  STACK_CUMULATIVE_SCOPE_REASON,
} from "./validate.ts";
import { killFilter } from "./kill_filter.ts";
import {
  parseUnifiedDiff,
  resolveInlineAnchor,
  resolveReviewAnchors,
} from "./line_anchor.ts";
import { gatePreExistingFindings } from "./preexisting.ts";
import {
  PREEXISTING_HEADING,
  PREEXISTING_STACK_HEADING,
  hasPreExistingSection,
  renderPreExistingSection,
} from "./preexisting-section.ts";
import {
  EARLIER_STACK_PRS_HEADING,
  hasEarlierStackSection,
  reconcileSummary,
  renderEarlierStackSection,
} from "./summary_reconcile.ts";
import { preExistingGateSubStage } from "./workflow_findings_stages.ts";
import { inlinesStage, summaryStage } from "./workflow_macro_stages.ts";
import { anchorReviewInlines } from "./workflow_narrate_stages.ts";
import type { Ctx, Deps, ExecFileLike, Finding, OctokitLike, Review, State } from "../types.ts";
import { compareCodeUnit } from "./strings.ts";

const execFileAsync = promisify(execFileCb);

const realExecFile: ExecFileLike = async (cmd, args, opts) => {
  try {
    const res = await execFileAsync(cmd, args, {
      cwd: opts?.cwd,
      timeout: opts?.timeout,
      maxBuffer: opts?.maxBuffer ?? 8 * 1024 * 1024,
      env: opts?.env,
    });
    return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? ""), exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: unknown; stderr?: unknown; code?: unknown };
    return {
      stdout: String(e.stdout ?? ""),
      stderr: String(e.stderr ?? ""),
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await execFileAsync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  return String(res.stdout ?? "").trim();
}

/**
 * Builds a real temporary git repo with a 2-PR stack:
 *   main (baseCommit):
 *     src/shared.ts  — lines 1-4 (pre-stack code)
 *   pr1 (#101, branch feat/base):
 *     src/shared.ts  — appends lines 5-8 (ancestor-introduced code)
 *     src/anc.ts     — new file introduced by PR #101 only
 *   pr2 (#102, branch feat/top, based on feat/base):
 *     src/shared.ts  — appends lines 9-12 (this PR's own code)
 */
async function createTwoPrStackRepo(): Promise<{
  dir: string;
  mainSha: string;
  pr1Sha: string;
  pr2Sha: string;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "boop-stack-1366-"));
  await git(dir, "init", "-b", "main");
  await mkdir(path.join(dir, "src"), { recursive: true });

  await writeFile(
    path.join(dir, "src/shared.ts"),
    [
      "export function preStackHelper(x: number): number {",
      "  const doubled = x * 2;",
      "  return doubled + 1;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "main: initial pre-stack code");
  const mainSha = await git(dir, "rev-parse", "HEAD");

  await git(dir, "checkout", "-b", "feat/base");
  await writeFile(
    path.join(dir, "src/shared.ts"),
    [
      "export function preStackHelper(x: number): number {",
      "  const doubled = x * 2;",
      "  return doubled + 1;",
      "}",
      "export function ancestorHelper(input: string): string {",
      "  const trimmed = input.trim();",
      "  return trimmed.toLowerCase();",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  await writeFile(
    path.join(dir, "src/anc.ts"),
    [
      "export function onlyInAncestor(val: number): number {",
      "  return val / 0;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "pr1: add ancestorHelper and src/anc.ts");
  const pr1Sha = await git(dir, "rev-parse", "HEAD");

  await git(dir, "checkout", "-b", "feat/top");
  await writeFile(
    path.join(dir, "src/shared.ts"),
    [
      "export function preStackHelper(x: number): number {",
      "  const doubled = x * 2;",
      "  return doubled + 1;",
      "}",
      "export function ancestorHelper(input: string): string {",
      "  const trimmed = input.trim();",
      "  return trimmed.toLowerCase();",
      "}",
      "export function topPrHelper(count: number): number {",
      "  const safeCount = Math.max(0, count);",
      "  return safeCount * 10;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  await git(dir, "add", ".");
  await git(dir, "commit", "-m", "pr2: add topPrHelper");
  const pr2Sha = await git(dir, "rev-parse", "HEAD");

  return {
    dir,
    mainSha,
    pr1Sha,
    pr2Sha,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function makeStackCtx(opts: {
  pr1Sha: string;
  pr2Sha: string;
  scope?: DiffScope;
}): Ctx {
  return {
    prOwner: "acme",
    prRepo: "widgets",
    prNumber: 102,
    prBaseRef: "feat/base",
    prHeadSha: opts.pr2Sha,
    stackPlan: {
      status: "resolved",
      rungs: [
        {
          number: 101,
          head_ref: "feat/base",
          head_sha: opts.pr1Sha,
          base_ref: "main",
        },
      ],
      bottom: {
        number: 101,
        title: "Add base helpers",
        body: "Introduces shared helpers.",
      },
    },
    ...(opts.scope ? { scope: opts.scope } : {}),
  } as unknown as Ctx;
}

describe("diff_scope additive StackScope (#1366)", () => {
  it("resolves verified StackScope with per-member ranges and cross-checks while keeping anchoring scope byte-identical", async () => {
    const repo = await createTwoPrStackRepo();
    try {
      const ctx = makeStackCtx({ pr1Sha: repo.pr1Sha, pr2Sha: repo.pr2Sha });
      const scope = await resolveDiffScope(ctx, {
        execFile: realExecFile,
        repoDir: repo.dir,
        listPrFiles: async () => ["src/shared.ts"],
        listStackMemberFiles: async (_c, rung) =>
          rung.number === 101 ? ["src/shared.ts", "src/anc.ts"] : null,
      });

      // Anchoring scope is unchanged.
      assert.equal(scope.range, `feat/base...${repo.pr2Sha}`);
      assert.deepEqual(scope.changedFiles, ["src/shared.ts"]);
      assert.equal(scope.crossChecked, true);

      // Additive stack scope is verified.
      assert.ok(scope.stack);
      assert.equal(scope.stack.baseRef, "main");
      assert.equal(scope.stack.baseCommit, repo.mainSha);
      assert.equal(scope.stack.cumulativeRange, `${repo.mainSha}...${repo.pr2Sha}`);
      assert.equal(scope.stack.members.length, 1);
      assert.equal(scope.stack.members[0]!.prNumber, 101);
      assert.equal(scope.stack.members[0]!.crossChecked, true);
      assert.equal(scope.stack.members[0]!.baseCommit, repo.mainSha);
      assert.deepEqual(scope.stack.members[0]!.changedFiles, ["src/anc.ts", "src/shared.ts"]);
      assert.deepEqual(scope.stack.ancestorFiles, ["src/anc.ts", "src/shared.ts"]);
    } finally {
      await repo.cleanup();
    }
  });

  it("yields stack: null (never refuses) when any member file list fails verification or is unavailable", async () => {
    const repo = await createTwoPrStackRepo();
    try {
      const ctx = makeStackCtx({ pr1Sha: repo.pr1Sha, pr2Sha: repo.pr2Sha });

      // Case 1: member file list disagrees with clone diff (missing src/anc.ts).
      const scopeMismatch = await resolveDiffScope(ctx, {
        execFile: realExecFile,
        repoDir: repo.dir,
        listPrFiles: async () => ["src/shared.ts"],
        listStackMemberFiles: async () => ["src/shared.ts"],
      });
      assert.deepEqual(scopeMismatch.changedFiles, ["src/shared.ts"]);
      assert.equal(scopeMismatch.stack, null);
      assert.match(scopeMismatch.stackUnverifiedReason ?? "", /disagrees/);

      // Case 2: no API client / member file list unavailable.
      const scopeNoClient = await resolveDiffScope(ctx, {
        execFile: realExecFile,
        repoDir: repo.dir,
        listPrFiles: async () => ["src/shared.ts"],
      });
      assert.deepEqual(scopeNoClient.changedFiles, ["src/shared.ts"]);
      assert.equal(scopeNoClient.stack, null);
      assert.match(scopeNoClient.stackUnverifiedReason ?? "", /GitHub API client/);
    } finally {
      await repo.cleanup();
    }
  });

  it("enforces head-moved and truncation guards via fake octokit (F3)", async () => {
    const repo = await createTwoPrStackRepo();
    try {
      const ctx = makeStackCtx({ pr1Sha: repo.pr1Sha, pr2Sha: repo.pr2Sha });

      // 1. Head moved on ancestor PR #101 -> stack: null, anchoring scope still succeeds.
      const headMovedOctokit = {
        rest: {
          pulls: {
            get: async ({ pull_number }: { pull_number: number }) => ({
              data: {
                head: {
                  sha: pull_number === 101 ? "f".repeat(40) : repo.pr2Sha,
                },
              },
            }),
            listFiles: async ({ pull_number }: { pull_number: number }) => ({
              data:
                pull_number === 102
                  ? [{ filename: "src/shared.ts" }]
                  : [{ filename: "src/shared.ts" }, { filename: "src/anc.ts" }],
            }),
          },
        },
      } as unknown as OctokitLike;

      const scopeMoved = await resolveDiffScope(ctx, {
        execFile: realExecFile,
        repoDir: repo.dir,
        octokit: headMovedOctokit,
      });
      assert.deepEqual(scopeMoved.changedFiles, ["src/shared.ts"]);
      assert.equal(scopeMoved.crossChecked, true);
      assert.equal(scopeMoved.stack, null);
      assert.match(scopeMoved.stackUnverifiedReason ?? "", /head moved/);

      // 2. Truncated file list (>= 3000 files) on ancestor PR #101 -> stack: null.
      const truncatedOctokit = {
        rest: {
          pulls: {
            get: async ({ pull_number }: { pull_number: number }) => ({
              data: {
                head: {
                  sha: pull_number === 101 ? repo.pr1Sha : repo.pr2Sha,
                },
              },
            }),
            listFiles: async ({
              pull_number,
              page = 1,
            }: {
              pull_number: number;
              page?: number;
            }) => {
              if (pull_number === 102) {
                return { data: [{ filename: "src/shared.ts" }] };
              }
              const batch = Array.from({ length: 100 }, (_, i) => ({
                filename:
                  page === 1 && i === 0
                    ? "src/shared.ts"
                    : page === 1 && i === 1
                      ? "src/anc.ts"
                      : `src/gen-${page}-${i}.ts`,
              }));
              return { data: batch };
            },
          },
        },
      } as unknown as OctokitLike;

      const scopeTruncated = await resolveDiffScope(ctx, {
        execFile: realExecFile,
        repoDir: repo.dir,
        octokit: truncatedOctokit,
      });
      assert.deepEqual(scopeTruncated.changedFiles, ["src/shared.ts"]);
      assert.equal(scopeTruncated.crossChecked, true);
      assert.equal(scopeTruncated.stack, null);
      assert.match(scopeTruncated.stackUnverifiedReason ?? "", /truncated/);

      // 3. Matching head + complete file list via octokit -> verified StackScope.
      const okOctokit = {
        rest: {
          pulls: {
            get: async ({ pull_number }: { pull_number: number }) => ({
              data: {
                head: {
                  sha: pull_number === 101 ? repo.pr1Sha : repo.pr2Sha,
                },
              },
            }),
            listFiles: async ({ pull_number }: { pull_number: number }) => ({
              data:
                pull_number === 102
                  ? [{ filename: "src/shared.ts" }]
                  : [{ filename: "src/shared.ts" }, { filename: "src/anc.ts" }],
            }),
          },
        },
      } as unknown as OctokitLike;

      const scopeOk = await resolveDiffScope(ctx, {
        execFile: realExecFile,
        repoDir: repo.dir,
        octokit: okOctokit,
      });
      assert.ok(scopeOk.stack);
      assert.equal(scopeOk.stack.members.length, 1);
      assert.equal(scopeOk.stack.members[0]!.crossChecked, true);
    } finally {
      await repo.cleanup();
    }
  });

  it("maps multi-member commits and preserves first-wins attribution across a 3-PR (2-ancestor) stack (F3)", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "boop-stack-3pr-"));
    try {
      await git(dir, "init", "-b", "main");
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(
        path.join(dir, "src/chain.ts"),
        "export const baseLine = 1;\n",
        "utf8",
      );
      await git(dir, "add", ".");
      await git(dir, "commit", "-m", "main: base");
      const mainSha = await git(dir, "rev-parse", "HEAD");

      await git(dir, "checkout", "-b", "feat/pr1");
      await writeFile(
        path.join(dir, "src/chain.ts"),
        [
          "export const baseLine = 1;",
          "export const pr1Line = 101;",
          "",
        ].join("\n"),
        "utf8",
      );
      await git(dir, "add", ".");
      await git(dir, "commit", "-m", "pr1: add pr1Line");
      const pr1Sha = await git(dir, "rev-parse", "HEAD");

      await git(dir, "checkout", "-b", "feat/pr2");
      await writeFile(
        path.join(dir, "src/chain.ts"),
        [
          "export const baseLine = 1;",
          "export const pr1Line = 101;",
          "export const pr2Line = 102;",
          "",
        ].join("\n"),
        "utf8",
      );
      await git(dir, "add", ".");
      await git(dir, "commit", "-m", "pr2: add pr2Line");
      const pr2Sha = await git(dir, "rev-parse", "HEAD");

      await git(dir, "checkout", "-b", "feat/pr3");
      await writeFile(
        path.join(dir, "src/chain.ts"),
        [
          "export const baseLine = 1;",
          "export const pr1Line = 101;",
          "export const pr2Line = 102;",
          "export const pr3Line = 103;",
          "",
        ].join("\n"),
        "utf8",
      );
      await git(dir, "add", ".");
      await git(dir, "commit", "-m", "pr3: add pr3Line");
      const pr3Sha = await git(dir, "rev-parse", "HEAD");

      const ctx = {
        prOwner: "acme",
        prRepo: "widgets",
        prNumber: 103,
        prBaseRef: "feat/pr2",
        prHeadSha: pr3Sha,
        stackPlan: {
          status: "resolved",
          rungs: [
            { number: 101, head_ref: "feat/pr1", head_sha: pr1Sha, base_ref: "main" },
            { number: 102, head_ref: "feat/pr2", head_sha: pr2Sha, base_ref: "feat/pr1" },
          ],
          bottom: { number: 101, title: "PR 1", body: "Bottom PR" },
        },
      } as unknown as Ctx;

      const scope = await resolveDiffScope(ctx, {
        execFile: realExecFile,
        repoDir: dir,
        listPrFiles: async () => ["src/chain.ts"],
        listStackMemberFiles: async () => ["src/chain.ts"],
      });

      assert.ok(scope.stack);
      assert.equal(scope.stack.baseCommit, mainSha);
      assert.equal(scope.stack.members.length, 2);
      assert.equal(scope.stack.members[0]!.prNumber, 101);
      assert.equal(scope.stack.members[1]!.prNumber, 102);

      // Force overlapping commit ranges by setting member 2's baseCommit back to mainSha
      // to pin first-wins (bottom-to-top) attribution when both ranges contain pr1Sha.
      const overlappingScope: DiffScope = {
        ...scope,
        stack: {
          ...scope.stack,
          members: [
            scope.stack.members[0]!,
            { ...scope.stack.members[1]!, baseCommit: mainSha },
          ],
        },
      };

      const owned = await attributeStackOwnership(
        [
          {
            id: "F-pr1",
            expert: "correctness",
            severity: "blocking",
            title: "PR1 line",
            body: "Defect on line introduced by PR #101.",
            path: "src/chain.ts",
            line: 2,
          },
          {
            id: "F-pr2",
            expert: "correctness",
            severity: "follow-up",
            title: "PR2 line",
            body: "Defect on line introduced by PR #102.",
            path: "src/chain.ts",
            line: 3,
          },
          {
            id: "F-pr3",
            expert: "correctness",
            severity: "optional",
            title: "PR3 line",
            body: "Defect on line introduced by current PR #103.",
            path: "src/chain.ts",
            line: 4,
          },
        ],
        {
          scope: overlappingScope,
          headSha: pr3Sha,
          repoDir: dir,
          execFile: realExecFile,
        },
      );

      assert.equal(owned.attributedToAncestor, 2);
      assert.equal(owned.findings.find((f) => f.id === "F-pr1")?.stackOrigin?.prNumber, 101);
      assert.equal(owned.findings.find((f) => f.id === "F-pr2")?.stackOrigin?.prNumber, 102);
      assert.equal(owned.findings.find((f) => f.id === "F-pr3")?.stackOrigin, undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("stack_ownership blame parsing and asymmetric rule (#1366)", () => {
  it("parses git blame --line-porcelain output including boundary commits", () => {
    const shaA = "a".repeat(40);
    const shaB = "b".repeat(40);
    const sample = [
      `${shaA} 1 1 1`,
      "author Alice",
      "boundary",
      "\tconst pre = 1;",
      `${shaB} 2 2 1`,
      "author Bob",
      "\tconst anc = 2;",
    ].join("\n");
    const parsed = parseBlameLinePorcelain(sample);
    assert.deepEqual(parsed.get(1), { sha: shaA, boundary: true });
    assert.deepEqual(parsed.get(2), { sha: shaB, boundary: false });
  });

  it("enforces asymmetric rule and cheap self-check", () => {
    const ancSha = "1".repeat(40);
    const preSha = "2".repeat(40);
    const member = {
      prNumber: 101,
      headRef: "feat/base",
      headSha: ancSha,
      baseRef: "main",
      range: `${preSha}...${ancSha}`,
      baseCommit: preSha,
      changedFiles: ["src/shared.ts"],
      crossChecked: true,
    };
    const commitToMember = new Map([[ancSha, member]]);
    const blameByLine = new Map([
      [2, { sha: preSha, boundary: false }],
      [6, { sha: ancSha, boundary: false }],
      [10, { sha: ancSha, boundary: false }], // simulated wrong map on anchoring line!
    ]);
    const anchoringRanges = [{ start: 9, end: 12 }];

    // 1. Line in anchoring diff stays on current PR AND fires cheap self-check.
    const onAnchoring = resolveLineOwnership({
      line: 10,
      anchoringRanges,
      blameByLine,
      commitToMember,
    });
    assert.equal(onAnchoring.owner, "current-pr");
    assert.deepEqual(onAnchoring.selfCheckMismatch, {
      blameSha: ancSha,
      claimedAncestorPr: 101,
    });

    // 2. Positively identified ancestor moves off this PR.
    const onAncestor = resolveLineOwnership({
      line: 6,
      anchoringRanges,
      blameByLine,
      commitToMember,
    });
    assert.equal(onAncestor.owner, "ancestor");
    assert.equal(onAncestor.origin.kind, "ancestor");
    assert.equal(onAncestor.origin.prNumber, 101);

    // 3. Unknown owner (pre-stack / outside ancestor ranges) does not claim an ancestor.
    const onUnknown = resolveLineOwnership({
      line: 2,
      anchoringRanges,
      blameByLine,
      commitToMember,
    });
    assert.equal(onUnknown.owner, "unknown");
    assert.equal(onUnknown.origin.kind, "unknown");
    assert.equal(onUnknown.origin.prNumber, undefined);
  });

  it("attributes real git blame lines in a 2-PR stack repo", async () => {
    const repo = await createTwoPrStackRepo();
    try {
      const ctx = makeStackCtx({ pr1Sha: repo.pr1Sha, pr2Sha: repo.pr2Sha });
      const scope = await resolveDiffScope(ctx, {
        execFile: realExecFile,
        repoDir: repo.dir,
        listPrFiles: async () => ["src/shared.ts"],
        listStackMemberFiles: async () => ["src/shared.ts", "src/anc.ts"],
      });

      const findings: Finding[] = [
        {
          id: "F-anc",
          expert: "correctness",
          severity: "blocking",
          title: "Bug in ancestor helper",
          body: "This ancestor helper lowercases without checking locale rules.",
          path: "src/shared.ts",
          line: 6,
        },
        {
          id: "F-cur",
          expert: "correctness",
          severity: "follow-up",
          title: "Bug in top PR helper",
          body: "This top PR helper multiplies count without checking overflow.",
          path: "src/shared.ts",
          line: 10,
        },
        {
          id: "F-pre",
          expert: "correctness",
          severity: "optional",
          title: "Pre-stack helper note",
          body: "This helper existed before the stack and doubles x.",
          path: "src/shared.ts",
          line: 2,
        },
      ];

      const res = await attributeStackOwnership(findings, {
        scope,
        headSha: repo.pr2Sha,
        repoDir: repo.dir,
        execFile: realExecFile,
      });

      assert.equal(res.attributedToAncestor, 1);
      assert.equal(res.unknownOwner, 1);
      assert.equal(res.selfCheckMismatches.length, 0);

      const fAnc = res.findings.find((f) => f.id === "F-anc")!;
      const fCur = res.findings.find((f) => f.id === "F-cur")!;
      const fPre = res.findings.find((f) => f.id === "F-pre")!;

      assert.equal(fAnc.stackOrigin?.kind, "ancestor");
      assert.equal(fAnc.stackOrigin?.prNumber, 101);
      assert.equal(fCur.stackOrigin, undefined);
      assert.equal(fPre.stackOrigin?.kind, "unknown");
    } finally {
      await repo.cleanup();
    }
  });
});

describe("git_diff cumulative stack scope without widening file set (#1366)", () => {
  it("serves cumulative range for already-selected files only and refuses files outside this PR", async () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const fakeExec: ExecFileLike = async (cmd, args) => {
      calls.push({ cmd, args });
      return { stdout: "diff --git a/src/shared.ts b/src/shared.ts\n+ok\n", stderr: "", exitCode: 0 };
    };
    const stack: StackScope = {
      baseRef: "main",
      baseCommit: "1".repeat(40),
      cumulativeRange: `${"1".repeat(40)}...${"3".repeat(40)}`,
      members: [],
      ancestorFiles: ["src/shared.ts", "src/anc.ts"],
    };
    const ctx = {
      toolsEnabled: true,
      scope: {
        range: `feat/base...${"3".repeat(40)}`,
        changedFiles: ["src/shared.ts"],
        crossChecked: true,
        stack,
      },
    } as unknown as Ctx;
    const tools = buildAgentTools(ctx, {
      paths: { repoDir: "/work/repo" },
      execFile: fakeExec,
      fs: { readFile, stat } as unknown as Deps["fs"],
    }) as Array<{ function: { name: string; execute: (args: Record<string, unknown>) => Promise<Record<string, unknown>> } }>;

    const gitDiff = tools.find((t) => t.function.name === "git_diff")!.function;

    // Cumulative stack diff for selected files passes cumulativeRange + selected path only.
    const stackOut = await gitDiff.execute({ scope: "stack" });
    assert.equal(stackOut.error, null);
    assert.deepEqual(calls[0]!.args, [
      "diff",
      stack.cumulativeRange,
      "--",
      "src/shared.ts",
    ]);

    // Asking for an ancestor-only file not in this PR's selected files is refused.
    const refused = await gitDiff.execute({ scope: "stack", path: "src/anc.ts" });
    assert.equal(refused.errorName, "out_of_scope");
    assert.equal(calls.length, 1);
  });
});

describe("validator, kill-filter, and line_anchor under stack ownership (#1366)", () => {
  it("passes ancestor-line findings with the distinct cumulative-scope reason", async () => {
    const ctx = {
      scope: {
        range: "feat/base...head",
        changedFiles: ["src/shared.ts"],
        crossChecked: true,
        stack: {
          baseRef: "main",
          baseCommit: "1".repeat(40),
          cumulativeRange: `${"1".repeat(40)}...${"3".repeat(40)}`,
          members: [],
          ancestorFiles: ["src/shared.ts", "src/anc.ts"],
        },
      },
    } as unknown as Ctx;
    const deps = { env: {}, log: () => {}, errlog: () => {} } as unknown as Deps;
    const findings: Finding[] = [
      {
        id: "F-anc-file",
        expert: "correctness",
        severity: "blocking",
        title: "Div by zero in ancestor file",
        body: "Division by zero introduced by PR #101 in src/anc.ts.",
        path: "src/anc.ts",
        line: 2,
      },
      {
        id: "F-anc-line",
        expert: "correctness",
        severity: "follow-up",
        title: "Ancestor line in shared file",
        body: "Bug introduced by PR #101 in src/shared.ts line 6.",
        path: "src/shared.ts",
        line: 6,
        stackOrigin: { kind: "ancestor", prNumber: 101 },
      },
      {
        id: "F-unrelated",
        expert: "correctness",
        severity: "optional",
        title: "Unrelated file",
        body: "Not in this PR or any stack ancestor.",
        path: "src/other.ts",
        line: 1,
      },
    ];

    const verdicts = await defaultValidateFindings(findings, ctx, deps);
    const byId = new Map(verdicts.map((v) => [v.id, v]));

    assert.equal(byId.get("F-anc-file")?.verdict, "confirmed");
    assert.equal(byId.get("F-anc-file")?.reason, STACK_CUMULATIVE_SCOPE_REASON);
    assert.equal(byId.get("F-anc-line")?.verdict, "confirmed");
    assert.equal(byId.get("F-anc-line")?.reason, STACK_CUMULATIVE_SCOPE_REASON);
    assert.equal(byId.get("F-unrelated")?.verdict, "rejected");
    assert.equal(byId.get("F-unrelated")?.reason, "path not in diff");
  });

  it("allows ancestor-attributed findings to survive killFilter without an inline anchor", () => {
    const result = killFilter([
      {
        id: "F-anc-no-line",
        expert: "correctness",
        severity: "blocking",
        title: "Ancestor defect",
        body: "This defect was introduced in PR #101 and has no inline anchor.",
        path: "src/anc.ts",
        stackOrigin: { kind: "ancestor", prNumber: 101 },
      },
    ]);
    assert.equal(result.keptCount, 1);
    assert.equal(result.rejectedCount, 0);
  });

  it("refuses lineGuessed for ancestor-attributed, unknown-owner, and stacked-PR out-of-hunk comments", async () => {
    const diff = parseUnifiedDiff(
      [
        "diff --git a/src/shared.ts b/src/shared.ts",
        "--- a/src/shared.ts",
        "+++ b/src/shared.ts",
        "@@ -9,0 +9,4 @@",
        "+export function topPrHelper(count: number): number {",
        "+  const safeCount = Math.max(0, count);",
        "+  return safeCount * 10;",
        "+}",
      ].join("\n"),
    );

    const ancResolved = await resolveInlineAnchor(
      {
        path: "src/shared.ts",
        body: "ancestor bug",
        existingCode: "const trimmed = input.trim();",
        stackOrigin: { kind: "ancestor", prNumber: 101 },
      },
      { diffs: diff, readFile: async () => null, changedFiles: ["src/shared.ts"] },
    );
    assert.equal(ancResolved.line, 0);
    assert.equal(ancResolved.lineGuessed, false);
    assert.equal(ancResolved.anchored, false);

    const unknownResolved = await resolveInlineAnchor(
      {
        path: "src/shared.ts",
        body: "unknown owner bug",
        existingCode: "const doubled = x * 2;",
        stackOrigin: { kind: "unknown", reason: "commit outside ancestor ranges" },
      },
      { diffs: diff, readFile: async () => null, changedFiles: ["src/shared.ts"] },
    );
    assert.equal(unknownResolved.line, 0);
    assert.equal(unknownResolved.lineGuessed, false);

    const { postable, folded } = await resolveReviewAnchors(
      [
        {
          path: "src/shared.ts",
          body: "unmatched under stack",
          existingCode: "const nonexistent = 1;",
        },
      ],
      {
        diffs: diff,
        readFile: async () => null,
        changedFiles: ["src/shared.ts"],
        disallowLineGuess: true,
      },
    );
    assert.equal(postable.length, 0);
    assert.equal(folded.length, 1);
    assert.equal(folded[0]!.lineGuessed, false);
  });

  it("threads stackOrigin and disallowLineGuess through anchorReviewInlines including snippetless unknown-owner early return (F2)", async () => {
    const repo = await createTwoPrStackRepo();
    try {
      const ctx = makeStackCtx({ pr1Sha: repo.pr1Sha, pr2Sha: repo.pr2Sha });
      const scope = await resolveDiffScope(ctx, {
        execFile: realExecFile,
        repoDir: repo.dir,
        listPrFiles: async () => ["src/shared.ts"],
        listStackMemberFiles: async () => ["src/shared.ts", "src/anc.ts"],
      });
      ctx.scope = scope;

      const findings: Finding[] = [
        {
          id: "B-1",
          expert: "correctness",
          severity: "blocking",
          title: "Ancestor bug",
          body: "Introduced in PR #101.",
          path: "src/shared.ts",
          line: 6,
          stackOrigin: { kind: "ancestor", prNumber: 101 },
        },
        {
          id: "F-1",
          expert: "correctness",
          severity: "follow-up",
          title: "Unknown owner bug without snippet",
          body: "Line outside anchoring diff with unknown owner.",
          path: "src/shared.ts",
          line: 2,
          stackOrigin: { kind: "unknown", reason: "commit outside verified ancestor member ranges" },
        },
        {
          id: "F-2",
          expert: "correctness",
          severity: "follow-up",
          title: "Own PR bug",
          body: "Bug in topPrHelper.",
          path: "src/shared.ts",
          line: 10,
        },
        {
          id: "O-1",
          expert: "correctness",
          severity: "optional",
          title: "Unmatched snippet under stack",
          body: "Snippet does not match this PR's hunk.",
          path: "src/shared.ts",
          line: 10,
        },
      ];

      const review: Review = {
        summary: "## TL;DR\n\nTest.",
        confidence: "medium",
        inlineComments: [
          {
            path: "src/shared.ts",
            line: 6,
            body: "Ancestor inline",
            narratorId: "B1",
            existingCode: "const trimmed = input.trim();",
          },
          {
            // Snippetless unknown-owner comment: must hit dedicated early return and fold.
            path: "src/shared.ts",
            line: 2,
            body: "Unknown owner inline without snippet",
            narratorId: "F1",
          },
          {
            path: "src/shared.ts",
            line: 10,
            body: "Own PR inline",
            narratorId: "F2",
            existingCode: "const safeCount = Math.max(0, count);",
          },
          {
            path: "src/shared.ts",
            line: 10,
            body: "Unmatched snippet must not guess under stack",
            narratorId: "O1",
            existingCode: "const definitelyNotInHunk = true;",
          },
        ],
      };

      const deps = {
        execFile: realExecFile,
        fs: { readFile, stat },
        paths: { repoDir: repo.dir },
        log: () => {},
        errlog: () => {},
      } as unknown as Deps;

      const anchored = await anchorReviewInlines(review, ctx, deps, findings);

      assert.equal(anchored.review.inlineComments.length, 1);
      assert.equal(anchored.review.inlineComments[0]!.narratorId, "F2");
      assert.equal(anchored.review.inlineComments[0]!.line, 10);

      const foldedIds = anchored.unanchored.map((c) => c.narratorId).sort(compareCodeUnit);
      assert.deepEqual(foldedIds, ["B1", "F1", "O1"]);
    } finally {
      await repo.cleanup();
    }
  });
});

describe("pre-existing gate stack base and summary/inlines rendering (#1366)", () => {
  it("moves pre-existing gate base to stack base so ancestor code is not pre-existing and pre-stack code names the stack base", async () => {
    const repo = await createTwoPrStackRepo();
    try {
      const ctx = makeStackCtx({ pr1Sha: repo.pr1Sha, pr2Sha: repo.pr2Sha });
      const scope = await resolveDiffScope(ctx, {
        execFile: realExecFile,
        repoDir: repo.dir,
        listPrFiles: async () => ["src/shared.ts"],
        listStackMemberFiles: async () => ["src/shared.ts", "src/anc.ts"],
      });
      ctx.scope = scope;

      const state = {
        findings: [
          {
            id: "F-pre",
            expert: "correctness",
            severity: "follow-up",
            title: "Pre-stack helper issue",
            body: "Unchanged before this stack in preStackHelper.",
            path: "src/shared.ts",
            line: 2,
          },
          {
            id: "F-anc",
            expert: "correctness",
            severity: "blocking",
            title: "Ancestor helper issue",
            body: "Introduced in PR #101 in ancestorHelper.",
            path: "src/shared.ts",
            line: 6,
          },
          {
            id: "F-top",
            expert: "correctness",
            severity: "follow-up",
            title: "Top PR helper issue",
            body: "Introduced in this PR in topPrHelper.",
            path: "src/shared.ts",
            line: 10,
          },
        ],
      } as unknown as State;

      const logs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
      const deps = {
        execFile: realExecFile,
        fs: { readFile, stat },
        paths: { repoDir: repo.dir },
        log: (stage: string, msg: string, extra?: Record<string, unknown>) => {
          logs.push({ stage, msg, extra });
        },
        errlog: () => {},
      } as unknown as Deps;

      await preExistingGateSubStage(ctx, deps, {} as never, state);

      const fPre = state.findings!.find((f) => f.id === "F-pre")!;
      const fAnc = state.findings!.find((f) => f.id === "F-anc")!;
      const fTop = state.findings!.find((f) => f.id === "F-top")!;

      assert.equal(fPre.preExisting, true);
      assert.match(fPre.preExistingReason ?? "", /unchanged before this stack/);
      assert.equal(fAnc.preExisting, undefined);
      assert.equal(fAnc.stackOrigin?.kind, "ancestor");
      assert.equal(fAnc.stackOrigin?.prNumber, 101);
      assert.equal(fTop.preExisting, undefined);
      assert.equal(fTop.stackOrigin, undefined);

      // O1: dedicated structured log line when stack ownership attribution runs.
      const ownershipLog = logs.find(
        (l) => l.stage === "stack-ownership" && l.msg === "applied stack ownership attribution",
      );
      assert.ok(ownershipLog);
      assert.equal(ownershipLog.extra?.ran, true);
      assert.equal(ownershipLog.extra?.attributedToAncestor, 1);

      // O1: dedicated structured skip log line when stack scope is absent.
      const skipLogs: Array<{ stage: string; msg: string; extra?: Record<string, unknown> }> = [];
      const nonStackCtx = {
        ...ctx,
        scope: { ...scope, stack: null, stackUnverifiedReason: "member check unavailable" },
      } as unknown as Ctx;
      const nonStackState = {
        findings: [
          {
            id: "F-top",
            expert: "correctness",
            severity: "follow-up",
            title: "Top PR helper issue",
            body: "Introduced in this PR in topPrHelper.",
            path: "src/shared.ts",
            line: 10,
          },
        ],
      } as unknown as State;
      await preExistingGateSubStage(
        nonStackCtx,
        {
          ...deps,
          log: (stage: string, msg: string, extra?: Record<string, unknown>) => {
            skipLogs.push({ stage, msg, extra });
          },
        } as unknown as Deps,
        {} as never,
        nonStackState,
      );
      const skipLog = skipLogs.find(
        (l) => l.stage === "stack-ownership" && l.msg === "skipped stack ownership attribution",
      );
      assert.ok(skipLog);
      assert.equal(skipLog.extra?.ran, false);
      assert.equal(skipLog.extra?.reason, "member check unavailable");
    } finally {
      await repo.cleanup();
    }
  });

  it("renders stack-aware pre-existing heading only when stackBase is true", () => {
    const sample: Finding[] = [
      {
        id: "F-1",
        expert: "correctness",
        severity: "follow-up",
        title: "Old issue",
        body: "Old issue body text here.",
        path: "src/shared.ts",
        line: 2,
        preExisting: true,
      },
    ];
    const nonStack = renderPreExistingSection(sample);
    assert.ok(nonStack.includes(`## ${PREEXISTING_HEADING}`));
    assert.ok(hasPreExistingSection(nonStack));

    const stack = renderPreExistingSection(sample, { stackBase: true });
    assert.ok(stack.includes(`## ${PREEXISTING_STACK_HEADING}`));
    assert.ok(stack.includes("unchanged before this stack"));
    assert.ok(hasPreExistingSection(stack));
  });

  it("renders Findings in earlier stack PRs in reconcileSummary, omits it when empty, and posts no inline comments for ancestor findings", async () => {
    const ancFinding: Finding = {
      id: "B-1",
      expert: "correctness",
      severity: "blocking",
      title: "Locale bug in ancestor helper",
      body: "Introduced in PR #101 when lowercasing user input.",
      path: "src/shared.ts",
      line: 6,
      stackOrigin: { kind: "ancestor", prNumber: 101, headRef: "feat/base" },
    };
    const ownFinding: Finding = {
      id: "F-1",
      expert: "correctness",
      severity: "follow-up",
      title: "Overflow in top PR helper",
      body: "Multiplication in topPrHelper can overflow safe integers.",
      path: "src/shared.ts",
      line: 10,
    };

    const summary = [
      "## TL;DR",
      "Found two issues.",
      "",
      "## Findings",
      "",
      "| ID | Tier | File : Line | Summary |",
      "| --- | --- | --- | --- |",
      "| B1 | Blocking | `src/shared.ts:6` | Locale bug |",
      "| F1 | Follow-up | `src/shared.ts:10` | Overflow |",
    ].join("\n");

    const rec = reconcileSummary(summary, [ancFinding, ownFinding], [], ["src/shared.ts"]);
    assert.ok(hasEarlierStackSection(rec.summary));
    assert.ok(rec.summary.includes(`## ${EARLIER_STACK_PRS_HEADING}`));
    assert.ok(rec.summary.includes("**PR #101**"));
    assert.ok(!rec.summary.includes("| B1 |"));
    assert.ok(rec.summary.includes("| F1 |"));
    // Ancestor finding must not be counted as folded.
    assert.equal(
      rec.report.canonicalFolded.some((e) => e.id === "B-1"),
      false,
    );

    // Non-stacked / zero ancestor findings omits the section completely.
    const nonStackRec = reconcileSummary(
      [
        "## Findings",
        "",
        "| ID | Tier | File : Line | Summary |",
        "| --- | --- | --- | --- |",
        "| F1 | Follow-up | `src/shared.ts:10` | Overflow |",
      ].join("\n"),
      [ownFinding],
      [],
      ["src/shared.ts"],
    );
    assert.equal(hasEarlierStackSection(nonStackRec.summary), false);
    assert.equal(renderEarlierStackSection([ownFinding]), "");

    // inlinesStage withholds ancestor-attributed findings so zero inline comments post for them.
    const postedComments: Array<{ path: string; line: number; body: string }> = [];
    const octokit = {
      rest: {
        pulls: {
          listReviewComments: async () => ({ data: [] }),
          createReviewComment: async (req: { path: string; line: number; body: string }) => {
            postedComments.push({ path: req.path, line: req.line, body: req.body });
            return { data: { id: 999 } };
          },
        },
        issues: {
          createComment: async () => ({ data: { id: 1 } }),
        },
      },
    };
    const state = {
      octokit,
      findings: [ancFinding, ownFinding],
      review: {
        summary: rec.summary,
        confidence: "medium" as const,
        inlineComments: [
          { path: "src/shared.ts", line: 6, body: "Ancestor inline", narratorId: "B1" },
          { path: "src/shared.ts", line: 10, body: "Own inline", narratorId: "F1" },
        ],
      },
    } as unknown as State;
    const ctx = {
      prOwner: "acme",
      prRepo: "widgets",
      prNumber: 102,
      prHeadSha: "3".repeat(40),
      reviewId: "rev-1",
    } as unknown as Ctx;
    const deps = {
      log: () => {},
      errlog: () => {},
    } as unknown as Deps;

    await inlinesStage(ctx, deps, {} as never, state);
    assert.equal(postedComments.length, 1);
    assert.equal(postedComments[0]!.line, 10);
  });

  it("gatePreExistingFindings uses stack-base reason wording when isStackBase is true", async () => {
    const text = "export function foo(a: number): number {\n  return a + 1;\n}\n";
    const res = await gatePreExistingFindings(
      [
        {
          id: "F-1",
          expert: "correctness",
          severity: "follow-up",
          title: "Pre-stack",
          body: "Unchanged before this stack.",
          path: "src/foo.ts",
          line: 2,
        },
      ],
      {
        readHead: async () => text,
        readBase: async () => text,
        baseLabel: "abc1234",
        isStackBase: true,
      },
    );
    assert.equal(res.demoted.length, 1);
    assert.equal(
      res.demoted[0]!.preExistingReason,
      "flagged code unchanged before this stack at stack base abc1234 (matched base line 1)",
    );
  });

  it("summaryStage appends Findings in earlier stack PRs without duplicating it", async () => {
    let postedSummary = "";
    const octokit = {
      rest: {
        issues: {
          createComment: async (req: { body: string }) => {
            postedSummary = req.body;
            return { data: { id: 10 } };
          },
        },
      },
    };
    const ancFinding: Finding = {
      id: "B-1",
      expert: "correctness",
      severity: "blocking",
      title: "Ancestor defect",
      body: "Introduced in PR #101.",
      path: "src/anc.ts",
      line: 2,
      stackOrigin: { kind: "ancestor", prNumber: 101 },
    };
    const state = {
      octokit,
      findings: [ancFinding],
      review: {
        summary: "## TL;DR\n\nSummary body.",
        confidence: "high" as const,
        inlineComments: [],
      },
    } as unknown as State;
    const ctx = {
      prOwner: "acme",
      prRepo: "widgets",
      prNumber: 102,
      prHeadSha: "3".repeat(40),
      reviewId: "rev-1",
      reviewNumber: 1,
    } as unknown as Ctx;
    const deps = {
      log: () => {},
      errlog: () => {},
    } as unknown as Deps;

    await summaryStage(ctx, deps, {} as never, state);
    assert.ok(postedSummary.includes(`## ${EARLIER_STACK_PRS_HEADING}`));
    assert.ok(postedSummary.includes("**PR #101**"));

    // O2: second pass over a summary that already carries the heading must
    // exercise hasEarlierStackSection's dedupe branch and never stack it.
    postedSummary = "";
    await summaryStage(ctx, deps, {} as never, state);
    const headingCount = postedSummary
      .split("\n")
      .filter((l) => l.trim() === `## ${EARLIER_STACK_PRS_HEADING}`).length;
    assert.equal(headingCount, 1);
  });
});
