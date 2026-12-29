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
import { evaluateReviewVerdict } from "./review_verdict.ts";
import { fakeCtx, recordingDeps } from "./workflow_test_helpers.ts";
import type { Ctx, Deps, State } from "../types.ts";
import { compareCodeUnit } from "./strings.ts";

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
        calls.map((c) => c.args[1]).sort(compareCodeUnit),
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

    // A repo with no tsconfig anywhere and installed root node_modules:
    // every tsconfig probe is ENOENT so discovery completes cleanly, and
    // stat confirms `/work/repo/node_modules` exists so tsc is eligible.
    const noTsconfig = {
      readFile: async () => {
        throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      },
      stat: async (p: string) => {
        if (p === "/work/repo/node_modules") return { mtimeMs: 0, size: 0 };
        throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      },
    };

    const makeDeps = (
      execFileMock?: (cmd: string, args: string[], opts?: object) => object,
      opts: { paths?: Record<string, string>; fs?: unknown } = {},
    ) => ({
      execFile: execFileMock as never,
      log: (...args: unknown[]) => { /* noop in test */ },
      paths: opts.paths ?? { repoDir: "/work/repo" },
      fs: (opts.fs ?? noTsconfig) as never,
    });

    const makeState = (seed?: unknown[]) =>
      ({ findings: seed ?? [] }) as never;

    it("returns ran=false when repoDir is empty", async () => {
      // Changed files ARE present, BOTH repoDir sources are stripped,
      // and the execFile mock is a working one (detection would
      // succeed and the tsc run would produce a finding). If the
      // repoDir guard were deleted, the pass would run against an
      // empty cwd and return ran:true with a finding — this test
      // would fail. The guard is load-bearing here.
      const tscOutput = "src/foo.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.";
      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "tsc") {
          return { exitCode: 1, stdout: tscOutput, stderr: "" };
        }
        return { exitCode: 127 };
      };
      const ctx = makeCtx({ repoDir: "", scope: { changedFiles: ["src/foo.ts"] } });
      const deps = makeDeps(execFile, { paths: {} });
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, false);
      assert.equal(result.emitted, 0);
      assert.deepEqual(state.findings, []);
    });

    it("returns ran=false when no changed files", async () => {
      const ctx = makeCtx({ scope: { changedFiles: [] } });
      const deps = makeDeps();
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, false);
      assert.equal(result.emitted, 0);
    });

    it("returns ran=false when execFile is not a function", async () => {
      const ctx = makeCtx({ scope: { changedFiles: ["a.ts"] } });
      const deps = { ...makeDeps(), execFile: undefined };
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, false);
      assert.equal(result.emitted, 0);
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
      const upstream = {
        id: "expert-1",
        expert: "silent-fallbacks",
        severity: "optional",
        title: "upstream finding",
        body: "from an earlier lens",
      };
      const state = makeState([upstream]);
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, true);
      // Append, not replace: the upstream finding must survive.
      assert.equal(state.findings.length, 2);
      assert.equal((state.findings[0] as { id: string }).id, "expert-1");
      assert.equal(result.emitted, 1);
      const finding = state.findings[1] as {
        id: string; expert: string; severity: string; title: string; path: string; line: number;
      };
      assert.equal(finding.expert, "static-analysis");
      assert.equal(finding.path, "src/foo.ts");
      assert.equal(finding.line, 10);
      assert.equal(finding.severity, "blocking");
    });

    it("a marker-dense 1 MB tsc line does not stall the pass", { timeout: 30_000 }, async () => {
      // A hostile line is this repo's own code compiled, so it can be
      // arbitrarily long. The leading `x` matters: the scanner skips a
      // `(` at index 0 by construction, and the review round caught the
      // first fixture sitting exactly there, exercising nothing. 500k
      // unterminated parens on one line must not stall the next line's
      // real diagnostic. The old regex measured linear at 1 MB on five
      // shapes, so this pins bounded work and correctness rather than
      // detecting a revert — see the PR reply.
      const tscOutput =
        "x" +
        "(".repeat(500_000) +
        "\n" +
        "src/foo.ts(10,5): error TS2345: Argument of type 'string' is not assignable to type 'number'.";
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
      const start = process.hrtime.bigint();
      const result = await runStaticAnalysis(ctx, deps, state);
      const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
      assert.equal(result.emitted, 1);
      assert.ok(elapsedMs < 2_000, `pass took ${elapsedMs.toFixed(0)}ms`);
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
      assert.equal(result.emitted, 1);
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
      assert.equal(result.emitted, 0);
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
      assert.equal(result.emitted, 200);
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
      assert.equal(result.emitted, 1);
      const finding = state.findings[0] as { path: string; line: number };
      // The compact fixture reports an absolute path; findings carry
      // the repo-relative form the diff anchors use.
      assert.equal(finding.path, "src/bar.ts");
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
      assert.equal(result.emitted, 1);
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
      assert.equal(result.emitted, 1);
    });

    it("parses the current oxlint 1.89 wrapper shape (diagnostics + label spans)", async () => {
      // Captured from oxlint 1.89: the top-level object carries a
      // diagnostics array; the position lives in labels[0].span and
      // the rule arrives as plugin(rule) with the severity worded
      // "warning". A regression in any of these branches would
      // silently emit zero oxlint findings on current repos.
      const oxlintOutput = JSON.stringify({
        diagnostics: [
          {
            message: "Function 'f' is declared but never used.",
            code: "eslint(no-unused-vars)",
            severity: "warning",
            url: "https://oxc.rs/docs/guide/usage/linter/rules/eslint/no-unused-vars.html",
            help: "Consider removing this declaration.",
            filename: "src/unused.ts",
            labels: [
              { label: "'f' is declared here", span: { offset: 9, length: 1, line: 1, column: 10 } },
            ],
          },
        ],
        number_of_files: 1,
        number_of_rules: 96,
      });

      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "oxlint") {
          return { exitCode: 1, stdout: oxlintOutput, stderr: "" };
        }
        if (cmd === "npx") return { exitCode: 0 };
        return { exitCode: 127 };
      };

      const ctx = makeCtx({ scope: { changedFiles: ["src/unused.ts"] } });
      const deps = makeDeps(execFile as never);
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, true);
      assert.equal(result.emitted, 1);
      const finding = state.findings[0] as {
        path: string; line: number; severity: string; title: string;
      };
      assert.equal(finding.path, "src/unused.ts");
      assert.equal(finding.line, 1);
      assert.equal(finding.severity, "optional");
      assert.match(finding.title, /no-unused-vars/);
      assert.doesNotMatch(finding.title, /eslint\(/);
    });

    it("eslint Warning parses as optional", async () => {
      const eslintOutput =
        "src/warn.ts: line 2, col 3, Warning - Prefer const over let for never-reassigned variables (prefer-const)";

      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "eslint") {
          return { exitCode: 0, stdout: eslintOutput, stderr: "" };
        }
        if (cmd === "npx") return { exitCode: 0 };
        return { exitCode: 127 };
      };

      const ctx = makeCtx({ scope: { changedFiles: ["src/warn.ts"] } });
      const deps = makeDeps(execFile as never);
      const state = makeState();
      await runStaticAnalysis(ctx, deps, state);
      const finding = state.findings[0] as { severity: string };
      assert.equal(finding.severity, "optional");
    });

    it("falls back to ctx.changedPaths when the scope has none", async () => {
      const tscOutput =
        "src/legacy.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.";
      let sawTscWithFile = false;
      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "tsc") {
          sawTscWithFile = args.includes("src/legacy.ts");
          return { exitCode: 1, stdout: tscOutput, stderr: "" };
        }
        return { exitCode: 127 };
      };

      const ctx = makeCtx({ changedPaths: ["src/legacy.ts"] });
      const deps = makeDeps(execFile as never);
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, true);
      assert.equal(sawTscWithFile, true);
      assert.equal(result.emitted, 1);
    });

    it("a tool that crashes mid-run drops its slot and its partial output", async () => {
      // Detection probes succeed; the invocation then dies with a
      // rejection that carries no numeric exit code — a crash or a
      // timeout kill, not a linter verdict. The rejection DOES carry
      // parseable partial output on both streams, so this test fails
      // if runExec ever lets a killed run's streams through: the tsc
      // line below would parse into one blocking finding.
      const partialTsc =
        "src/foo.ts(9,1): error TS2322: Type 'string' is not assignable to type 'number'.";
      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        throw Object.assign(new Error("killed after partial output"), {
          code: "ETIMEDOUT",
          stdout: partialTsc,
          stderr: "src/bar.ts(3,1): error TS2345: partial stderr line",
        });
      };
      const ctx = makeCtx({ scope: { changedFiles: ["src/foo.ts", "src/bar.ts"] } });
      const deps = makeDeps(execFile as never);
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, true);
      assert.equal(result.emitted, 0);
      assert.equal(result.exits.tsc, 1);
      assert.deepEqual(state.findings, []);
    });

    it("tsconfig discovery failure skips tsc instead of using the file-args form", async () => {
      // readFile fails with EACCES, not ENOENT: discovery cannot tell
      // whether these files have a config. Running the bare file-args
      // form would ignore tsconfig.json and can report false blocking
      // errors, so tsc must not run at all — its slot is absent from
      // the exits map and no tsc finding is emitted. eslint still runs.
      const logs: string[] = [];
      const fs = {
        readFile: async () => {
          throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        },
      };
      const tscCalls: string[][] = [];
      const eslintCalls: string[][] = [];
      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "tsc") {
          tscCalls.push(args);
          return {
            exitCode: 1,
            stdout: "src/foo.ts(1,1): error TS2307: Cannot find module '@app/core'.",
            stderr: "",
          };
        }
        if (cmd === "npx" && args[0] === "eslint") {
          eslintCalls.push(args);
          return {
            exitCode: 1,
            stdout: "src/foo.ts: line 2, col 3, Error - Unexpected var, use let or const instead (no-var)",
            stderr: "",
          };
        }
        return { exitCode: 127 };
      };
      const ctx = makeCtx({ scope: { changedFiles: ["src/foo.ts"] } });
      const deps = {
        ...makeDeps(execFile as never, { fs }),
        log: (...args: unknown[]) => { logs.push(String(args[1])); },
      };
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps as never, state);

      assert.equal(tscCalls.length, 0, "tsc must not run on a failed discovery");
      assert.equal(result.exits.tsc, undefined);
      // Only the UNVERIFIABLE tool is withheld: lint must still run,
      // and its finding must still reach the review. Without this a
      // regression that skipped everything after a discovery failure
      // would keep the tsc assertions above green.
      assert.equal(eslintCalls.length, 1, "eslint must still run");
      assert.equal(result.exits.eslint, 1);
      assert.equal(result.emitted, 1);
      const finding = state.findings[0] as { expert: string; path: string; line: number };
      assert.equal(finding.expert, "static-analysis");
      assert.equal(finding.path, "src/foo.ts");
      assert.equal(finding.line, 2);
      assert.ok(
        logs.includes("tsconfig discovery failed; skipping tsc"),
        `expected the skip to be logged, got: ${JSON.stringify(logs)}`,
      );
    });

    it("two tools with findings: both join and the cap trims round-robin", async () => {
      // 250 tsc findings + 4 eslint findings against a 200 cap. A
      // first-come cap would fill on tsc and evict every eslint
      // finding; round-robin keeps eslint's four and trims tsc to
      // 196.
      const manyTsc = Array.from({ length: 250 }, (_, i) =>
        `src/t${i}.ts(${i + 1},1): error TS2345: msg ${i}`
      ).join("\n");
      const eslintLines = [1, 2, 3, 4]
        .map((l) => `src/e.ts: line ${l}, col 1, Error - msg ${l} (no-var)`)
        .join("\n");

      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "tsc") {
          return { exitCode: 1, stdout: manyTsc, stderr: "" };
        }
        if (cmd === "npx" && args[0] === "eslint") {
          // Only the chunk that actually contains src/e.ts reports
          // findings; the other chunks are clean, the way real
          // per-chunk output works.
          if (args.includes("src/e.ts")) {
            return { exitCode: 1, stdout: eslintLines, stderr: "" };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 127 };
      };

      // src/e.ts leads the changed list, so the failing eslint chunk
      // is the FIRST chunk and the later chunks are clean — under
      // last-write-wins the exits map would report eslint as 0, and
      // only worst-exit-wins keeps the 1 this test asserts.
      const files = [
        "src/e.ts",
        ...Array.from({ length: 250 }, (_, i) => `src/t${i}.ts`),
      ];
      const ctx = makeCtx({ scope: { changedFiles: files } });
      const deps = makeDeps(execFile as never);
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);
      assert.equal(result.ran, true);
      assert.equal(result.emitted, 200);
      assert.equal(result.exits.tsc, 1);
      assert.equal(result.exits.eslint, 1);
      const findings = state.findings as Array<{ path: string }>;
      const eslintKept = findings.filter((f) => f.path === "src/e.ts").length;
      assert.equal(eslintKept, 4);
      assert.equal(findings.length - eslintKept, 196);
    });

    it("project-aware tsc: one -p run per nearest tsconfig, findings scoped to the diff", async () => {
      // packages/a has a tsconfig and BOTH x.ts and y.ts live in its
      // src/ — the second file must inherit the first file's walk and
      // land in the same project run, not in a memoized null. packages/b
      // has no tsconfig, so its file falls back to the bare file-args
      // form. The project run's output also carries a pre-existing
      // error on an unchanged file, which the changed-set filter drops.
      const fs = {
        readFile: async (p: string) => {
          if (p === "/work/repo/packages/a/tsconfig.json") return "{}";
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        stat: async (p: string) => {
          if (p === "/work/repo/node_modules") return { mtimeMs: 0, size: 0 };
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      };
      const projectOutput = [
        "src/x.ts(2,1): error TS2322: Type 'string' is not assignable to type 'number'.",
        "src/y.ts(5,1): error TS2339: Property 'q' does not exist on type 'Registry'.",
        "src/other.ts(9,1): error TS2345: pre-existing error on an unchanged file",
      ].join("\n");
      const tscCalls: Array<{ args: string[]; cwd?: string }> = [];
      const execFile = async (cmd: string, args: string[], opts?: object) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "tsc") {
          tscCalls.push({ args, cwd: (opts as { cwd?: string } | undefined)?.cwd });
          if (args.includes("-p")) return { exitCode: 2, stdout: projectOutput, stderr: "" };
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 127 };
      };

      const ctx = makeCtx({
        scope: {
          changedFiles: ["packages/a/src/x.ts", "packages/a/src/y.ts", "packages/b/src/y.ts"],
        },
      });
      const deps = makeDeps(execFile as never, { fs });
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);

      assert.equal(result.ran, true);
      assert.equal(tscCalls.length, 2);
      const projectCall = tscCalls.find((c) => c.args.includes("-p")) as {
        args: string[]; cwd?: string;
      };
      const fallbackCall = tscCalls.find((c) => !c.args.includes("-p")) as {
        args: string[]; cwd?: string;
      };
      assert.equal(projectCall.cwd, "/work/repo/packages/a");
      assert.deepEqual(projectCall.args.slice(0, 5), ["tsc", "--noEmit", "--pretty", "false", "-p"]);
      assert.equal(fallbackCall.cwd, "/work/repo");
      // The same-directory file must be in the PROJECT run's group —
      // if it leaks to the file-args fallback, the memo cached a raw
      // probe result instead of the resolved nearest config.
      assert.ok(fallbackCall.args.includes("packages/b/src/y.ts"));
      assert.ok(!fallbackCall.args.includes("packages/a/src/y.ts"));

      assert.equal(result.emitted, 2);
      const findings = state.findings as Array<{ path: string; line: number; severity: string }>;
      // The project run reports paths relative to its config dir;
      // findings carry the repo-relative path the diff anchors use.
      assert.equal(findings[0].path, "packages/a/src/x.ts");
      assert.equal(findings[0].line, 2);
      assert.equal(findings[0].severity, "blocking");
      assert.equal(findings[1].path, "packages/a/src/y.ts");
      // The pre-existing error on the unchanged file was dropped.
      assert.ok(!findings.some((f) => f.path === "packages/a/src/other.ts"));
    });

    it("no tsconfig anywhere: tsc keeps the bare file-args form", async () => {
      const fs = {
        readFile: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        stat: async (p: string) => {
          if (p === "/work/repo/node_modules") return { mtimeMs: 0, size: 0 };
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      };
      const tscCalls: Array<{ args: string[]; cwd?: string }> = [];
      const execFile = async (cmd: string, args: string[], opts?: object) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "tsc") {
          tscCalls.push({ args, cwd: (opts as { cwd?: string } | undefined)?.cwd });
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 127 };
      };

      const ctx = makeCtx({ scope: { changedFiles: ["src/plain.ts"] } });
      const deps = makeDeps(execFile as never, { fs });
      const state = makeState();
      await runStaticAnalysis(ctx, deps, state);

      assert.equal(tscCalls.length, 1);
      assert.equal(tscCalls[0].cwd, "/work/repo");
      assert.ok(tscCalls[0].args.includes("src/plain.ts"));
      assert.ok(!tscCalls[0].args.includes("-p"));
    });

    it("missing node_modules skips tsc cleanly and keeps code-correctness met (#1512)", async () => {
      const logs: string[] = [];
      const fs = {
        readFile: async (p: string) => {
          if (p === "/work/repo/apps/web-tenant/tsconfig.json") return "{}";
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        stat: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      };
      const tscCalls: string[][] = [];
      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install" && args[1] === "tsc") return { exitCode: 0 };
        if (args[0] === "--no-install") return { exitCode: 1 };
        if (cmd === "npx" && args[0] === "tsc") {
          tscCalls.push(args);
          return {
            exitCode: 2,
            stdout:
              "src/page.tsx(1,1): error TS2307: Cannot find module 'react' or its corresponding type declarations.",
            stderr: "",
          };
        }
        return { exitCode: 127 };
      };

      const ctx = makeCtx({
        scope: { changedFiles: ["apps/web-tenant/src/page.tsx", "scripts/check.ts"] },
      });
      const deps = {
        ...makeDeps(execFile as never, { fs }),
        log: (...args: unknown[]) => {
          logs.push(String(args[1]));
        },
      };
      const state: State = { passed: [], findings: [] };
      const result = await runStaticAnalysis(ctx, deps as never, state);

      assert.equal(tscCalls.length, 0, "tsc must not run without node_modules");
      assert.equal(result.ran, false);
      assert.equal(result.exits.tsc, undefined);
      assert.equal(result.emitted, 0);
      assert.deepEqual(result.skipped, ["tsc: node_modules not installed"]);
      assert.deepEqual(state.findings, []);
      assert.ok(
        logs.includes("node_modules not installed; skipping tsc"),
        `expected skip log, got: ${JSON.stringify(logs)}`,
      );

      const verdict = await evaluateReviewVerdict(
        { ...fakeCtx, prTitle: "Update tenant dashboard" } as Ctx,
        recordingDeps() as unknown as Deps,
        state,
      );
      assert.equal(verdict.outcome, "met");
      assert.equal(verdict.codeCorrectness.met, true);
    });

    it("empty node_modules directory skips tsc cleanly (#1512)", async () => {
      const fs = {
        readFile: async (p: string) => {
          if (p === "/work/repo/tsconfig.json") return "{}";
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        stat: async (p: string) => {
          if (p === "/work/repo/node_modules") {
            return { mtimeMs: 0, size: 0, isDirectory: () => true };
          }
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        readdir: async () => [],
      };
      const tscCalls: string[][] = [];
      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install" && args[1] === "tsc") return { exitCode: 0 };
        if (args[0] === "--no-install") return { exitCode: 1 };
        if (cmd === "npx" && args[0] === "tsc") {
          tscCalls.push(args);
          return { exitCode: 2, stdout: "", stderr: "" };
        }
        return { exitCode: 127 };
      };

      const ctx = makeCtx({ scope: { changedFiles: ["src/app.tsx"] } });
      const deps = makeDeps(execFile as never, { fs });
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);

      assert.equal(tscCalls.length, 0);
      assert.equal(result.ran, false);
      assert.equal(result.emitted, 0);
      assert.deepEqual(result.skipped, ["tsc: node_modules not installed"]);
    });

    it("node_modules check failure skips tsc while letting eslint run (#1512)", async () => {
      const logs: string[] = [];
      const fs = {
        readFile: async (p: string) => {
          if (p === "/work/repo/tsconfig.json") return "{}";
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        stat: async () => {
          throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        },
      };
      const tscCalls: string[][] = [];
      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install") return { exitCode: 0 };
        if (cmd === "npx" && args[0] === "tsc") {
          tscCalls.push(args);
          return { exitCode: 1, stdout: "", stderr: "" };
        }
        if (cmd === "npx" && args[0] === "eslint") {
          return {
            exitCode: 1,
            stdout: "src/foo.ts: line 3, col 1, Error - Unexpected var (no-var)",
            stderr: "",
          };
        }
        return { exitCode: 127 };
      };

      const ctx = makeCtx({ scope: { changedFiles: ["src/foo.ts"] } });
      const deps = {
        ...makeDeps(execFile as never, { fs }),
        log: (...args: unknown[]) => {
          logs.push(String(args[1]));
        },
      };
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps as never, state);

      assert.equal(tscCalls.length, 0);
      assert.equal(result.ran, true);
      assert.equal(result.exits.tsc, undefined);
      assert.equal(result.exits.eslint, 1);
      assert.equal(result.emitted, 1);
      assert.deepEqual(result.skipped, ["tsc: node_modules check failed"]);
      assert.ok(logs.includes("node_modules check failed; skipping tsc"));
    });

    it("monorepo with package-local node_modules runs tsc only where installed (#1512)", async () => {
      const fs = {
        readFile: async (p: string) => {
          if (
            p === "/work/repo/packages/a/tsconfig.json" ||
            p === "/work/repo/packages/b/tsconfig.json"
          ) {
            return "{}";
          }
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        stat: async (p: string) => {
          if (p === "/work/repo/packages/a/node_modules") return { mtimeMs: 0, size: 0 };
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      };
      const tscCwds: string[] = [];
      const execFile = async (cmd: string, args: string[], opts?: object) => {
        if (args[0] === "--no-install" && args[1] === "tsc") return { exitCode: 0 };
        if (args[0] === "--no-install") return { exitCode: 1 };
        if (cmd === "npx" && args[0] === "tsc") {
          const cwd = (opts as { cwd?: string } | undefined)?.cwd ?? "";
          tscCwds.push(cwd);
          return {
            exitCode: 2,
            stdout: "src/x.ts(4,1): error TS2322: Type 'string' is not assignable to type 'number'.",
            stderr: "",
          };
        }
        return { exitCode: 127 };
      };

      const ctx = makeCtx({
        scope: { changedFiles: ["packages/a/src/x.ts", "packages/b/src/y.tsx"] },
      });
      const deps = makeDeps(execFile as never, { fs });
      const state = makeState();
      const result = await runStaticAnalysis(ctx, deps, state);

      assert.deepEqual(tscCwds, ["/work/repo/packages/a"]);
      assert.equal(result.ran, true);
      assert.equal(result.emitted, 1);
      assert.deepEqual(result.skipped, ["tsc: node_modules not installed"]);
      const findings = state.findings as Array<{ path: string }>;
      assert.equal(findings[0].path, "packages/a/src/x.ts");
    });

    it("missing-external-dependency TS2307 + TS7026 cascade is filtered and does not fail code-correctness (#1512)", async () => {
      const logs: string[] = [];
      const fs = {
        readFile: async (p: string) => {
          if (p === "/work/repo/apps/web-tenant/tsconfig.json") return "{}";
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        stat: async (p: string) => {
          // Root node_modules exists (partial workspace), so tsc runs,
          // but web-tenant packages (`react`, `next/link`, `@boop/ui`)
          // are missing.
          if (p === "/work/repo/node_modules") return { mtimeMs: 0, size: 0 };
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      };
      const tscOutput = [
        "src/page.tsx(1,22): error TS2307: Cannot find module 'react' or its corresponding type declarations.",
        "src/page.tsx(2,18): error TS2307: Cannot find module 'next/link' or its corresponding type declarations.",
        "src/page.tsx(3,24): error TS2307: Cannot find module '@boop/ui' or its corresponding type declarations.",
        "src/page.tsx(4,1): error TS2792: Cannot find module 'lucide-react'. Did you mean to set the 'moduleResolution' option to 'nodenext', or to add aliases to the 'paths' option?",
        "src/page.tsx(5,1): error TS2688: Cannot find type definition file for 'react'.",
        "src/page.tsx(12,10): error TS7026: JSX element implicitly has type 'any' because no interface 'JSX.IntrinsicElements' exists.",
        "src/page.tsx(12,10): error TS2875: This JSX tag requires the module path 'react/jsx-runtime' to exist, but none could be found.",
        "src/page.tsx(14,20): error TS7006: Parameter 'e' implicitly has an 'any' type.",
        "src/page.tsx(15,12): error TS7031: Binding element 'value' implicitly has an 'any' type.",
        "src/page.tsx(18,8): error TS2741: Property 'children' is missing in type '{}' but required in type '{ children: ReactNode; }'.",
        "src/page.tsx(20,10): error TS2503: Cannot find namespace 'JSX'.",
        "src/page.tsx(21,10): error TS2304: Cannot find name 'React'.",
        "src/page.tsx(22,8): error TS2786: 'Link' cannot be used as a JSX component.",
      ].join("\n");

      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install" && args[1] === "tsc") return { exitCode: 0 };
        if (args[0] === "--no-install") return { exitCode: 1 };
        if (cmd === "npx" && args[0] === "tsc") {
          return { exitCode: 2, stdout: tscOutput, stderr: "" };
        }
        return { exitCode: 127 };
      };

      const ctx = makeCtx({
        scope: { changedFiles: ["apps/web-tenant/src/page.tsx"] },
      });
      const deps = {
        ...makeDeps(execFile as never, { fs }),
        log: (...args: unknown[]) => {
          logs.push(String(args[1]));
        },
      };
      const state: State = { passed: [], findings: [] };
      const result = await runStaticAnalysis(ctx, deps as never, state);

      assert.equal(result.ran, true);
      assert.equal(result.emitted, 0);
      assert.equal(result.filtered, 13);
      assert.deepEqual(state.findings, []);
      assert.ok(logs.includes("filtered missing-dependency tsc diagnostics"));
      assert.ok(
        !logs.includes("tool exited non-zero but no findings parsed from its output"),
        "filtered diagnostics must not trigger unrecognized-format warning",
      );

      const verdict = await evaluateReviewVerdict(
        { ...fakeCtx, prTitle: "Update tenant page" } as Ctx,
        recordingDeps() as unknown as Deps,
        state,
      );
      assert.equal(verdict.outcome, "met");
      assert.equal(verdict.codeCorrectness.met, true);
    });

    it("genuine TS2322, relative TS2307, alias TS2307, and non-cascade TS7006 still fail code-correctness (#1512)", async () => {
      const fs = {
        readFile: async (p: string) => {
          if (p === "/work/repo/tsconfig.json") return "{}";
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        stat: async (p: string) => {
          if (p === "/work/repo/node_modules") return { mtimeMs: 0, size: 0 };
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      };
      const tscOutput = [
        // Mixed file: one missing external module + two genuine errors.
        "src/component.tsx(1,22): error TS2307: Cannot find module 'react' or its corresponding type declarations.",
        "src/component.tsx(2,20): error TS2307: Cannot find module './does-not-exist' or its corresponding type declarations.",
        "src/component.tsx(3,20): error TS2307: Cannot find module '@/components/Missing' or its corresponding type declarations.",
        "src/component.tsx(10,7): error TS2322: Type 'string' is not assignable to type 'number'.",
        // Clean-deps file: TS7006 and TS2741 are genuine errors here, not cascades.
        "src/math.ts(4,12): error TS7006: Parameter 'x' implicitly has an 'any' type.",
        "src/math.ts(8,5): error TS2741: Property 'children' is missing in type '{}' but required in type 'TreeNode'.",
      ].join("\n");

      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install" && args[1] === "tsc") return { exitCode: 0 };
        if (args[0] === "--no-install") return { exitCode: 1 };
        if (cmd === "npx" && args[0] === "tsc") {
          return { exitCode: 2, stdout: tscOutput, stderr: "" };
        }
        return { exitCode: 127 };
      };

      const ctx = makeCtx({
        scope: { changedFiles: ["src/component.tsx", "src/math.ts"] },
      });
      const deps = makeDeps(execFile as never, { fs });
      const state: State = { passed: [], findings: [] };
      const result = await runStaticAnalysis(ctx, deps, state);

      assert.equal(result.ran, true);
      assert.equal(result.filtered, 1);
      assert.equal(result.emitted, 5);
      const ids = (state.findings ?? []).map((f) => f.id);
      assert.deepEqual(ids, [
        "static-tsc-src/component.tsx:2:2307",
        "static-tsc-src/component.tsx:3:2307",
        "static-tsc-src/component.tsx:10:2322",
        "static-tsc-src/math.ts:4:7006",
        "static-tsc-src/math.ts:8:2741",
      ]);

      const verdict = await evaluateReviewVerdict(
        { ...fakeCtx, prTitle: "Add component and math helper" } as Ctx,
        recordingDeps() as unknown as Deps,
        state,
      );
      assert.equal(verdict.outcome, "not_met");
      assert.equal(verdict.codeCorrectness.met, false);
    });

    it("absent workspace package @boop/ui filters TS2307 and keeps code-correctness met (#1512)", async () => {
      const fs = {
        readFile: async (p: string) => {
          if (p === "/work/repo/apps/web-tenant/tsconfig.json") return "{}";
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        stat: async (p: string) => {
          // Root node_modules exists, but @boop/ui is not installed/linked.
          if (p === "/work/repo/node_modules") return { mtimeMs: 0, size: 0 };
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      };
      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install" && args[1] === "tsc") return { exitCode: 0 };
        if (args[0] === "--no-install") return { exitCode: 1 };
        if (cmd === "npx" && args[0] === "tsc") {
          return {
            exitCode: 2,
            stdout:
              "src/page.tsx(1,24): error TS2307: Cannot find module '@boop/ui' or its corresponding type declarations.",
            stderr: "",
          };
        }
        return { exitCode: 127 };
      };

      const ctx = makeCtx({
        scope: { changedFiles: ["apps/web-tenant/src/page.tsx"] },
      });
      const deps = makeDeps(execFile as never, { fs });
      const state: State = { passed: [], findings: [] };
      const result = await runStaticAnalysis(ctx, deps, state);

      assert.equal(result.ran, true);
      assert.equal(result.filtered, 1);
      assert.equal(result.emitted, 0);
      assert.deepEqual(state.findings, []);

      const verdict = await evaluateReviewVerdict(
        { ...fakeCtx, prTitle: "Use @boop/ui" } as Ctx,
        recordingDeps() as unknown as Deps,
        state,
      );
      assert.equal(verdict.outcome, "met");
      assert.equal(verdict.codeCorrectness.met, true);
    });

    it("installed workspace package @boop/ui keeps broken subpath TS2307 and fails code-correctness (#1512)", async () => {
      const fs = {
        readFile: async (p: string) => {
          if (p === "/work/repo/apps/web-tenant/tsconfig.json") return "{}";
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        stat: async (p: string) => {
          if (
            p === "/work/repo/apps/web-tenant/node_modules" ||
            p === "/work/repo/apps/web-tenant/node_modules/@boop/ui"
          ) {
            return { mtimeMs: 0, size: 0 };
          }
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      };
      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install" && args[1] === "tsc") return { exitCode: 0 };
        if (args[0] === "--no-install") return { exitCode: 1 };
        if (cmd === "npx" && args[0] === "tsc") {
          return {
            exitCode: 2,
            stdout:
              "src/page.tsx(2,24): error TS2307: Cannot find module '@boop/ui/deleted-component' or its corresponding type declarations.",
            stderr: "",
          };
        }
        return { exitCode: 127 };
      };

      const ctx = makeCtx({
        scope: { changedFiles: ["apps/web-tenant/src/page.tsx"] },
      });
      const deps = makeDeps(execFile as never, { fs });
      const state: State = { passed: [], findings: [] };
      const result = await runStaticAnalysis(ctx, deps, state);

      assert.equal(result.ran, true);
      assert.equal(result.filtered, undefined);
      assert.equal(result.emitted, 1);
      assert.equal(
        state.findings?.[0]?.id,
        "static-tsc-apps/web-tenant/src/page.tsx:2:2307",
      );

      const verdict = await evaluateReviewVerdict(
        { ...fakeCtx, prTitle: "Import deleted UI subpath" } as Ctx,
        recordingDeps() as unknown as Deps,
        state,
      );
      assert.equal(verdict.outcome, "not_met");
      assert.equal(verdict.codeCorrectness.met, false);
    });

    it("installed third-party package keeps broken subpath TS2307 while filtering absent packages (#1512)", async () => {
      const fs = {
        readFile: async (p: string) => {
          if (p === "/work/repo/tsconfig.json") return "{}";
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        stat: async (p: string) => {
          // `next` IS installed at repo root, while `react` is absent.
          if (
            p === "/work/repo/node_modules" ||
            p === "/work/repo/node_modules/next"
          ) {
            return { mtimeMs: 0, size: 0 };
          }
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      };
      const tscOutput = [
        "src/nav.tsx(1,22): error TS2307: Cannot find module 'react' or its corresponding type declarations.",
        "src/nav.tsx(2,18): error TS2307: Cannot find module 'next/nonexistent' or its corresponding type declarations.",
      ].join("\n");

      const execFile = async (cmd: string, args: string[]) => {
        if (args[0] === "--no-install" && args[1] === "tsc") return { exitCode: 0 };
        if (args[0] === "--no-install") return { exitCode: 1 };
        if (cmd === "npx" && args[0] === "tsc") {
          return { exitCode: 2, stdout: tscOutput, stderr: "" };
        }
        return { exitCode: 127 };
      };

      const ctx = makeCtx({ scope: { changedFiles: ["src/nav.tsx"] } });
      const deps = makeDeps(execFile as never, { fs });
      const state: State = { passed: [], findings: [] };
      const result = await runStaticAnalysis(ctx, deps, state);

      assert.equal(result.ran, true);
      assert.equal(result.filtered, 1);
      assert.equal(result.emitted, 1);
      assert.equal(state.findings?.[0]?.id, "static-tsc-src/nav.tsx:2:2307");

      const verdict = await evaluateReviewVerdict(
        { ...fakeCtx, prTitle: "Import broken next subpath" } as Ctx,
        recordingDeps() as unknown as Deps,
        state,
      );
      assert.equal(verdict.outcome, "not_met");
      assert.equal(verdict.codeCorrectness.met, false);
    });
  });
});
