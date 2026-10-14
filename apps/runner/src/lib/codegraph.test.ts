import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildCodeGraphBriefing,
  buildCodeGraphIndex,
  CODEGRAPH_BRIEFING_CAP_BYTES,
  codeGraphAffected,
  codeGraphIndexPresent,
  codeGraphRelation,
  codeGraphStatus,
  codeGraphSync,
  CODEGRAPH_BIN,
} from "./codegraph.ts";

// BOOP-107/BOOP-88/BOOP-89/BOOP-340: the CodeGraph wrapper.
//
// The contract these pin is almost entirely about NOT being
// surprising, because every caller runs inside a review that must
// produce byte-identical output for a repo with no graph:
//
//   1. Absent graph -> null / zero, never a throw.
//   2. Malformed or banner-prefixed CLI output -> treated as
//      absent, not parsed into garbage.
//   3. `init -y`, not `index` — `index` refuses to run before
//      `init` and the pod has no TTY to answer prompts.
//   4. The child env is an allowlist, never process.env, so the
//      OpenRouter key and job tokens never reach a third-party
//      binary.
//   5. Every call carries a timeout and a maxBuffer.

const REPO = "/work/repo";

/** Fake execFile that replies from a command->stdout table and
 *  records every call for assertion. Keys are the subcommand
 *  (`init`, `status`, `callers`, ...); `-p <dir>` is stripped. */
function stubExec(table) {
  const calls = [];
  const fn = async (cmd, args, o) => {
    calls.push({ cmd, args, opts: o ?? {} });
    // The project dir arrives either as a trailing positional or
    // after `-p`; the table is keyed by subcommand either way.
    const entry = table[args[0]] ?? null;
    if (entry === undefined) {
      return { stdout: "", exitCode: 0 };
    }
    if (entry instanceof Error || (entry && typeof entry.throw === "string")) {
      throw entry;
    }
    if (typeof entry === "string") return { stdout: entry, exitCode: 0 };
    if (entry && typeof entry.stdout === "string") {
      return { stdout: entry.stdout, exitCode: entry.exitCode ?? 0 };
    }
    return { stdout: JSON.stringify(entry), exitCode: 0 };
  };
  return { calls, fn };
}

test("indexPresent is true only for a non-empty db", async () => {
  const withDb = {
    stat: async () => ({ size: 1024, mtimeMs: 0 }),
  };
  const emptyDb = {
    stat: async () => ({ size: 0, mtimeMs: 0 }),
  };
  const missing = {
    stat: async () => {
      throw new Error("ENOENT");
    },
  };
  assert.equal(await codeGraphIndexPresent(withDb, REPO), true);
  assert.equal(await codeGraphIndexPresent(emptyDb, REPO), false);
  assert.equal(await codeGraphIndexPresent(missing, REPO), false);
});

test("indexPresent is false when fs has no stat (the fake-fs seam)", async () => {
  assert.equal(await codeGraphIndexPresent({}, REPO), false);
});

// --- BOOP-108: the briefing ----------------------------------------------
//
// The briefing's contract is mostly about restraint. It is
// prepended to three expert prompts plus the narrator's, so every
// byte here is multiplied by the dispatch width, and a repo with no
// graph must render nothing at all.

/** Exec stub for briefing tests: serves git, sync, callers, callees. */
function briefingExec(relMap, changed = ["src/lib/git.ts", "src/lib/tools.ts"]) {
  const calls = [];
  const fn = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "git") return { stdout: changed.join("\n") + "\n", exitCode: 0 };
    const rest = args[0] === "-p" ? args.slice(2) : args;
    if (rest[0] === "sync") return { stdout: "synced", exitCode: 0 };
    if (rest[0] === "status") {
      return {
        stdout: JSON.stringify({ initialized: true, fileCount: 495, nodeCount: 8497 }),
        exitCode: 0,
      };
    }
    if (rest[0] === "callers" || rest[0] === "callees") {
      const key = rest[0] + ":" + rest[1];
      const payload = relMap[key];
      if (!payload) return { stdout: JSON.stringify({ targets: [] }), exitCode: 0 };
      return { stdout: JSON.stringify(payload), exitCode: 0 };
    }
    return { stdout: "", exitCode: 0 };
  };
  return { calls, fn };
}

