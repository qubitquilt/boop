// BOOP-297: deterministic file selection tests.
//
// The selector is a pure function, so most of this file pins the
// ordering contract and the two invariants the ticket calls
// load-bearing: secrets are never re-admitted by an include, and a
// deleted file is never dispatched. The collector and rule-loader
// tests use the same fake-execFile / fake-fs shape the other lib tests
// use, so no real git or disk is touched.
//
// Module layout: the pure decision + renderers live in
// selection.ts, the built-in policy tables + rule loader in
// selection_rules.ts, and the git collector + runSelection in
// selection_collect.ts.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  expandBraces,
  globToRegExp,
  matchGlobs,
  hasSelectionFooter,
  previewExitCode,
  renderPreviewTable,
  renderSelectionBlock,
  renderSelectionDegradedNote,
  renderSelectionFooter,
  SELECTION_FOOTER_MARKER,
  selectFiles,
  type SelectionInput,
  type SelectionOptions,
} from "./selection.ts";
import {
  DEFAULT_MAX_LINES_PER_FILE,
  loadReviewRules,
} from "./selection_rules.ts";
import {
  collectSelectionInputs,
  runSelection,
} from "./selection_collect.ts";
import type { ExecFileLike, FsLike } from "../types.ts";
import { compareCodeUnit } from "./strings.ts";

function input(
  path: string,
  extra: { added?: number; deleted?: number; binary?: boolean; status?: string } = {},
): SelectionInput {
  const { added = 1, deleted = 0, binary = false, status = "M" } = extra;
  return { path, size: { added, deleted, binary }, status };
}

const NO_RULES: SelectionOptions = { include: [], exclude: [] };

test("review: a normal source file is reviewed", () => {
  const [d] = selectFiles([input("src/app.ts")], NO_RULES);
  assert.equal(d!.willReview, true);
  assert.equal(d!.reason, "review");
});

test("binary beats every later gate", () => {
  const [d] = selectFiles(
    [input("node_modules/x/logo.png", { binary: true })],
    NO_RULES,
  );
  assert.equal(d!.reason, "binary");
  assert.equal(d!.willReview, false);
});

test("secret path is never re-admitted by a user include", () => {
  const rules: SelectionOptions = { include: [".env*", "**/*.pem"], exclude: [] };
  const [env] = selectFiles([input(".env.production")], rules);
  const [pem] = selectFiles([input("certs/server.pem")], rules);
  assert.equal(env!.reason, "secret");
  assert.equal(env!.willReview, false);
  assert.equal(pem!.reason, "secret");
  assert.equal(pem!.willReview, false);
});

test("user_exclude wins over user_include", () => {
  const rules: SelectionOptions = {
    include: ["src/**"],
    exclude: ["src/generated/**"],
  };
  const [d] = selectFiles([input("src/generated/x.ts")], rules);
  assert.equal(d!.reason, "user_exclude");
});

test("user_include bypasses unsupported_ext and default_exclude", () => {
  const rules: SelectionOptions = {
    include: ["assets/logo.bin", "dist/keep.js"],
    exclude: [],
  };
  const [bin] = selectFiles([input("assets/logo.bin")], rules);
  const [dist] = selectFiles([input("dist/keep.js")], rules);
  assert.equal(bin!.reason, "user_include");
  assert.equal(bin!.willReview, true);
  assert.equal(dist!.reason, "user_include");
  assert.equal(dist!.willReview, true);
});

test("deleted outranks an explicit include (nothing new to review)", () => {
  const rules: SelectionOptions = { include: ["src/old.ts"], exclude: [] };
  const [d] = selectFiles([input("src/old.ts", { status: "D" })], rules);
  assert.equal(d!.reason, "deleted");
  assert.equal(d!.willReview, false);
});

test("unsupported extension is dropped", () => {
  const [d] = selectFiles([input("assets/thing.bin")], NO_RULES);
  assert.equal(d!.reason, "unsupported_ext");
});

