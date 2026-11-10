import { test } from "node:test";
import assert from "node:assert/strict";

import { TOKENADE_BIN } from "./tokenade_cli.ts";
import { AFFECTED_FILES_CAP, tokenadeAffectedTests } from "./tokenade_affected_tests.ts";
import { basenameSymbolCandidates, buildTokenadeBriefing, TOKENADE_BRIEFING_CAP_BYTES } from "./tokenade_briefing.ts";
import { INDEX_STATE_DIRS, buildTokenadeIndex, tokenadeIndexDbSize, tokenadeLookup } from "./tokenade_index.ts";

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
  await tokenadeLookup(fn, REPO, "anything");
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
    { name: "<module>", file: "src/lib/workflow.ts", line: 325 },
  ],
  callers_total: 7,
  hits: [{ kind: "fn", name: "buildTokenadeIndex", file: "src/lib/buildTokenadeIndex.ts", line: 320 }],
  query: "buildTokenadeIndex",
  total: 1,
  truncated: false,
};

test("lookup resolves definitions, callers and the caller total", async () => {
  const { fn, calls } = stubExec({ query: QUERY_PAYLOAD });
  const lookup = await tokenadeLookup(fn, REPO, "buildTokenadeIndex");
  assert.equal(lookup.status, "ok");
  if (lookup.status !== "ok") return;
  const rel = lookup.relation;
  assert.equal(rel.targets.length, 1);
  assert.deepEqual(rel.targets[0], {
    name: "buildTokenadeIndex",
    kind: "fn",
    filePath: "src/lib/buildTokenadeIndex.ts",
    startLine: 320,
  });
  assert.equal(rel.callers.length, 2);
  assert.equal(rel.callersKnown, true);
  assert.equal(rel.callersTotal, 7, "the total is what the index counted, not what it showed");
  assert.deepEqual(calls[0]!.args, ["query", "buildTokenadeIndex", "--json"]);
});

test("callers absent from the answer render as not reported, not none", async () => {
  const payload = {
    count: 1,
    hits: [{ kind: "fn", name: "x", file: "src/x.ts", line: 1 }],
    // No callers / callers_total: the CLI did not report them.
  };
  const { fn } = stubExec({ query: payload });
  const lookup = await tokenadeLookup(fn, REPO, "x");
  assert.equal(lookup.status, "ok");
  if (lookup.status !== "ok") return;
  assert.equal(lookup.relation.callersKnown, false);
  assert.equal(lookup.relation.callersTotal, null, "an absent total is unknown, not zero");
  const b = await buildTokenadeBriefing(fn, REPO, ["src/x.ts"], 1);
  assert.ok(b);
  assert.match(b.text, /callers not reported by the index/);
  assert.doesNotMatch(b.text, /no callers found/);
});

test("a reported zero caller total renders no callers found", async () => {
  const payload = {
    count: 1,
    hits: [{ kind: "fn", name: "x", file: "src/x.ts", line: 1 }],
    callers: [],
    callers_total: 0,
  };
  const { fn } = stubExec({ query: payload });
  const lookup = await tokenadeLookup(fn, REPO, "x");
  assert.equal(lookup.status, "ok");
  if (lookup.status !== "ok") return;
  assert.equal(lookup.relation.callersKnown, true);
  assert.equal(lookup.relation.callersTotal, 0);
  const b = await buildTokenadeBriefing(fn, REPO, ["src/x.ts"], 1);
  assert.ok(b);
  assert.match(b.text, /no callers found/);
});

test("a relation has no callee field: the index does not report what a symbol calls", async () => {
  const { fn } = stubExec({ query: QUERY_PAYLOAD });
  const lookup = await tokenadeLookup(fn, REPO, "buildTokenadeIndex");
  assert.equal(lookup.status, "ok");
  if (lookup.status !== "ok") return;
  assert.equal("callees" in lookup.relation, false);
});

test("an unknown symbol is not-found, not an empty relation", async () => {
  const { fn } = stubExec({ query: { count: 0, hits: [], callers: [], callers_total: 0 } });
  assert.equal((await tokenadeLookup(fn, REPO, "noSuchSymbol")).status, "not-found");
});

test("a hits array whose entries are all malformed is failed, not not-found", async () => {
  const { fn } = stubExec({ query: { count: 1, hits: [{ name: 1 }], callers: [], callers_total: 0 } });
  assert.equal((await tokenadeLookup(fn, REPO, "x")).status, "failed");
});