const PRESENT_FS = { stat: async () => ({ size: 4096, mtimeMs: 0 }) };
const ABSENT_FS = { stat: async () => { throw new Error("ENOENT"); } };

const GIT_REL = {
  "callers:git": {
    symbol: "git",
    targets: [{ name: "git", kind: "function", filePath: "src/lib/git.ts", startLine: 117, language: "typescript" }],
    callers: [
      { name: "cloneRepo", filePath: "src/lib/workflow.ts", startLine: 10 },
      { name: "runInitMode", filePath: "src/lib/init_mode.ts", startLine: 94 },
    ],
  },
  "callees:git": {
    symbol: "git",
    targets: [{ name: "git", kind: "function", filePath: "src/lib/git.ts", startLine: 117 }],
    callees: [{ name: "execFile", filePath: "src/lib/git.ts", startLine: 130 }],
  },
};

test("briefing is null when there is no index", async () => {
  const { fn } = briefingExec(GIT_REL);
  assert.equal(await buildCodeGraphBriefing(fn, ABSENT_FS, REPO, "main...HEAD"), null);
});

test("briefing is null when the diff touches nothing symbol-shaped", async () => {
  const { fn } = briefingExec(GIT_REL, ["package.json", "README.md", "Dockerfile"]);
  assert.equal(await buildCodeGraphBriefing(fn, PRESENT_FS, REPO, "main...HEAD"), null);
});

