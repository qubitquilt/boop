import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildTokenadeBriefing,
  buildTokenadeIndex,
  changedFilesInRange,
  INDEX_STATE_DIRS,
  isTestPath,
  symbolsFromDiffLines,
  tokenadeAffectedTests,
  tokenadeIndexDbSize,
  tokenadeRelation,
  TOKENADE_BIN,
  TOKENADE_BRIEFING_CAP_BYTES,
} from "./tokenade_index.ts";

// BOOP-107/BOOP-109 (now Tokenade): the structural index wrapper.
//
// The contract these pin is mostly about NOT being surprising. Every
// caller runs inside a review that must produce the same output for a
// repo with no index, so:
//
//   1. An absent or failed index -> null / empty / built: false, never a throw.
//   2. A build counts only when the store took it (`stored: true`).
//   3. Symbol names and paths reach argv only after validation: a name
//      beginning with "-" is parsed by the CLI as a flag.
//   4. The child env is an allowlist, never process.env.
//   5. The briefing stays under its byte cap and closes its tag.

const REPO = "/work/repo";

/** Fake execFile: replies from a `subcommand -> reply` table, records calls. */
function stubExec(table: Record<string, unknown>) {
  const calls: { cmd: string; args: string[]; opts: Record<string, unknown> }[] = [];
  const fn = async (cmd: string, args: string[], opts?: Record<string, unknown>) => {
    calls.push({ cmd, args, opts: opts ?? {} });
    const entry = table[args[0] ?? ""];
    if (entry === undefined) return { stdout: "", exitCode: 0 };
    if (entry instanceof Error) throw entry;
    if (typeof entry === "string") return { stdout: entry, exitCode: 0 };
    const e = entry as { stdout?: string; exitCode?: number };
    if (typeof e.stdout === "string") return { stdout: e.stdout, exitCode: e.exitCode ?? 0 };
    return { stdout: JSON.stringify(entry), exitCode: 0 };
  };
  return { calls, fn: fn as Parameters<typeof buildTokenadeIndex>[0] };
}

// --- build --------------------------------------------------------------

test("build counts as built only when the store took it", async () => {
  const { fn, calls } = stubExec({
    index: { stored: true, files_indexed: 937, symbols: 16313, mode: "full" },
  });
  const res = await buildTokenadeIndex(fn, REPO);
  assert.equal(res.built, true);
  assert.equal(res.filesIndexed, 937);
  assert.equal(res.symbolCount, 16313);
  assert.equal(res.error, null);
  assert.deepEqual(calls[0]!.args, ["index", "--json"]);
  assert.equal(calls[0]!.cmd, TOKENADE_BIN);
  assert.equal(calls[0]!.opts.cwd, REPO, "the index is built for the checkout, from its root");
});

test("exit 0 with stored: false is a failed build", async () => {
  const { fn } = stubExec({ index: { stored: false, files_indexed: 10, symbols: 4 } });
  const res = await buildTokenadeIndex(fn, REPO);
  assert.equal(res.built, false);
  assert.match(res.error ?? "", /stored: false/);
});

test("a non-zero exit is a failed build, not a thrown error", async () => {
  const { fn } = stubExec({ index: { stdout: "", exitCode: 1 } });
  const res = await buildTokenadeIndex(fn, REPO);
  assert.equal(res.built, false);
  assert.match(res.error ?? "", /exited non-zero or timed out/);
});

test("a spawn error or timeout is a failed build, never a throw", async () => {
  const { fn } = stubExec({ index: new Error("spawn tokenade ENOENT") });
  const res = await buildTokenadeIndex(fn, REPO);
  assert.equal(res.built, false);
  assert.ok(res.error);
});

test("non-JSON output is a failed build", async () => {
  const { fn } = stubExec({ index: "some banner, not json" });
  const res = await buildTokenadeIndex(fn, REPO);
  assert.equal(res.built, false);
});

test("the child env is an allowlist and pins auto-update off", async () => {
  const prior = { ...process.env };
  process.env.OPENROUTER_API_KEY = "sk-or-test-not-real";
  process.env.GITHUB_APP_PRIVATE_KEY = "not-a-real-key";
  process.env.TOKENADE_INDEX_DB = "/work/.tokenade/index.db";
  try {
    const { fn, calls } = stubExec({ index: { stored: true, files_indexed: 1, symbols: 1 } });
    await buildTokenadeIndex(fn, REPO);
    const env = calls[0]!.opts.env as Record<string, string | undefined>;
    assert.equal(env.OPENROUTER_API_KEY, undefined, "the model key must never reach the CLI");
    assert.equal(env.GITHUB_APP_PRIVATE_KEY, undefined, "the App key must never reach the CLI");
    assert.equal(env.TOKENADE_INDEX_DB, "/work/.tokenade/index.db", "the index store path is passed through");
    assert.equal(env.TOKENADE_NO_AUTO_UPDATE, "1", "a Job must never self-update");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in prior)) delete process.env[k];
    Object.assign(process.env, prior);
  }
});