test("a name that could be read as a flag is refused before any call", async () => {
  const { fn, calls } = stubExec({ query: QUERY_PAYLOAD });
  for (const bad of ["-p", "--json", "a b", "x;rm", "", "../etc", "1abc", "a/b"]) {
    assert.equal((await tokenadeLookup(fn, REPO, bad)).status, "invalid", `refused: ${JSON.stringify(bad)}`);
  }
  assert.equal(calls.length, 0, "no subprocess for an unsafe name");
});

test("a Unicode identifier is a valid name; a leading dash never is", async () => {
  const { fn, calls } = stubExec({ query: QUERY_PAYLOAD });
  assert.equal((await tokenadeLookup(fn, REPO, "見出し")).status, "ok", "non-ASCII identifiers resolve");
  assert.deepEqual(calls[0]!.args, ["query", "見出し", "--json"]);
  assert.equal((await tokenadeLookup(fn, REPO, "-見出し")).status, "invalid");
});

test("a malformed query payload is a failed lookup", async () => {
  assert.equal((await tokenadeLookup(stubExec({ query: "not json at all" }).fn, REPO, "x")).status, "failed");
  // A well-formed JSON object that lacks `hits` is a failed answer, not
  // a symbol the index does not know.
  assert.equal((await tokenadeLookup(stubExec({ query: {} }).fn, REPO, "x")).status, "failed");
});

test("lookup separates a missing symbol from a failed call", async () => {
  const missing = stubExec({ query: { count: 0, hits: [], callers: [], callers_total: 0 } });
  assert.equal((await tokenadeLookup(missing.fn, REPO, "x")).status, "not-found");
  const failed = stubExec({ query: { stdout: "", exitCode: 1 } });
  assert.equal((await tokenadeLookup(failed.fn, REPO, "x")).status, "failed");
  const ok = stubExec({ query: QUERY_PAYLOAD });
  assert.equal((await tokenadeLookup(ok.fn, REPO, "buildTokenadeIndex")).status, "ok");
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
  const result = await tokenadeAffectedTests(
    fn,
    REPO,
    ["src/a.ts", "src/deleted.ts"],
    checkoutWithout("src/deleted.ts"),
  );
  // The CLI exits 1 on any missing path, so the deleted one is never named.
  assert.deepEqual(calls[0]!.args, ["impact", "src/a.ts", "--json"]);
  assert.deepEqual(result.tests, ["src/a.test.ts"]);
  assert.deepEqual(result.deleted, ["src/deleted.ts"]);
  assert.equal(result.status, "ok");
});

test("a deletion-only change reports the omitted source files", async () => {
  const { fn, calls } = stubExec({});
  const result = await tokenadeAffectedTests(fn, REPO, ["src/deleted.ts"], checkoutWithout("src/deleted.ts"));
  assert.equal(calls.length, 0, "no impact call with only deleted paths");
  assert.deepEqual(result.tests, []);
  assert.deepEqual(result.deleted, ["src/deleted.ts"]);
  assert.equal(result.status, "ok");
});

test("a stat error on a changed file fails the lookup instead of dropping it", async () => {
  // EACCES is not a deletion. Reporting the rest as complete would hide
  // this file's tests.
  const eacces = {
    stat: async () => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    },
  };
  const { fn } = stubExec({ impact: { dependents: ["src/a.test.ts"] } });
  const result = await tokenadeAffectedTests(fn, REPO, ["src/a.ts"], eacces);
  assert.deepEqual(result.tests, []);
  assert.equal(result.status, "failed");
});

test("a seam with no stat keeps every changed path", async () => {
  const { fn, calls } = stubExec({
    impact: {
      files: [
        { file: "src/a.ts", dependents: ["src/a.test.ts"] },
        { file: "src/b.ts", dependents: ["src/b.test.ts"] },
      ],
    },
  });
  const result = await tokenadeAffectedTests(fn, REPO, ["src/a.ts", "src/b.ts"], {} as never);
  assert.deepEqual(calls[0]!.args, ["impact", "src/a.ts", "src/b.ts", "--json"]);
  assert.deepEqual(result.tests, ["src/a.test.ts", "src/b.test.ts"], "assumed paths are still queried");
});