test("default excludes cover generated, vendored, snapshots, and lockfiles", () => {
  const cases = [
    "dist/app.min.js",
    "package-lock.json",
    "vendor/lib/x.go",
    "src/__snapshots__/a.js",
    "repo/fixtures/data.json",
    "coverage/index.html",
  ];
  for (const p of cases) {
    const [d] = selectFiles([input(p)], NO_RULES);
    assert.equal(d!.willReview, false, `${p} should be excluded`);
    assert.equal(d!.reason, "default_exclude", `${p} reason`);
  }
  // An unsupported extension is dropped before the default globs run, so
  // a `.snap` reports unsupported_ext rather than default_exclude. Either
  // way it is not reviewed.
  const [snap] = selectFiles([input("src/__snapshots__/a.snap")], NO_RULES);
  assert.equal(snap!.willReview, false);
});

test("tests are NOT default-excluded (the test lens keeps working)", () => {
  for (const p of ["src/app.test.ts", "internal/store/store_test.go", "spec/x_spec.rb"]) {
    const [d] = selectFiles([input(p)], NO_RULES);
    assert.equal(d!.willReview, true, `${p} should be reviewed`);
    assert.equal(d!.reason, "review");
  }
});

test("too_large gates a diff over the line ceiling", () => {
  const [big] = selectFiles(
    [input("src/huge.go", { added: DEFAULT_MAX_LINES_PER_FILE, deleted: 1 })],
    NO_RULES,
  );
  assert.equal(big!.reason, "too_large");
  const [ok] = selectFiles(
    [input("src/ok.go", { added: DEFAULT_MAX_LINES_PER_FILE })],
    NO_RULES,
  );
  assert.equal(ok!.willReview, true);
});

test("custom maxLinesPerFile is honoured", () => {
  const [d] = selectFiles(
    [input("src/x.ts", { added: 10 })],
    { include: [], exclude: [], maxLinesPerFile: 5 },
  );
  assert.equal(d!.reason, "too_large");
});

test("expandBraces expands a single group recursively", () => {
  assert.deepEqual(expandBraces("*.{ts,tsx}"), ["*.ts", "*.tsx"]);
  assert.deepEqual(expandBraces("a/{b,c}/d"), ["a/b/d", "a/c/d"]);
  assert.deepEqual(expandBraces("plain"), ["plain"]);
});

test("globToRegExp: globstar matches zero or more directories", () => {
  const re = globToRegExp("**/fixtures/**");
  assert.equal(re.test("fixtures/a.json"), true);
  assert.equal(re.test("src/fixtures/a.json"), true);
  assert.equal(re.test("src/other/a.json"), false);
});

test("globToRegExp: a bare glob matches at any depth", () => {
  const re = globToRegExp("*.lock");
  assert.equal(re.test("Cargo.lock"), true);
  assert.equal(re.test("sub/dir/Cargo.lock"), true);
  assert.equal(re.test("sub/dir/Cargo.txt"), false);
});

test("globToRegExp is case-insensitive", () => {
  assert.equal(globToRegExp("*.min.js").test("App.MIN.JS"), true);
});

test("matchGlobs returns the matched glob for the footer detail", () => {
  assert.equal(matchGlobs("dist/x.js", ["dist/**"]), "dist/**");
  assert.equal(matchGlobs("src/x.ts", ["dist/**"]), null);
});

// --- collection ---------------------------------------------------------
//
// BOOP-358: the collector takes the review scope. The file set is
// the scope's; the collector reads the diff metadata to enrich it.

const execScript = (script: Record<string, string>): ExecFileLike =>
  (async (cmd: string, args: string[]) => {
    const key = `${cmd} ${args.join(" ")}`;
    const out = script[key];
    if (out === undefined) return { stdout: "", stderr: "not mocked", exitCode: 128 };
    return { stdout: out, stderr: "", exitCode: 0 };
  }) as ExecFileLike;

const NUMSTAT_KEY =
  "git -c core.quotePath=false diff --no-renames --numstat base...head";
const NAMESTATUS_KEY =
  "git -c core.quotePath=false diff --no-renames --name-status base...head";

/** A scope over the given range and file set. */
function scopeOf(range: string, changedFiles: string[]) {
  return { range, changedFiles, crossChecked: false };
}

