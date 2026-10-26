// BOOP-363: lib/static_analysis.ts tests. The contract: the pass is
// classifier-free and budget-bounded, parses tsc/eslint/oxlint output
// into findings joined to state.findings, caps at 200, and is
// fail-soft — a missing toolchain or a tool crash is a silent no-op,
// never a run failure.
//
// node:test (not bun:test) — the runner's suite runs under
// `node --test --experimental-strip-types` in CI.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chunkFiles, detectToolchain, runStaticAnalysis } from "./static_analysis.ts";

describe("static_analysis", () => {
  // --- chunkFiles -------------------------------------------------------

  describe("chunkFiles", () => {
    it("returns one chunk when the list fits", () => {
      const files = ["a.ts", "b.ts", "c.ts"];
      const chunks = chunkFiles(files, 5);
      assert.equal(chunks.length, 1);
      assert.deepEqual(chunks[0], files);
    });

    it("splits into multiple chunks when the list exceeds the size", () => {
      const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
      const chunks = chunkFiles(files, 2);
      assert.equal(chunks.length, 3);
      assert.deepEqual(chunks[0], ["a.ts", "b.ts"]);
      assert.deepEqual(chunks[1], ["c.ts", "d.ts"]);
      assert.deepEqual(chunks[2], ["e.ts"]);
    });

    it("handles an empty list", () => {
      const chunks = chunkFiles([], 5);
      assert.equal(chunks.length, 0);
    });

    it("handles a list equal to the chunk size", () => {
      const files = ["a.ts", "b.ts"];
      const chunks = chunkFiles(files, 2);
      assert.equal(chunks.length, 1);
      assert.deepEqual(chunks[0], files);
    });
  });

  // --- detectToolchain --------------------------------------------------

  describe("detectToolchain", () => {
    it("returns false for every tool when execFile is not a function", async () => {
      const result = await detectToolchain("/work/repo", {} as never);
      assert.equal(result.tsc, false);
      assert.equal(result.eslint, false);
      assert.equal(result.oxlint, false);
    });

    it("returns false for every tool when nothing is installed", async () => {
      const execFile = async () => {
        throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
      };
      const result = await detectToolchain("/work/repo", execFile as never);
      assert.equal(result.tsc, false);
      assert.equal(result.eslint, false);
      assert.equal(result.oxlint, false);
    });

    it("probes the invocation shape (npx --no-install <tool> --version)", async () => {
      const calls: Array<{ cmd: string; args: string[] }> = [];
      const execFile = async (cmd: string, args: string[]) => {
        calls.push({ cmd, args });
        return { stdout: "v", stderr: "" };
      };
      await detectToolchain("/work/repo", execFile as never);
      assert.equal(calls.length, 3);
      for (const call of calls) {
        assert.equal(call.cmd, "npx");
        assert.equal(call.args[0], "--no-install");
        assert.equal(call.args[2], "--version");
      }
      assert.deepEqual(
        calls.map((c) => c.args[1]).sort(),
        ["eslint", "oxlint", "tsc"],
      );
    });
  });

  // --- runStaticAnalysis ------------------------------------------------

  describe("runStaticAnalysis", () => {
    const makeCtx = (overrides: Partial<{
      repoDir: string;
      changedPaths: readonly string[];
      scope: { changedFiles: string[] };
    }> = {}) => ({
      repoDir: overrides.repoDir ?? "/work/repo",
      changedPaths: overrides.changedPaths,
      scope: overrides.scope as { changedFiles: string[] } | undefined,
    } as never);

    const makeDeps = (execFileMock?: (cmd: string, args: string[], opts?: object) => object) => ({
      execFile: execFileMock as never,
      log: (...args: unknown[]) => { /* noop in test */ },
      paths: { repoDir: "/work/repo" },
    });

    const makeState = () => ({ findings: [] as never[] });

    it("returns ran=false when repoDir is empty", async () => {
      const ctx = makeCtx({ repoDir: "" });
      const deps = makeDeps();
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, false);
      assert.equal(result.findings, 0);
    });

    it("returns ran=false when no changed files", async () => {
      const ctx = makeCtx({ scope: { changedFiles: [] } });
      const deps = makeDeps();
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, false);
      assert.equal(result.findings, 0);
    });

    it("returns ran=false when execFile is not a function", async () => {
      const ctx = makeCtx({ scope: { changedFiles: ["a.ts"] } });
      const deps = { ...makeDeps(), execFile: undefined };
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, false);
      assert.equal(result.findings, 0);
    });

    it("returns ran=false when no toolchain is detected", async () => {
      const execFile = async (cmd: string) => {
        if (cmd === "npx") return { exitCode: 1 };
        return { exitCode: 0 };
      };
      const ctx = makeCtx({ scope: { changedFiles: ["a.ts"] } });
      const deps = makeDeps(execFile);
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, false);
    });

    it("toolchain present: findings parsed and joined to state.findings", async () => {
      const tscOutput =
        "/work/repo/src/foo.ts(10,5): error TS2345: Argument of type 'string' is not assignable to type 'number'.";
      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "tsc") {
          return { exitCode: 1, stdout: tscOutput, stderr: "" };
        }
        return { exitCode: 127 };
      };
      const ctx = makeCtx({ scope: { changedFiles: ["src/foo.ts"] } });
      const deps = makeDeps(execFile);
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, true);
      assert.equal(result.findings, 1);
      assert.equal(state.findings.length, 1);
      const finding = state.findings[0] as {
        id: string; expert: string; severity: string; title: string; path: string; line: number;
      };
      assert.equal(finding.expert, "static-analysis");
      assert.equal(finding.path, "/work/repo/src/foo.ts");
      assert.equal(finding.line, 10);
      assert.equal(finding.severity, "blocking");
    });

    it("tool exits non-zero: the rejected execFile still yields findings", async () => {
      // Production seam: promisify(execFile) resolves {stdout, stderr}
      // (no exitCode) on exit 0 and REJECTS with {code, stdout, stderr}
      // when the tool found problems. The rejection is the findings
      // payload — dropping it would empty the pass exactly when it
      // has something to say.
      const tscOutput =
        "src/foo.ts(4,1): error TS2322: Type 'string' is not assignable to type 'number'.";
      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { stdout: "", stderr: "" };
        if (cmd === "npx" && args[0] === "tsc") {
          throw Object.assign(new Error("exit 1"), { code: 1, stdout: tscOutput, stderr: "" });
        }
        throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
      };
      const ctx = makeCtx({ scope: { changedFiles: ["src/foo.ts"] } });
      const deps = makeDeps(execFile as never);
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, true);
      assert.equal(result.exits.tsc, 1);
      assert.equal(result.findings, 1);
      const finding = state.findings[0] as { path: string; line: number; severity: string };
      assert.equal(finding.path, "src/foo.ts");
      assert.equal(finding.line, 4);
      assert.equal(finding.severity, "blocking");
    });

    it("failure: fail-soft, not a run failure", async () => {
      // An execFile that throws (simulates a tool crash) must not
      // propagate — the pass must return a zero-finding report.
      const execFile = async () => { throw new Error("tool crashed"); };
      const ctx = makeCtx({ scope: { changedFiles: ["a.ts"] } });
      const deps = makeDeps(execFile);
      const deps2 = {
        ...deps,
        execFile: execFile as never,
      };
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps2, state);
      assert.equal(result.ran, false);
      assert.equal(result.findings, 0);
    });

    it("budget cap: caps findings at MAX_FINDINGS (200)", async () => {
      // Synthesise many findings and verify the cap is respected.
      // We test the internal cap path by providing output that would
      // produce more than 200 findings.
      const manyFindings = Array.from({ length: 250 }, (_, i) =>
        `src/file${i}.ts(${i + 1},1): error TS2345: msg ${i}`
      ).join("\n");

      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "tsc") {
          return { exitCode: 1, stdout: manyFindings, stderr: "" };
        }
        return { exitCode: 127 };
      };

      const files = Array.from({ length: 250 }, (_, i) => `src/file${i}.ts`);
      const ctx = makeCtx({ scope: { changedFiles: files } });
      const deps = makeDeps(execFile as never);
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, true);
      assert.equal(result.findings, 200);
      assert.equal(state.findings.length, 200);
    });

    it("parses eslint compact format", async () => {
      // Real `eslint --format compact` shape: one line per finding, the
      // rule in trailing parens, then a summary line the parser ignores.
      const eslintOutput =
        "/work/repo/src/bar.ts: line 10, col 5, Error - Argument of type 'string' is not assignable to type 'number' (@typescript-eslint/assignable)\n" +
        "\n1 problem";

      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "eslint") {
          return { exitCode: 1, stdout: eslintOutput, stderr: "" };
        }
        if (cmd === "npx") return { exitCode: 0 }; // npx available
        return { exitCode: 127 };
      };

      const ctx = makeCtx({ scope: { changedFiles: ["src/bar.ts"] } });
      const deps = makeDeps(execFile as never);
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, true);
      assert.equal(result.findings, 1);
      const finding = state.findings[0] as { path: string; line: number };
      assert.equal(finding.path, "/work/repo/src/bar.ts");
      assert.equal(finding.line, 10);
    });

    it("parses oxlint JSON format", async () => {
      const oxlintOutput = JSON.stringify([
        {
          file: "src/baz.ts",
          line: 12,
          column: 3,
          severity: "error",
          message: "Unexpected any value in conditional. An explicit comparison is required.",
          rule: "no-unsafe-condition",
        },
      ]);

      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "oxlint") {
          return { exitCode: 1, stdout: oxlintOutput, stderr: "" };
        }
        if (cmd === "npx") return { exitCode: 0 };
        return { exitCode: 127 };
      };

      const ctx = makeCtx({ scope: { changedFiles: ["src/baz.ts"] } });
      const deps = makeDeps(execFile as never);
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, true);
      assert.equal(result.findings, 1);
      const finding = state.findings[0] as { path: string; line: number };
      assert.equal(finding.path, "src/baz.ts");
      assert.equal(finding.line, 12);
    });

    it("oxlint falls back to eslint compact-style text when JSON parse fails", async () => {
      const plainOutput =
        "/work/repo/src/qux.ts: line 5, col 1, Error - Unexpected any value in conditional. (no-unsafe-condition)";

      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "oxlint") {
          return { exitCode: 1, stdout: plainOutput, stderr: "" };
        }
        if (cmd === "npx") return { exitCode: 0 };
        return { exitCode: 127 };
      };

      const ctx = makeCtx({ scope: { changedFiles: ["src/qux.ts"] } });
      const deps = makeDeps(execFile as never);
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, true);
      assert.equal(result.findings, 1);
    });
  });
});