test("affected tests: a single file's dependents, narrowed to test paths", async () => {
  const { fn, calls } = stubExec({
    impact: {
      dependents: ["src/lib/git.test.ts", "src/lib/workflow.ts", "src/lib/workflow.test.ts"],
      dependent_count: 3,
    },
  });
  const result = await tokenadeAffectedTests(fn, REPO, ["src/lib/git.ts"], presentFs);
  assert.deepEqual(result.tests, ["src/lib/git.test.ts", "src/lib/workflow.test.ts"]);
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
  const result = await tokenadeAffectedTests(fn, REPO, ["src/a.ts", "src/b.ts"], presentFs);
  assert.deepEqual(result.tests, ["src/a.test.ts", "tests/b_spec.rb"]);
});

test("affected tests include changed test files themselves, once", async () => {
  // The dependents list deliberately does NOT name the changed test, so
  // this fails if the "a changed test is its own test" line is removed.
  const { fn } = stubExec({
    impact: {
      files: [
        { file: "src/git.test.ts", dependents: [] },
        { file: "src/git.ts", dependents: [] },
      ],
    },
  });
  const result = await tokenadeAffectedTests(fn, REPO, ["src/git.test.ts", "src/git.ts"], presentFs);
  assert.deepEqual(result.tests, ["src/git.test.ts"]);
});

test("a changed test that also appears in dependents is listed once", async () => {
  // The inclusion and the dependents path can both name the same test.
  const { fn } = stubExec({ impact: { dependents: ["src/git.test.ts", "src/git.test.ts"] } });
  const result = await tokenadeAffectedTests(fn, REPO, ["src/git.test.ts"], presentFs);
  assert.deepEqual(result.tests, ["src/git.test.ts"]);
});

test("a malformed impact payload is a failed lookup, not an empty answer", async () => {
  // `{}` exits 0 but carries no dependents field. Reporting that as a
  // complete answer would reproduce the partial-answer bug.
  const { fn } = stubExec({ impact: {} });
  const result = await tokenadeAffectedTests(fn, REPO, ["src/a.test.ts"], presentFs);
  assert.deepEqual(result.tests, []);
  assert.equal(result.status, "failed");
});

test("a multi-file impact answer that omits a queried file is failed", async () => {
  const { fn } = stubExec({
    impact: { files: [{ file: "src/a.ts", dependents: ["src/a.test.ts"] }] },
  });
  const result = await tokenadeAffectedTests(fn, REPO, ["src/a.ts", "src/b.ts"], presentFs);
  assert.deepEqual(result.tests, []);
  assert.equal(result.status, "failed");
});

test("a dependents array with a non-string entry is failed, not filtered", async () => {
  const { fn } = stubExec({ impact: { dependents: ["src/a.test.ts", 7] } });
  const result = await tokenadeAffectedTests(fn, REPO, ["src/a.ts"], presentFs);
  assert.deepEqual(result.tests, []);
  assert.equal(result.status, "failed");
});

test("a very large dependents list is bounded without throwing", async () => {
  // Spreading this into `push` would exceed the argument limit.
  const dependents = Array.from({ length: 130_000 }, (_, i) => `src/f${i}.ts`);
  const { fn } = stubExec({ impact: { dependents } });
  const result = await tokenadeAffectedTests(fn, REPO, ["src/a.ts"], presentFs);
  assert.equal(result.status, "ok");
  assert.deepEqual(result.tests, []);
});

test("a failed impact call reports no tests, even when the PR edits a test", async () => {
  // A partial answer would claim the changed test was the whole affected
  // set. The failure is reported instead.
  const { fn } = stubExec({ impact: { stdout: "", exitCode: 2 } });
  const result = await tokenadeAffectedTests(fn, REPO, ["src/a.test.ts"], presentFs);
  assert.deepEqual(result.tests, []);
  assert.equal(result.status, "failed");
});

test("affected tests: no changed files means no subprocess", async () => {
  const { fn, calls } = stubExec({});
  const result = await tokenadeAffectedTests(fn, REPO, [], presentFs);
  assert.deepEqual(result.tests, []);
  assert.equal(result.inputCapped, false);
  assert.equal(calls.length, 0);
});

test("a flag-shaped path is prefixed, never passed as a flag", async () => {
  const { fn, calls } = stubExec({
    impact: {
      files: [
        { file: "./--stdin", dependents: [] },
        { file: "src/a.ts", dependents: [] },
      ],
    },
  });
  const result = await tokenadeAffectedTests(fn, REPO, ["--stdin", "src/a.ts"], presentFs);
  assert.deepEqual(calls[0]!.args, ["impact", "./--stdin", "src/a.ts", "--json"]);
  assert.equal(result.status, "ok");
});