test("briefing renders counts and paths, never source", async () => {
  const { fn } = briefingExec(GIT_REL);
  const b = await buildCodeGraphBriefing(fn, PRESENT_FS, REPO, "main...HEAD");
  assert.ok(b, "expected a briefing");
  // Names the symbol, the file, and the caller paths.
  assert.match(b.text, /src\/lib\/git\.ts/);
  assert.match(b.text, /src\/lib\/workflow\.ts/);
  assert.match(b.text, /2 callers/);
  // The load-bearing property: paths, not code.
  assert.doesNotMatch(b.text, /```/);
  assert.ok(b.symbolCount >= 1);
});

test("briefing states the changed-file count and the index size", async () => {
  const { fn } = briefingExec(GIT_REL);
  const b = await buildCodeGraphBriefing(fn, PRESENT_FS, REPO, "main...HEAD");
  assert.match(b.text, /Changed files in this PR: 2/);
  assert.match(b.text, /495 files/);
});

test("briefing stays under the cap even with many resolved symbols", async () => {
  // Long file paths (the shape that actually inflates a line) on a
  // wide graph: the worst case the cap exists for.
  const longDir = "packages/web-tenant/src/features/admin/components/ReviewDetailTabs";
  const relMap = {};
  for (let i = 0; i < 30; i++) {
    const name = `hub${i}`;
    const dir = `${longDir}/module-${i}`;
    relMap[`callers:${name}`] = {
      symbol: name,
      targets: [{ name, kind: "function", filePath: `${dir}/${name}.ts`, startLine: i }],
      callers: Array.from({ length: 25 }, (_, j) => ({
        name: `consumer${j}`,
        filePath: `${dir}/consumers/consumer_${j}.tsx`,
        startLine: j,
      })),
    };
    relMap[`callees:${name}`] = {
      symbol: name,
      targets: [{ name, kind: "function", filePath: `${dir}/${name}.ts`, startLine: i }],
      callees: Array.from({ length: 6 }, (_, j) => ({
        name: `helper${j}`,
        filePath: `${dir}/helpers/helper_${j}.ts`,
        startLine: j,
      })),
    };
  }
  const files = Array.from({ length: 30 }, (_, i) => `${longDir}/module-${i}/hub${i}.ts`);
  const { fn } = briefingExec(relMap, files);
  const b = await buildCodeGraphBriefing(fn, PRESENT_FS, REPO, "main...HEAD");
  assert.ok(b);
  assert.ok(
    b.text.length <= CODEGRAPH_BRIEFING_CAP_BYTES,
    `briefing ${b.text.length}B exceeded cap ${CODEGRAPH_BRIEFING_CAP_BYTES}B`,
  );
  // Truncation must be announced, not silent: a model that sees a
  // clean "</code-graph>" would assume it read the whole thing.
  assert.match(b.text, /truncated/);
  // And the close tag must survive, so the block cannot be cut
  // off mid-structure and leave the prompt malformed.
  assert.match(b.text, /<\/code-graph>$/);
});

/** Real capped output, for tests that need an actual briefing. */
export const REAL_BRIEFING = `<code-graph>
Structural context for the changed files (base-ref index, 8497 files). Counts and paths only — no source. Use read_file or the code_graph tool to read anything shown here.
Changed files in this PR: 12.
  - cloneRepo (src/lib/git.ts:117) — 4 callers: src/lib/workflow.ts, src/index.ts, src/lib/init_mode.ts (+2 more); 6 callees
  - runInitMode (src/lib/init_mode.ts:94) — 1 caller: src/lib/workflow.ts; 11 callees
  - tenantPVCFetchAndCheckout (src/lib/git.ts:257) — 2 callers: src/lib/git.ts, src/lib/workflow.ts; 9 callees
  - writeCredentialFile (src/lib/git.ts:63) — 3 callers: src/lib/git.ts, src/lib/init_mode.ts, src/lib/workflow.ts; 2 callees
  - writeGitconfig (src/lib/git.ts:82) — 3 callers: src/lib/git.ts, src/lib/init_mode.ts, src/lib/workflow.ts; 1 callee
  - buildLfsPaths (src/lib/lfs.ts:120) — 2 callers: src/lib/git.ts, src/lib/workflow.ts; 4 callees
  - lfsPathsFromDiff (src/lib/lfs.ts:88) — 2 callers: src/lib/git.ts; 5 callees
  - pullLfsAll (src/lib/lfs.ts:201) — 1 caller: src/lib/init_mode.ts; 3 callees
  - pullLfsPaths (src/lib/lfs.ts:150) — 2 callers: src/lib/git.ts, src/lib/workflow.ts; 4 callees
  - isSafeLfsRef (src/lib/lfs.ts:40) — 4 callers: src/lib/lfs.ts, src/lib/git.ts (+2 more); 0 callees
  - cleanupLfsTemp (src/lib/lfs.ts:230) — 1 caller: src/lib/git.ts; 2 callees
  - assertSafeSha (src/lib/security.ts:62) — 7 callers: src/lib/git.ts, src/lib/init_mode.ts (+5 more); 1 callee
</code-graph>`;

test("briefing that fits is not marked truncated", async () => {
  const { fn } = briefingExec(GIT_REL);
  const b = await buildCodeGraphBriefing(fn, PRESENT_FS, REPO, "main...HEAD");
  assert.ok(b);
  assert.doesNotMatch(b.text, /truncated/);
});

test("briefing caps the caller list per symbol and says how many were dropped", async () => {
  const relMap = {
    "callers:wide": {
      symbol: "wide",
      targets: [{ name: "wide", kind: "function", filePath: "src/wide.ts", startLine: 1 }],
      callers: Array.from({ length: 12 }, (_, j) => ({
        name: `c${j}`,
        filePath: `src/c${j}.ts`,
        startLine: 1,
      })),
    },
    "callees:wide": { symbol: "wide", targets: [{ name: "wide", filePath: "src/wide.ts" }], callees: [] },
  };
  const { fn } = briefingExec(relMap, ["src/wide.ts"]);
  const b = await buildCodeGraphBriefing(fn, PRESENT_FS, REPO, "main...HEAD");
  assert.ok(b);
  assert.match(b.text, /12 callers/);
  assert.match(b.text, /\+8 more/);
});

test("briefing is null when no changed symbol resolves", async () => {
  const { fn } = briefingExec({}, ["src/lib/unknown_thing.ts"]);
  assert.equal(await buildCodeGraphBriefing(fn, PRESENT_FS, REPO, "main...HEAD"), null);
});

test("briefing reports unresolved symbols without failing", async () => {
  const { fn } = briefingExec(GIT_REL, ["src/lib/git.ts", "src/lib/nonexistent.ts"]);
  const b = await buildCodeGraphBriefing(fn, PRESENT_FS, REPO, "main...HEAD");
  assert.ok(b);
  assert.equal(b.unresolved, 1);
  assert.match(b.text, /no matching symbol/);
});

test("briefing is null when git diff fails", async () => {
  const fn = async (cmd) => {
    if (cmd === "git") return { stdout: "", exitCode: 128 };
    return { stdout: "", exitCode: 0 };
  };
  assert.equal(await buildCodeGraphBriefing(fn, PRESENT_FS, REPO, "main...HEAD"), null);
});

test("briefing syncs the index before querying", async () => {
  // The index is built from the base ref at onboarding; without a
  // sync the briefing would describe code the PR already changed.
  const { calls, fn } = briefingExec(GIT_REL);
  await buildCodeGraphBriefing(fn, PRESENT_FS, REPO, "main...HEAD");
  const syncIdx = calls.findIndex((c) => c.args.includes("sync"));
  const firstQuery = calls.findIndex((c) => c.args.includes("callers"));
  assert.ok(syncIdx >= 0, "expected a sync call");
  assert.ok(firstQuery > syncIdx, "sync must precede the queries");
});

test("status parses counts and sizes", async () => {
  const { fn } = stubExec({
    status: {
      initialized: true,
      fileCount: 495,
      nodeCount: 8497,
      edgeCount: 22869,
      dbSizeBytes: 33067008,
      walSizeBytes: 0,
    },
  });
  const s = await codeGraphStatus(fn, REPO);
  assert.equal(s.initialized, true);
  assert.equal(s.fileCount, 495);
  assert.equal(s.nodeCount, 8497);
  assert.equal(s.edgeCount, 22869);
  assert.equal(s.dbSizeBytes, 33067008);
});

test("status on an uninitialized repo reports zeroed, not a throw", async () => {
  const { fn } = stubExec({ status: { initialized: false, version: "1.6.2" } });
  const s = await codeGraphStatus(fn, REPO);
  assert.deepEqual(s, {
    initialized: false,
    fileCount: 0,
    nodeCount: 0,
    edgeCount: 0,
    dbSizeBytes: 0,
    walSizeBytes: 0,
  });
});

test("status tolerates non-JSON output", async () => {
  const { fn } = stubExec({ status: "codegraph: command not found\n" });
  const s = await codeGraphStatus(fn, REPO);
  assert.equal(s.initialized, false);
  assert.equal(s.fileCount, 0);
});

test("buildCodeGraphIndex runs `init -y`, not `index`", async () => {
  const { calls, fn } = stubExec({
    init: "indexed",
    status: { initialized: true, fileCount: 10, nodeCount: 20, dbSizeBytes: 4096 },
  });
  const res = await buildCodeGraphIndex(fn, REPO);
  assert.equal(res.built, true);
  assert.equal(res.error, null);
  assert.equal(res.status.nodeCount, 20);

  const initCall = calls.find((c) => c.args.includes("init"));
  assert.ok(initCall, "expected an init call");
  assert.ok(initCall.args.includes("-y"), "init must be non-interactive (-y)");
  assert.ok(!calls.some((c) => c.args.includes("index")), "must not call bare `index`");
  // init takes the project as a trailing positional.
  assert.equal(initCall.args[initCall.args.length - 1], REPO);
  assert.equal(initCall.args.includes("-p"), false);
});

test("the project dir is passed the way each subcommand accepts it", async () => {
  // The CLI is not uniform, and both wrong forms fail SILENTLY
  // (non-zero exit, empty stdout), which this module reads as "no
  // graph". Verified against v1.6.2:
  //   positional [path]   init, index, sync, status
  //   -p / --path <dir>   callers, callees, impact, affected, ...
  // Sending -p to the first family is `unknown option '-p'`;
  // sending a second positional to the second is `too many
  // arguments`.
  const calls = [];
  const fn = async (cmd, args) => {
    calls.push({ cmd, args });
    return { stdout: JSON.stringify({ initialized: true, fileCount: 1, targets: [{ name: "s", filePath: "a.ts" }], callers: [], callees: [] }), exitCode: 0 };
  };

  // Positional family: status, sync, init.
  await codeGraphStatus(fn, REPO);
  await codeGraphSync(fn, REPO);
  // Flag family: callers, callees, affected.
  await codeGraphRelation(fn, REPO, "sym");
  await codeGraphAffected(fn, REPO, ["a.ts"]);

  const statusCall = calls.find((c) => c.args[0] === "status");
  assert.deepEqual(statusCall.args, ["status", "--json", REPO], "status takes a trailing positional");

  const syncCall = calls.find((c) => c.args[0] === "sync");
  assert.deepEqual(syncCall.args, ["sync", REPO]);
  assert.equal(syncCall.args.includes("-p"), false, "-p is not a global flag");

  const callersCall = calls.find((c) => c.args[0] === "callers");
  assert.equal(callersCall.args.includes("-p"), true, "callers needs -p");
  assert.equal(callersCall.args[callersCall.args.length - 1], REPO);
  assert.equal(callersCall.args[callersCall.args.length - 2], "-p");
  // Only one positional: the symbol.
  assert.equal(callersCall.args.filter((a) => a === REPO).length, 1);

  const affectedCall = calls.find((c) => c.args[0] === "affected");
  assert.ok(affectedCall.args.includes("-p"), "affected needs -p");
  assert.ok(affectedCall.args.includes("a.ts"), "changed files stay positional");

  for (const c of calls) {
    assert.equal(c.cmd, CODEGRAPH_BIN);
    assert.equal(c.opts?.cwd, undefined, "the path is in argv, so cwd never has to be arranged");
  }
});

test("buildCodeGraphIndex caps the child with a timeout and maxBuffer", async () => {
  const { calls, fn } = stubExec({ init: "ok", status: { initialized: true } });
  await buildCodeGraphIndex(fn, REPO, 1234);
  const initCall = calls.find((c) => c.args.includes("init"));
  assert.equal(initCall.opts.timeout, 1234);
  assert.ok(initCall.opts.maxBuffer > 0);
});

test("buildCodeGraphIndex never throws and never passes the secrets on", async () => {
  const { calls, fn } = stubExec({ init: { throw: "spawn codegraph ENOENT" } });
  const res = await buildCodeGraphIndex(fn, REPO);
  assert.equal(res.built, false);
  assert.ok(res.error, "expected an error string");
  // The whole point of fail-forward: onboarding continues.
  for (const c of calls) {
    const env = c.opts.env ?? {};
    assert.equal(env.OPENROUTER_API_KEY, undefined);
    assert.equal(env.OPENCODE_API_KEY, undefined);
    assert.equal(env.BOOP_DASHBOARD_TOKEN, undefined);
  }
});

test("buildCodeGraphIndex reports failure when init succeeds but builds nothing", async () => {
  const { fn } = stubExec({ init: "done", status: { initialized: false } });
  const res = await buildCodeGraphIndex(fn, REPO);
  assert.equal(res.built, false);
  assert.match(res.error, /no index/);
});

test("buildCodeGraphIndex propagates a non-zero exit as a failure", async () => {
  const { fn } = stubExec({ init: { stdout: "boom", exitCode: 3 } });
  const res = await buildCodeGraphIndex(fn, REPO);
  assert.equal(res.built, false);
  assert.match(res.error, /non-zero|timed out/);
});

test("relation unions callers and callees for one symbol", async () => {
  const { fn } = stubExec({
    callers: {
      symbol: "cloneRepo",
      targets: [{ name: "cloneRepo", kind: "function", filePath: "src/git.ts", startLine: 117, language: "typescript" }],
      callers: [{ name: "clone", kind: "function", filePath: "src/workflow.ts", startLine: 20, language: "typescript" }],
    },
    callees: {
      symbol: "cloneRepo",
      targets: [{ name: "cloneRepo", kind: "function", filePath: "src/git.ts", startLine: 117, language: "typescript" }],
      callees: [{ name: "execFile", kind: "function", filePath: "src/git.ts", startLine: 130, language: "typescript" }],
    },
  });
  const rel = await codeGraphRelation(fn, REPO, "cloneRepo");
  assert.ok(rel);
  assert.equal(rel.symbol, "cloneRepo");
  assert.equal(rel.targets.length, 1);
  assert.equal(rel.callers[0].filePath, "src/workflow.ts");
  assert.equal(rel.callees[0].name, "execFile");
  assert.equal(rel.truncated, false);
});

test("relation is null for an unknown symbol rather than an error", async () => {
  const { fn } = stubExec({ callers: { symbol: "nope", targets: [], callers: [] }, callees: { targets: [], callees: [] } });
  assert.equal(await codeGraphRelation(fn, REPO, "nope"), null);
});

test("relation is null when the CLI is missing entirely", async () => {
  const fn = async () => {
    throw new Error("spawn codegraph ENOENT");
  };
  assert.equal(await codeGraphRelation(fn, REPO, "anything"), null);
});

test("relation skips malformed entries instead of emitting empty refs", async () => {
  const { fn } = stubExec({
    callers: {
      targets: [
        { name: "ok", filePath: "a.ts", startLine: 1 },
        { kind: "function" },
        null,
        { name: "noPath" },
      ],
      callers: [],
    },
    callees: { targets: [{ name: "ok", filePath: "a.ts" }], callees: [] },
  });
  const rel = await codeGraphRelation(fn, REPO, "ok");
  assert.ok(rel);
  assert.equal(rel.targets.length, 1);
  assert.equal(rel.targets[0].name, "ok");
  // A ref with no startLine degrades to 0 rather than NaN.
  assert.equal(rel.targets[0].startLine, 1);
});

test("sync reports success on exit 0 and failure when the CLI is missing", async () => {
  // sync prints a progress banner rather than JSON, so exit 0
  // with empty stdout is a success, not an absence.
  const { fn: ok } = stubExec({ sync: "" });
  assert.equal(await codeGraphSync(ok, REPO), true);

  const { fn: nonZero } = stubExec({ sync: { stdout: "locked", exitCode: 1 } });
  assert.equal(await codeGraphSync(nonZero, REPO), false);

  const missing = async () => {
    throw new Error("spawn codegraph ENOENT");
  };
  assert.equal(await codeGraphSync(missing, REPO), false);
});

test("affected maps changed files to test files", async () => {
  const { fn } = stubExec({
    affected: { changedFiles: ["src/a.ts"], affectedTests: ["src/a.test.ts", "src/b.test.ts"] },
  });
  const tests = await codeGraphAffected(fn, REPO, ["src/a.ts"]);
  assert.deepEqual(tests, ["src/a.test.ts", "src/b.test.ts"]);
});

test("affected is empty for no inputs, no results, or a failure", async () => {
  const { fn } = stubExec({ affected: { affectedTests: [] } });
  assert.deepEqual(await codeGraphAffected(fn, REPO, []), []);
  assert.deepEqual(await codeGraphAffected(fn, REPO, ["src/a.ts"]), []);

  const { fn: broken } = stubExec({ affected: { throw: "boom" } });
  assert.deepEqual(await codeGraphAffected(broken, REPO, ["src/a.ts"]), []);

  const { fn: junk } = stubExec({ affected: "not json" });
  assert.deepEqual(await codeGraphAffected(junk, REPO, ["src/a.ts"]), []);
});

test("affected passes files as argv, never --stdin (BOOP-110)", async () => {
  // The CLI supports `--stdin`, but node's execFile has no `input`
  // option — a stdin call reads EOF and returns no tests. Verified
  // against v1.6.2: argv form returns the same payload.
  const calls = [];
  const fn = async (cmd, args) => {
    calls.push({ cmd, args });
    return { stdout: JSON.stringify({ affectedTests: ["a.test.ts"] }), exitCode: 0 };
  };
  await codeGraphAffected(fn, REPO, ["src/a.ts", "src/b.ts"]);
  const call = calls[0];
  assert.equal(call.args.includes("--stdin"), false);
  assert.ok(call.args.includes("src/a.ts"));
  assert.ok(call.args.includes("src/b.ts"));
  assert.ok(call.args.includes("--json"));
});

test("affected caps the file list so a huge PR cannot blow ARG_MAX", async () => {
  const calls = [];
  const fn = async (cmd, args) => {
    calls.push({ cmd, args });
    return { stdout: JSON.stringify({ affectedTests: [] }), exitCode: 0 };
  };
  const many = Array.from({ length: 2000 }, (_, i) => `src/file_${i}.ts`);
  await codeGraphAffected(fn, REPO, many);
  const fileArgs = calls[0].args.filter((a) => a.startsWith("src/file_"));
  assert.equal(fileArgs.length, 500);
});

test("affected drops non-string entries", async () => {
  const { fn } = stubExec({
    affected: { affectedTests: ["src/a.test.ts", 42, null, "src/b.test.ts"] },
  });
  assert.deepEqual(await codeGraphAffected(fn, REPO, ["src/a.ts"]), [
    "src/a.test.ts",
    "src/b.test.ts",
  ]);
});