test("every call carries a timeout and an output cap", async () => {
  const { fn, calls } = stubExec({
    index: { stored: true, files_indexed: 1, symbols: 1 },
    query: { hits: [], callers: [] },
  });
  await buildTokenadeIndex(fn, REPO, 1234);
  await tokenadeRelation(fn, REPO, "anything");
  for (const c of calls) {
    assert.equal(typeof c.opts.timeout, "number");
    assert.ok((c.opts.maxBuffer as number) > 0);
  }
  assert.equal(calls[0]!.opts.timeout, 1234);
});

// --- query --------------------------------------------------------------

const QUERY_PAYLOAD = {
  count: 1,
  callers: [
    { name: "runInitModeWithCleanup", file: "src/lib/init_mode.ts", line: 254 },
    { name: "<module>", file: "src/lib/codegraph.test.ts", line: 325 },
  ],
  callers_total: 7,
  hits: [{ kind: "fn", name: "buildCodeGraphIndex", file: "src/lib/codegraph.ts", line: 320 }],
  query: "buildCodeGraphIndex",
  total: 1,
  truncated: false,
};

test("relation resolves definitions, callers and the caller total", async () => {
  const { fn, calls } = stubExec({ query: QUERY_PAYLOAD });
  const rel = await tokenadeRelation(fn, REPO, "buildCodeGraphIndex");
  assert.ok(rel);
  assert.equal(rel.targets.length, 1);
  assert.deepEqual(rel.targets[0], {
    name: "buildCodeGraphIndex",
    kind: "fn",
    filePath: "src/lib/codegraph.ts",
    startLine: 320,
  });
  assert.equal(rel.callers.length, 2);
  assert.equal(rel.callersTotal, 7, "the total is what the index counted, not what it showed");
  assert.deepEqual(calls[0]!.args, ["query", "buildCodeGraphIndex", "--json"]);
});

test("relation has no callee field: the index does not report what a symbol calls", async () => {
  const { fn } = stubExec({ query: QUERY_PAYLOAD });
  const rel = (await tokenadeRelation(fn, REPO, "buildCodeGraphIndex")) as Record<string, unknown>;
  assert.equal("callees" in rel, false);
});

test("an unknown symbol resolves to null, not an empty relation", async () => {
  const { fn } = stubExec({ query: { count: 0, hits: [], callers: [], callers_total: 0 } });
  assert.equal(await tokenadeRelation(fn, REPO, "noSuchSymbol"), null);
});

test("a name that could be read as a flag is refused before any call", async () => {
  const { fn, calls } = stubExec({ query: QUERY_PAYLOAD });
  for (const bad of ["-p", "--json", "a b", "x;rm", "", "../etc", "1abc", "a/b"]) {
    assert.equal(await tokenadeRelation(fn, REPO, bad), null, `refused: ${JSON.stringify(bad)}`);
  }
  assert.equal(calls.length, 0, "no subprocess for an unsafe name");
});

test("a Unicode identifier is a valid name; a leading dash never is", async () => {
  const { fn, calls } = stubExec({ query: QUERY_PAYLOAD });
  assert.ok(await tokenadeRelation(fn, REPO, "見出し"), "non-ASCII identifiers resolve");
  assert.deepEqual(calls[0]!.args, ["query", "見出し", "--json"]);
  assert.equal(await tokenadeRelation(fn, REPO, "-見出し"), null);
});

test("a malformed query payload is treated as absent", async () => {
  const { fn } = stubExec({ query: "not json at all" });
  assert.equal(await tokenadeRelation(fn, REPO, "x"), null);
});

// --- affected tests -----------------------------------------------------

/** A checkout where every path exists. */
const presentFs = { stat: async () => ({ size: 1 }) };

/** A checkout where the named paths were deleted by the PR. */
function checkoutWithout(...gone: string[]) {
  return {
    stat: async (p: string) => {
      if (gone.some((g) => p.endsWith(g))) {
        throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
      }
      return { size: 1 };
    },
  };
}