test("collectSelectionInputs parses numstat + name-status and marks binary", async () => {
  const execFile = execScript({
    [NUMSTAT_KEY]: "3\t1\tsrc/app.ts\n-\t-\tassets/logo.png\n0\t4\tsrc/old.ts\n",
    [NAMESTATUS_KEY]: "M\tsrc/app.ts\nM\tassets/logo.png\nD\tsrc/old.ts\n",
  });
  const scope = scopeOf("base...head", ["src/app.ts", "assets/logo.png", "src/old.ts"]);
  const { range, inputs } = await collectSelectionInputs(execFile, "/repo", scope);
  assert.equal(range, "base...head");
  const byPath = Object.fromEntries(inputs.map((i) => [i.path, i]));
  assert.deepEqual(byPath["src/app.ts"], {
    path: "src/app.ts",
    size: { added: 3, deleted: 1, binary: false },
    status: "M",
  });
  assert.equal(byPath["assets/logo.png"]!.size!.binary, true);
  assert.equal(byPath["src/old.ts"]!.status, "D");
  assert.equal(byPath["src/old.ts"]!.size!.deleted, 4);
});

test("collectSelectionInputs takes the file set from the scope, not from the metadata", async () => {
  // The scope owns the changed-file set. A path the metadata names
  // but the scope does not is not part of the PR's changes — it is
  // the old side of a rename — and it is not reviewed.
  const execFile = execScript({
    [NUMSTAT_KEY]: "1\t0\tsrc/new.ts\n0\t9\tsrc/old.ts\n",
    [NAMESTATUS_KEY]: "A\tsrc/new.ts\nD\tsrc/old.ts\n",
  });
  const scope = scopeOf("base...head", ["src/new.ts"]);
  const { inputs } = await collectSelectionInputs(execFile, "/repo", scope);
  assert.deepEqual(inputs.map((i) => i.path), ["src/new.ts"]);
});

test("collectSelectionInputs keeps the scope's files when the metadata read fails", async () => {
  // An unknown size is not a large file, an unknown status is not a
  // deleted one. Doubt reviews MORE, never less.
  const execFile = execScript({});
  const scope = scopeOf("base...head", ["src/app.ts"]);
  const { range, inputs } = await collectSelectionInputs(execFile, "/repo", scope);
  assert.equal(range, "base...head");
  // Unknown, not zero: a failed read must not stamp a confident size
  // or status on every file in scope.
  assert.deepEqual(inputs, [{ path: "src/app.ts" }]);
  const [decision] = selectFiles(inputs, NO_RULES);
  assert.equal(decision!.willReview, true, "an unknown file is still reviewed");
  assert.equal(
    decision!.changedLines,
    undefined,
    "an unknown size must not reach the planner as a measured zero",
  );
});

test("a measured empty file keeps a zero size, not an unknown one", () => {
  // The other half of the unknown-versus-zero rule: a real
  // `{ added: 0, deleted: 0 }` is a measurement, and the planner
  // must receive it as 0. An `if (!size || total === 0)` guard would
  // turn this file back into an unsized one.
  const [decision] = selectFiles([input("src/empty.ts", { added: 0, deleted: 0 })], NO_RULES);
  assert.equal(decision!.willReview, true);
  assert.equal(decision!.changedLines, 0);
});

test("a changed file with no numstat entry is logged and stays in scope", async () => {
  // Zero is not a safe size default. The file must not
  // sail past the too_large gate invisibly — it is logged, and the
  // repo's "doubt reviews more, never less" invariant keeps it in
  // scope.
  const execFile = execScript({
    [NUMSTAT_KEY]: "1\t0\tsrc/app.ts\n",
    [NAMESTATUS_KEY]: "M\tsrc/app.ts\nM\tsrc/mystery.ts\n",
  });
  const scope = scopeOf("base...head", ["src/app.ts", "src/mystery.ts"]);
  const errors: unknown[] = [];
  const errlog = () => errors.push(1);
  const { inputs } = await collectSelectionInputs(execFile, "/repo", scope, errlog);
  assert.equal(inputs.length, 2);
  assert.equal(errors.length, 1);
  const [d] = selectFiles(
    [inputs.find((i) => i.path === "src/mystery.ts")!],
    NO_RULES,
  );
  assert.equal(d!.willReview, true);
});