test("a changed set past the query cap says so and keeps its test files", async () => {
  const changed = Array.from({ length: AFFECTED_FILES_CAP + 1 }, (_, i) => `src/f${i}.ts`);
  changed.push("src/late.test.ts");
  const queried = changed.slice(0, AFFECTED_FILES_CAP);
  const { fn, calls } = stubExec({
    impact: { files: queried.map((file) => ({ file, dependents: [] })) },
  });
  const result = await tokenadeAffectedTests(fn, REPO, changed, presentFs);
  assert.equal(result.inputCapped, true, "the tail must be reported, not silently dropped");
  assert.deepEqual(result.tests, ["src/late.test.ts"], "a changed test past the cap is still included");
  assert.equal(result.status, "ok");
  // impact + the capped files + --json.
  assert.equal(calls[0]!.args.length, AFFECTED_FILES_CAP + 2);
});

test("the affected-test answer recognises test layouts and only those", async () => {
  const testPaths = [
    "src/lib/git.test.ts",
    "src/lib/git.spec.tsx",
    "pkg/git_test.go",
    "tests/test_git.py",
    "src/__tests__/git.ts",
    "test/git_spec.rb",
    "spec/git_spec.rb",
    "tests/helpers.ts",
  ];
  for (const p of testPaths) {
    const { fn } = stubExec({ impact: { dependents: [] } });
    const result = await tokenadeAffectedTests(fn, REPO, [p], presentFs);
    assert.deepEqual(result.tests, [p], p);
  }
  const nonTestPaths = [
    "src/lib/git.ts",
    "src/lib/latest.ts",
    "src/contest/index.ts",
    "docs/testing.md",
    "src/lib/testing-utils.ts",
  ];
  for (const p of nonTestPaths) {
    const { fn } = stubExec({ impact: { dependents: [] } });
    const result = await tokenadeAffectedTests(fn, REPO, [p], presentFs);
    assert.deepEqual(result.tests, [], p);
  }
});

// --- briefing -----------------------------------------------------------

/** A query stub keyed by symbol: a file, "missing", or "fail". */
function queryBySymbol(map: Record<string, { file: string } | "missing" | "fail">) {
  const calls: { cmd: string; args: string[] }[] = [];
  const fn = async (cmd: string, args: string[]) => {
    calls.push({ cmd, args });
    if (cmd !== "tokenade" || args[0] !== "query") return { stdout: "", exitCode: 0 };
    const entry = map[args[1] ?? ""];
    if (entry === "fail") return { stdout: "", exitCode: 1 };
    if (!entry || entry === "missing") {
      return {
        stdout: JSON.stringify({ count: 0, hits: [], callers: [], callers_total: 0 }),
        exitCode: 0,
      };
    }
    return {
      stdout: JSON.stringify({
        count: 1,
        hits: [{ kind: "fn", name: args[1], file: entry.file, line: 5 }],
        callers: [],
        callers_total: 0,
      }),
      exitCode: 0,
    };
  };
  return { fn: fn as never, calls };
}

test("briefing renders definitions with caller counts and paths, never source", async () => {
  const { fn } = stubExec({ query: QUERY_PAYLOAD });
  const b = await buildTokenadeBriefing(fn, REPO, ["src/lib/buildTokenadeIndex.ts"], 937);
  assert.ok(b);
  assert.equal(b.symbolCount, 1);
  assert.match(b.text, /^<code-graph>/);
  assert.match(b.text, /buildTokenadeIndex \(src\/lib\/buildTokenadeIndex\.ts:320\)/);
  assert.match(b.text, /7 callers: src\/lib\/init_mode\.ts, src\/lib\/workflow\.ts/);
  assert.match(b.text, /<\/code-graph>$/);
  assert.match(b.text, /937 files/);
  assert.doesNotMatch(b.text, /callees/i, "no callee claims: the index does not report them");
});

test("briefing keeps a definition only when it is in the changed file", async () => {
  // A name-keyed query can return `parse` from anywhere. Presenting an
  // unrelated file's `parse` as context for this PR is wrong.
  const { fn } = queryBySymbol({
    parse: { file: "src/other/parse.ts" },
  });
  assert.equal(await buildTokenadeBriefing(fn, REPO, ["src/parse.ts"], 10), null);
});