test("a file the PR deletes does not void the affected-test answer", async () => {
  const { fn, calls } = stubExec({ impact: { dependents: ["src/a.test.ts"] } });
  const tests = await tokenadeAffectedTests(fn, checkoutWithout("src/deleted.ts"), REPO, [
    "src/a.ts",
    "src/deleted.ts",
  ]);
  // The CLI exits 1 on any missing path, so the deleted one is never named.
  assert.deepEqual(calls[0]!.args, ["impact", "src/a.ts", "--json"]);
  assert.deepEqual(tests, ["src/a.test.ts"]);
});

test("a seam with no stat keeps every changed path", async () => {
  const { fn, calls } = stubExec({ impact: { dependents: [] } });
  await tokenadeAffectedTests(fn, {} as never, REPO, ["src/a.ts"]);
  assert.deepEqual(calls[0]!.args, ["impact", "src/a.ts", "--json"]);
});


test("affected tests: a single file's dependents, narrowed to test paths", async () => {
  const { fn, calls } = stubExec({
    impact: {
      dependents: ["src/lib/git.test.ts", "src/lib/workflow.ts", "src/lib/workflow.test.ts"],
      dependent_count: 3,
    },
  });
  const tests = await tokenadeAffectedTests(fn, presentFs, REPO, ["src/lib/git.ts"]);
  assert.deepEqual(tests, ["src/lib/git.test.ts", "src/lib/workflow.test.ts"]);
  assert.deepEqual(calls[0]!.args, ["impact", "src/lib/git.ts", "--json"]);
});

test("affected tests: several files come back nested under `files`", async () => {
  const { fn } = stubExec({
    impact: {
      files: [
        { file: "src/a.ts", dependents: ["src/a.test.ts"] },
        { file: "src/b.ts", dependents: ["tests/b_spec.rb", "src/c.ts"] },
      ],
    },
  });
  const tests = await tokenadeAffectedTests(fn, presentFs, REPO, ["src/a.ts", "src/b.ts"]);
  assert.deepEqual(tests, ["src/a.test.ts", "tests/b_spec.rb"]);
});

test("affected tests include changed test files themselves, once", async () => {
  const { fn } = stubExec({ impact: { dependents: ["src/git.test.ts"] } });
  const tests = await tokenadeAffectedTests(fn, presentFs, REPO, ["src/git.test.ts", "src/git.ts"]);
  assert.deepEqual(tests, ["src/git.test.ts"]);
});

test("affected tests: no changed files means no subprocess", async () => {
  const { fn, calls } = stubExec({});
  assert.deepEqual(await tokenadeAffectedTests(fn, presentFs, REPO, []), []);
  assert.equal(calls.length, 0);
});

test("affected tests: a flag-shaped path is never passed to the CLI", async () => {
  const { fn, calls } = stubExec({ impact: { dependents: [] } });
  await tokenadeAffectedTests(fn, presentFs, REPO, ["--stdin", "src/a.ts"]);
  assert.deepEqual(calls[0]!.args, ["impact", "src/a.ts", "--json"]);
});

test("affected tests: a failed call yields none, not an error", async () => {
  const { fn } = stubExec({ impact: { stdout: "", exitCode: 2 } });
  assert.deepEqual(await tokenadeAffectedTests(fn, presentFs, REPO, ["src/a.ts"]), []);
});

test("isTestPath recognises the conventional layouts and nothing else", () => {
  for (const p of [
    "src/lib/git.test.ts",
    "src/lib/git.spec.tsx",
    "pkg/git_test.go",
    "tests/test_git.py",
    "src/__tests__/git.ts",
    "test/git_spec.rb",
    "spec/git_spec.rb",
    "tests/helpers.ts",
  ]) {
    assert.equal(isTestPath(p), true, p);
  }
  for (const p of [
    "src/lib/git.ts",
    "src/lib/latest.ts",
    "src/contest/index.ts",
    "docs/testing.md",
    "src/lib/testing-utils.ts",
  ]) {
    assert.equal(isTestPath(p), false, p);
  }
});

// --- briefing -----------------------------------------------------------