// --- rule loading -------------------------------------------------------

function fsWithFiles(files: Record<string, string>): FsLike {
  return {
    readFile: async (p: string) => {
      if (p in files) return files[p]!;
      const err = new Error("ENOENT") as Error & { code?: string };
      err.code = "ENOENT";
      throw err;
    },
  } as unknown as FsLike;
}

test("loadReviewRules reads .boop/review.yaml include/exclude", async () => {
  const fs = fsWithFiles({
    "/repo/.boop/review.yaml":
      'version: 1\ninclude:\n  - "src/legacy/**"\nexclude:\n  - "*.min.js"\nmax_lines_per_file: 42\n',
  });
  const rules = await loadReviewRules(fs, "/repo", {});
  assert.deepEqual(rules.include, ["src/legacy/**"]);
  assert.deepEqual(rules.exclude, ["*.min.js"]);
  assert.equal(rules.maxLinesPerFile, 42);
});

test("loadReviewRules: env override replaces the file lists", async () => {
  const fs = fsWithFiles({
    "/repo/.boop/review.yaml": 'include:\n  - "from/file"\nexclude:\n  - "x"\n',
  });
  const rules = await loadReviewRules(fs, "/repo", {
    BOOP_REVIEW_INCLUDE: "a/**",
    BOOP_REVIEW_EXCLUDE: "",
  });
  assert.deepEqual(rules.include, ["a/**"]);
  assert.deepEqual(rules.exclude, []);
});

test("loadReviewRules: a missing file is normal, a corrupt one is ignored", async () => {
  const missing = await loadReviewRules(fsWithFiles({}), "/repo", {});
  assert.deepEqual(missing.include, []);
  const corrupt = await loadReviewRules(
    fsWithFiles({ "/repo/.boop/review.yaml": ":::not yaml::: {" }),
    "/repo",
    {},
  );
  assert.deepEqual(corrupt.include, []);
});

// --- runSelection + rendering -------------------------------------------

const RUN_EXEC = execScript({
  [NUMSTAT_KEY]: "2\t0\tsrc/app.ts\n-\t-\tlogo.png\n3\t0\tdist/bundle.js\n",
  [NAMESTATUS_KEY]: "M\tsrc/app.ts\nM\tlogo.png\nM\tdist/bundle.js\n",
});

test("runSelection end-to-end classifies and separates reviewed from excluded", async () => {
  const result = await runSelection({
    execFile: RUN_EXEC,
    fs: fsWithFiles({}),
    repoDir: "/repo",
    scope: scopeOf("base...head", ["src/app.ts", "logo.png", "dist/bundle.js"]),
    env: {},
  });
  assert.deepEqual(result.reviewedPaths, ["src/app.ts"]);
  assert.deepEqual(
    result.excludedDecisions.map((d) => d.path).sort(compareCodeUnit),
    ["dist/bundle.js", "logo.png"],
  );
});

test("runSelection reviews the scope's files when git refuses the metadata read", async () => {
  const result = await runSelection({
    execFile: execScript({}),
    fs: fsWithFiles({}),
    repoDir: "/repo",
    scope: scopeOf("base...head", ["src/app.ts"]),
    env: {},
  });
  assert.equal(result.range, "base...head");
  assert.deepEqual(result.reviewedPaths, ["src/app.ts"]);
});

test("renderSelectionFooter names skipped files and why, and is empty when nothing skipped", async () => {
  const result = await runSelection({
    execFile: execScript({
      [NUMSTAT_KEY]: "1\t0\tsrc/app.ts\n",
      [NAMESTATUS_KEY]: "M\tsrc/app.ts\n",
    }),
    fs: fsWithFiles({}), repoDir: "/repo", scope: scopeOf("base...head", ["src/app.ts"]), env: {},
  });
  assert.equal(renderSelectionFooter(result), "");

  const withSkip: typeof result = {
    ...result,
    decisions: [
      ...result.decisions,
      ...selectFiles([input("dist/x.js")], NO_RULES),
    ],
    excludedDecisions: selectFiles([input("dist/x.js")], NO_RULES),
  };
  const footer = renderSelectionFooter(withSkip);
  assert.match(footer, new RegExp(SELECTION_FOOTER_MARKER.replace(/\*/g, "\\*")));
  assert.match(footer, /dist\/x\.js/);
  assert.match(footer, /default-excluded/);
});