test("briefing does not mix definitions from another file into a resolved symbol", async () => {
  const calls: string[][] = [];
  const fn = async (_cmd: string, args: string[]) => {
    calls.push(args);
    return {
      stdout: JSON.stringify({
        count: 2,
        hits: [
          { kind: "fn", name: "parse", file: "src/parse.ts", line: 4 },
          { kind: "fn", name: "parse", file: "src/other/parse.ts", line: 9 },
        ],
        callers: [
          { name: "useA", file: "src/useA.ts", line: 2 },
          { name: "useOther", file: "src/other/useOther.ts", line: 3 },
        ],
        callers_total: 2,
      }),
      exitCode: 0,
    };
  };
  const b = await buildTokenadeBriefing(fn as never, REPO, ["src/parse.ts"], 10);
  assert.ok(b);
  assert.match(b.text, /\(src\/parse\.ts:4\)/);
  assert.doesNotMatch(b.text, /src\/other\/parse\.ts/);
  // Callers are name-keyed by the CLI, so no caller path is shown: one
  // belongs to this definition and one to the other, and the index
  // cannot tell them apart.
  assert.match(b.text, /callers not attributable: the name has 2 definitions/);
  assert.doesNotMatch(b.text, /src\/useA\.ts/);
  assert.doesNotMatch(b.text, /src\/other\/useOther\.ts/);
});

test("briefing says when every lookup failed instead of returning null", async () => {
  const { fn } = queryBySymbol({ a: "fail", b: "fail" });
  const b = await buildTokenadeBriefing(fn, REPO, ["src/a.ts", "src/b.ts"], 10);
  assert.ok(b, "an all-failed run must not read as a repo with no structure");
  assert.equal(b.symbolCount, 0);
  assert.equal(b.failedQueries, 2);
  assert.match(b.text, /Structural context is unavailable/);
  assert.match(b.text, /2 symbol lookup\(s\) failed/);
});

test("briefing distinguishes a missing symbol from a failed lookup", async () => {
  const { fn } = queryBySymbol({
    a: { file: "src/a.ts" },
    b: "missing",
    c: "fail",
  });
  const b = await buildTokenadeBriefing(fn, REPO, ["src/a.ts", "src/b.ts", "src/c.ts"], 10);
  assert.ok(b);
  assert.equal(b.unresolved, 1);
  assert.equal(b.failedQueries, 1);
  assert.match(b.text, /1 changed file\(s\) had no matching symbol/);
  assert.match(b.text, /1 lookup\(s\) failed, so this context is partial/);
});

test("briefing is null when nothing resolves", async () => {
  const { fn } = queryBySymbol({ nothing: "missing" });
  assert.equal(await buildTokenadeBriefing(fn, REPO, ["src/lib/nothing.ts"], 10), null);
});

test("briefing with no changed symbol skips the subprocess entirely", async () => {
  const { fn, calls } = stubExec({});
  assert.equal(await buildTokenadeBriefing(fn, REPO, ["package.json"], 10), null);
  assert.equal(calls.length, 0);
});

test("briefing never exceeds its byte cap and still closes its tag", async () => {
  // Many resolvable symbols with long paths: the cap must hold.
  const longDir = "deeply/nested/".repeat(30);
  const changed = Array.from({ length: 40 }, (_, i) => `src/module${i}/${longDir}feature${i}.ts`);
  const map: Record<string, { file: string }> = {};
  for (const f of changed) {
    const symbol = f.split("/").pop()!.replace(/\.[^.]+$/, "");
    map[symbol] = { file: f };
  }
  const { fn } = queryBySymbol(map);
  const b = await buildTokenadeBriefing(fn, REPO, changed, 1);
  assert.ok(b);
  assert.ok(Buffer.byteLength(b.text) <= TOKENADE_BRIEFING_CAP_BYTES, "within the cap");
  assert.match(b.text, /briefing truncated/);
  assert.match(b.text, /<\/code-graph>$/, "the closed form survives the cut");
});

test("basenameSymbolCandidates pairs each candidate with the file that named it", () => {
  assert.deepEqual(
    basenameSymbolCandidates(["src/a/git.ts", "src/b/git.test.ts", "package.json", "README.md", "src/index.ts"]),
    [
      { symbol: "git", file: "src/a/git.ts" },
      { symbol: "git.test", file: "src/b/git.test.ts" },
    ],
  );
  // Two directories with the same basename are two candidates, not one.
  assert.deepEqual(
    basenameSymbolCandidates(["src/a/git.ts", "src/b/git.ts"]),
    [
      { symbol: "git", file: "src/a/git.ts" },
      { symbol: "git", file: "src/b/git.ts" },
    ],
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