test("briefing renders definitions with caller counts and paths, never source", async () => {
  const { fn } = stubExec({ query: QUERY_PAYLOAD });
  const b = await buildTokenadeBriefing(fn, REPO, ["src/lib/buildCodeGraphIndex.ts"], 937);
  assert.ok(b);
  assert.equal(b.symbolCount, 1);
  assert.match(b.text, /^<code-graph>/);
  assert.match(b.text, /buildCodeGraphIndex \(src\/lib\/codegraph\.ts:320\)/);
  assert.match(b.text, /7 callers: src\/lib\/init_mode\.ts, src\/lib\/codegraph\.test\.ts/);
  assert.match(b.text, /<\/code-graph>$/);
  assert.match(b.text, /937 files/);
  assert.doesNotMatch(b.text, /callees/i, "no callee claims: the index does not report them");
});

test("briefing is null when nothing resolves", async () => {
  const { fn } = stubExec({ query: { count: 0, hits: [], callers: [], callers_total: 0 } });
  assert.equal(await buildTokenadeBriefing(fn, REPO, ["src/lib/nothing.ts"], 10), null);
});

test("briefing with no changed symbol skips the subprocess entirely", async () => {
  const { fn, calls } = stubExec({});
  assert.equal(await buildTokenadeBriefing(fn, REPO, ["package.json"], 10), null);
  assert.equal(calls.length, 0);
});

test("briefing never exceeds its byte cap and still closes its tag", async () => {
  // Many resolvable symbols with long caller paths: the cap must hold.
  const longPath = "src/" + "deeply/nested/".repeat(8) + "file.ts";
  const callers = Array.from({ length: 5 }, (_, i) => ({ name: `c${i}`, file: longPath + i, line: 1 }));
  const payload = {
    count: 1,
    callers,
    callers_total: 5,
    hits: [{ kind: "fn", name: "x", file: longPath, line: 2 }],
  };
  const changed = Array.from({ length: 40 }, (_, i) => `src/module${i}/feature${i}.ts`);
  const { fn } = stubExec({ query: payload });
  const b = await buildTokenadeBriefing(fn, REPO, changed, 1);
  assert.ok(b);
  assert.ok(Buffer.byteLength(b.text) <= TOKENADE_BRIEFING_CAP_BYTES, "within the cap");
  assert.match(b.text, /briefing truncated/);
  assert.match(b.text, /<\/code-graph>$/, "the closed form survives the cut");
});

test("symbolsFromDiffLines dedupes basenames and drops config-shaped names", () => {
  assert.deepEqual(
    symbolsFromDiffLines(["src/a/git.ts", "src/b/git.test.ts", "package.json", "README.md", "src/index.ts"]),
    ["git", "git.test"],
  );
});

// --- helpers ------------------------------------------------------------

test("db size: null for an unset path, null on a stat error, the size otherwise", async () => {
  const ok = { stat: async () => ({ size: 4096 }) };
  const boom = {
    stat: async () => {
      throw new Error("EACCES");
    },
  };
  assert.equal(await tokenadeIndexDbSize(ok as never, undefined), null);
  assert.equal(await tokenadeIndexDbSize(boom as never, "/work/.tokenade/index.db"), null);
  assert.equal(await tokenadeIndexDbSize(ok as never, "/work/.tokenade/index.db"), 4096);
});

test("changed files: a failed git diff yields none, never throws", async () => {
  const boom = async () => {
    throw new Error("fatal: bad revision");
  };
  assert.deepEqual(await changedFilesInRange(boom as never, REPO, "main...x"), []);
  const ok = async () => ({ stdout: "src/a.ts\nsrc/b.ts\n", exitCode: 0 });
  assert.deepEqual(await changedFilesInRange(ok as never, REPO, "main...x"), ["src/a.ts", "src/b.ts"]);
});

test("the index state directories cover the CLI scratch dir and the legacy CodeGraph dir", () => {
  assert.deepEqual([...INDEX_STATE_DIRS], [".tokenade", ".codegraph"]);
});

// A real briefing in the shape the index renders, shared with the
// narrator and expert prompt tests.
export const REAL_BRIEFING = `<code-graph>
Structural context for the changed files (Tokenade index of the PR checkout, 937 files). Counts and paths only — no source. Use read_file or the code_search tool to read anything shown here.
Changed files in this PR: 12.
  - cloneRepo (src/lib/git.ts:117) — 4 callers: src/lib/workflow.ts, src/index.ts, src/lib/init_mode.ts (+2 more)
  - runInitMode (src/lib/init_mode.ts:94) — 1 caller: src/lib/workflow.ts
  - writeGitconfig (src/lib/git.ts:82) — 3 callers: src/lib/git.ts, src/lib/init_mode.ts, src/lib/workflow.ts
</code-graph>`;