test("renderSelectionDegradedNote explains the degraded run", () => {
  const note = renderSelectionDegradedNote("git could not diff any candidate range (a...b)");
  assert.match(note, new RegExp(SELECTION_FOOTER_MARKER.replace(/\*/g, "\\*")));
  assert.match(note, /did not run/);
  assert.match(note, /Every changed file was in scope/);
  // The note and the footer share the marker, so the summary stage's
  // dedupe guard covers both.
  assert.equal(renderSelectionDegradedNote("x").includes(SELECTION_FOOTER_MARKER), true);
});

test("hasSelectionFooter matches only the rendered blockquote line", () => {
  assert.equal(hasSelectionFooter("> **Coverage:** 1 of 2 changed files reviewed."), true);
  assert.equal(hasSelectionFooter("  > **Coverage:** indented blockquote"), true);
  // Bare marker in narrator prose must NOT suppress the real footer.
  assert.equal(hasSelectionFooter("I checked **Coverage:** only."), false);
  assert.equal(hasSelectionFooter("**Coverage:** at line start, no blockquote"), false);
  assert.equal(hasSelectionFooter(""), false);
});

test("previewExitCode: 0 for a healthy or empty range, 1 for unresolved", () => {
  assert.equal(previewExitCode(true), 0);
  assert.equal(previewExitCode(false), 1);
});

test("renderPreviewTable marks each file and summarises the count", async () => {
  const result = await runSelection({
    execFile: execScript({
      [NUMSTAT_KEY]: "1\t0\tsrc/a.ts\n-\t-\tbin.dat\n",
      [NAMESTATUS_KEY]: "M\tsrc/a.ts\nM\tbin.dat\n",
    }),
    fs: fsWithFiles({}), repoDir: "/repo", scope: scopeOf("base...head", ["src/a.ts", "bin.dat"]), env: {},
  });
  const out = renderPreviewTable(result);
  assert.match(out, /\[x\] src\/a\.ts/);
  assert.match(out, /\[ \] bin\.dat/);
  assert.match(out, /1 of 2 files will be reviewed/);
});

test("renderPreviewTable renders a healthy empty range without erroring", async () => {
  const result = await runSelection({
    execFile: execScript({
      [NUMSTAT_KEY]: "",
      [NAMESTATUS_KEY]: "",
    }),
    fs: fsWithFiles({}), repoDir: "/repo", scope: scopeOf("base...head", []), env: {},
  });
  assert.equal(renderPreviewTable(result), "(no changed files in range)");
});

test("renderSelectionBlock lists reviewed files and notes skipped ones", async () => {
  const result = await runSelection({
    execFile: execScript({
      [NUMSTAT_KEY]: "1\t0\tsrc/a.ts\n1\t0\tdist/x.js\n",
      [NAMESTATUS_KEY]: "M\tsrc/a.ts\nM\tdist/x.js\n",
    }),
    fs: fsWithFiles({}), repoDir: "/repo", scope: scopeOf("base...head", ["src/a.ts", "dist/x.js"]), env: {},
  });
  const block = renderSelectionBlock(result);
  assert.match(block, /## Review scope/);
  assert.match(block, /- src\/a\.ts/);
  assert.doesNotMatch(block, /- dist\/x\.js/);
  assert.match(block, /1 other changed file was skipped/);
});

test("renderSelectionBlock tells the model when everything was excluded", () => {
  const decisions = selectFiles([input("dist/x.js"), input("bin.dat")], NO_RULES);
  const result = {
    range: "r",
    decisions,
    reviewedPaths: [],
    excludedDecisions: decisions,
  };
  const block = renderSelectionBlock(result);
  assert.match(block, /All 2 changed files were skipped/);
  assert.match(block, /Report no findings/);
});