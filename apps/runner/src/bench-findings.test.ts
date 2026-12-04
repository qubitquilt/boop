// Tests for the ReviewBench findings-file contract (BOOP-384).
//
// The valid-file fixtures are serializer OUTPUT, not hand-written
// JSON: every "valid" case below runs serializeBenchFindings over
// inline-comment rows first, so a serializer change that breaks the
// contract fails here as a validation failure, not as a fixture
// drift. Test names carry the contract rule each one pins.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runBenchAdapter } from "./bench-adapter.ts";
import {
  findingsKey,
  normalizeBenchPath,
  serializeBenchFindings,
  validateBenchFindingsFile,
  type BenchFindingsFile,
  type BenchPrIdentity,
} from "./bench-findings.ts";
import type { Finding, InlineComment, State } from "./types.ts";
import { narratorTagIndex, narratorTagToCanonicalId } from "./lib/summary_reconcile.ts";

const REPO = "https://github.com/PierreJanineh/TechDebtMCP";
const BASE = "ea0385c7349bbaee04456c57bf0ec3f217d63532";
const HEAD = "16a54f0f85a9091f220418850eac6b4122782be5";
const AGENT = "boop";

const identity: BenchPrIdentity = { repo: REPO, prNumber: 135, base: BASE, head: HEAD };

function inline(overrides: Partial<InlineComment>): InlineComment {
  return { path: "src/core/customRulesEngine.ts", line: 153, body: "The cap is not enforced.", ...overrides };
}

function serialize(inlines: InlineComment[], timeInMs?: number): BenchFindingsFile {
  return serializeBenchFindings({ identity, agent: AGENT, inlineComments: inlines, timeInMs }).file;
}

// --- serialization ---------------------------------------------------------

test("an anchored inline becomes one finding row with the narrator's line as the range", () => {
  const file = serialize([inline({ path: "src/pool.ts", line: 42, body: "Race: conns is read without the mutex." })]);
  assert.deepEqual(file.findings, [
    {
      file: "src/pool.ts",
      start_line: 42,
      end_line: 42,
      message: "Race: conns is read without the mutex.",
      producer: AGENT,
    },
  ]);
});

test("endLine wider than line serializes the full snippet window as the range", () => {
  const file = serialize([inline({ line: 42, endLine: 45 })]);
  assert.equal(file.findings[0]?.start_line, 42);
  assert.equal(file.findings[0]?.end_line, 45);
});

test("an endLine below start_line clamps to the start (never an inverted range)", () => {
  const file = serialize([inline({ line: 42, endLine: 40 })]);
  assert.equal(file.findings[0]?.end_line, 42);
});

test("pr identity rides verbatim: repo URL, pr_number, base, head", () => {
  const file = serialize([inline({})]);
  assert.deepEqual(file.pr, { repo: REPO, pr_number: 135, base: BASE, head: HEAD });
});

test("agent names the file and producer names every finding row", () => {
  const file = serialize([inline({}), inline({ path: "src/other.ts", line: 9 })]);
  assert.equal(file.agent, AGENT);
  for (const f of file.findings) assert.equal(f.producer, AGENT);
});

test("paths are repository-relative with forward slashes: ./, / and backslashes are stripped", () => {
  assert.equal(normalizeBenchPath("./src/a.ts"), "src/a.ts");
  assert.equal(normalizeBenchPath("/abs/path.ts"), "abs/path.ts");
  assert.equal(normalizeBenchPath("src\\win\\path.ts"), "src/win/path.ts");
  assert.equal(normalizeBenchPath("src//double.ts"), "src/double.ts");
  assert.equal(normalizeBenchPath("src/dir/"), "src/dir");
});

test("unusable paths are dropped, not mangled: empty, dot and dot-dot are null", () => {
  assert.equal(normalizeBenchPath(""), null);
  assert.equal(normalizeBenchPath("./"), null);
  assert.equal(normalizeBenchPath("."), null);
  assert.equal(normalizeBenchPath(".."), null);
  assert.equal(normalizeBenchPath(undefined), null);
});

test("the line-0 sentinel (BOOP-438 unanchorable) is not serialized — no line is guessed", () => {
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [inline({ line: 0 }), inline({ line: 0, endLine: 0 })],
  });
  assert.equal(result.file.findings.length, 0);
  assert.equal(result.skipped, 2);
});

test("an inline with no path or an empty message is skipped and counted", () => {
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [
      inline({ path: undefined as unknown as string }),
      inline({ body: "   " }),
      inline({}),
    ],
  });
  assert.equal(result.file.findings.length, 1);
  assert.equal(result.skipped, 2);
});

test("usage.time_in_ms is included only when a finite non-negative number is given", () => {
  assert.deepEqual(serialize([inline({})], 12345).usage, { time_in_ms: 12345 });
  assert.equal(serialize([inline({})]).usage, undefined);
  assert.equal(serialize([inline({})], -1).usage, undefined);
  assert.equal(serialize([inline({})], Number.NaN).usage, undefined);
  assert.deepEqual(serialize([inline({})], 1234.6).usage, { time_in_ms: 1235 });
});

test("the token spend joins the usage block; an unmeasured field is left out, not zeroed", () => {
  const withTokens = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [inline({})],
    timeInMs: 1000,
    tokenUsage: {
      promptTokens: 120,
      completionTokens: 30,
      totalTokens: 150,
      cachedTokens: 10,
      costUsd: 0.02,
    },
  });
  assert.deepEqual(withTokens.file.usage, {
    time_in_ms: 1000,
    prompt_tokens: 120,
    completion_tokens: 30,
    total_tokens: 150,
    cached_tokens: 10,
    cost_usd: 0.02,
  });
  assert.deepEqual(validateBenchFindingsFile(withTokens.file), []);

  // A field the caller did not measure is absent, never a zero: a zero
  // reads as "the run spent nothing".
  const partial = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [inline({})],
    tokenUsage: { promptTokens: 120, costUsd: undefined },
  });
  assert.deepEqual(partial.file.usage, { prompt_tokens: 120 });

  // A negative or non-finite value is not reported.
  const bogus = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [inline({})],
    tokenUsage: { promptTokens: -1, completionTokens: Number.NaN },
  });
  assert.equal(bogus.file.usage, undefined);
});

// --- the kept-finding pool (BOOP-465) ----------------------------------------

function kept(overrides: Partial<Finding>): Finding {
  return {
    id: "F1",
    expert: "regression-hunter",
    severity: "follow-up",
    title: "Pool read races the writer",
    body: "The pool is read without holding the mutex, so a concurrent writer can race it.",
    path: "src/pool.ts",
    line: 77,
    ...overrides,
  };
}

test("an anchored kept finding the narrator did not inline merges in as a row (BOOP-465)", () => {
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [inline({ path: "src/inlined.ts", line: 5, body: "Narrator prose." })],
    keptFindings: [kept({ path: "src/folded.ts", line: 30 })],
    mergePool: true,
  });
  assert.deepEqual(result.file.findings, [
    { file: "src/inlined.ts", start_line: 5, end_line: 5, message: "Narrator prose.", producer: AGENT },
    {
      file: "src/folded.ts",
      start_line: 30,
      end_line: 30,
      message: "The pool is read without holding the mutex, so a concurrent writer can race it.",
      producer: AGENT,
    },
  ]);
  assert.deepEqual(result.pool, {
    kept: 1,
    nonIssues: 0,
    unanchoredKept: 0,
    unserializedKept: 0,
    keptWithAnchor: 1,
    dedupedAgainstInline: 0,
    mergedFromPool: 1,
  });
  assert.deepEqual(validateBenchFindingsFile(result.file), []);
});

test("an inline wins the (path, start line) dedupe and the row counts once", () => {
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [inline({ path: "src/pool.ts", line: 42, body: "The narrator's prose." })],
    keptFindings: [
      kept({ path: "src/pool.ts", line: 42, body: "The expert's body." }),
      kept({ path: "src/pool.ts", line: 99, id: "F2" }),
    ],
    mergePool: true,
  });
  // One row per anchor: the covered key keeps the inline's message.
  assert.deepEqual(
    result.file.findings.map((f) => [f.file, f.start_line, f.message]),
    [
      ["src/pool.ts", 42, "The narrator's prose."],
      ["src/pool.ts", 99, "The pool is read without holding the mutex, so a concurrent writer can race it."],
    ],
  );
  assert.equal(result.pool.dedupedAgainstInline, 1);
  assert.equal(result.pool.mergedFromPool, 1);
});

test("a kept finding with no resolvable anchor is counted, never serialized — no line guessed", () => {
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [],
    keptFindings: [
      kept({ path: undefined }),
      kept({ line: 0 }),
      kept({ line: 1.5 }),
      kept({ path: "." }),
      kept({ path: "src/ok.ts", line: 3, id: "F5" }),
    ],
    mergePool: true,
  });
  assert.equal(result.file.findings.length, 1);
  assert.equal(result.file.findings[0]?.file, "src/ok.ts");
  assert.equal(result.pool.unanchoredKept, 4);
  assert.equal(result.pool.keptWithAnchor, 1);
});

test("a verified non-issue (BOOP-360) is counted, never serialized", () => {
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [],
    keptFindings: [kept({ kind: "non-issue" }), kept({ id: "F2" })],
    mergePool: true,
  });
  assert.equal(result.file.findings.length, 1);
  assert.equal(result.pool.nonIssues, 1);
  assert.equal(result.pool.mergedFromPool, 1);
});

test("a non-issue with no anchor lands in nonIssues, not unanchoredKept — the bucket order is pinned", () => {
  // Classification checks kind before the anchor, so a verified
  // non-issue the experts never located counts as a non-issue either
  // way; this fixture pins which bucket the funnel reports.
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [],
    keptFindings: [kept({ kind: "non-issue", path: undefined })],
    mergePool: true,
  });
  assert.deepEqual(result.pool, {
    kept: 1,
    nonIssues: 1,
    unanchoredKept: 0,
    unserializedKept: 0,
    keptWithAnchor: 0,
    dedupedAgainstInline: 0,
    mergedFromPool: 0,
  });
  assert.equal(result.file.findings.length, 0);
});

test("an inline the resolver corrected still dedupes its finding — the narrator tag matches, the stale line does not serialize twice", () => {
  // The narrator inlined its first blocking row with a snippet the
  // resolver pinned to line 57; the canonical finding still carries
  // the expert's line 42 (attachFindingSnippets copies the snippet,
  // never the line). The join goes through the narrator's
  // severity-relative tag — the finding's own id is internal
  // bookkeeping ("R-7" here) the narrator never sees — and the tag
  // only matches through parseNarratorTag's normalization (`B-1` ->
  // `B1`): remove the normalizer, or join on f.id, and this fixture
  // fails.
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [
      inline({ path: "src/pool.ts", line: 57, body: "The narrator's prose.", narratorId: "B-1" }),
    ],
    keptFindings: [
      kept({ id: "R-7", severity: "blocking", path: "src/pool.ts", line: 42, body: "The expert's body." }),
    ],
    mergePool: true,
  });
  assert.deepEqual(
    result.file.findings.map((f) => [f.file, f.start_line, f.message]),
    [["src/pool.ts", 57, "The narrator's prose."]],
  );
  assert.equal(result.pool.dedupedAgainstInline, 1);
  assert.equal(result.pool.mergedFromPool, 0);
});

test("a stale expert id does not join the narrator's tag — coverage is positional, not id-normalized", () => {
  // Expert ids survive gather and the kill filter while the narrator's
  // table numbering is severity-relative: here the second blocking
  // finding still carries the expert id `B1`, but its narrator tag is
  // B2 (blocking position 2). An inline tagged B1 must not suppress it
  // — joining on f.id would.
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [
      inline({ path: "src/b.ts", line: 57, body: "The narrator's prose.", narratorId: "B1" }),
    ],
    keptFindings: [
      kept({ id: "F9", severity: "blocking", path: "src/a.ts", line: 10, body: "First blocking." }),
      kept({ id: "B1", severity: "blocking", path: "src/b.ts", line: 42, body: "Second blocking." }),
    ],
    mergePool: true,
  });
  assert.deepEqual(
    result.file.findings.map((f) => [f.file, f.start_line, f.message]),
    [
      ["src/b.ts", 57, "The narrator's prose."],
      ["src/a.ts", 10, "First blocking."],
      ["src/b.ts", 42, "Second blocking."],
    ],
  );
  assert.equal(result.pool.dedupedAgainstInline, 0);
  assert.equal(result.pool.mergedFromPool, 2);
});

test("a mis-tagged inline in another file does not suppress the pool finding it names", () => {
  // The narrator's tag is its own claim: this inline says B1 but
  // anchors in src/other.ts, while the finding whose narrator tag IS
  // B1 anchors in src/pool.ts. The anchors disagree, so the tag is not
  // coverage — the pool row is retained. An over-serialized row costs
  // the judge a duplicate; a suppressed row costs the finding.
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [
      inline({ path: "src/other.ts", line: 57, body: "The narrator's prose.", narratorId: "B1" }),
    ],
    keptFindings: [
      kept({ id: "R-2", severity: "blocking", path: "src/pool.ts", line: 42, body: "The expert's body." }),
    ],
    mergePool: true,
  });
  assert.deepEqual(
    result.file.findings.map((f) => [f.file, f.start_line, f.message]),
    [
      ["src/other.ts", 57, "The narrator's prose."],
      ["src/pool.ts", 42, "The expert's body."],
    ],
  );
  assert.equal(result.pool.dedupedAgainstInline, 0);
  assert.equal(result.pool.mergedFromPool, 1);
});

test("a skipped inline covers nothing — its narrator tag never registers as evidence", () => {
  // The inline below is skipped (line-0 sentinel), so it produces no
  // row and registers no dedupe evidence; the kept finding it names
  // (same file, matching tag) must still serialize. Registering the
  // evidence above the skip checks would suppress this row with every
  // other test green.
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [
      inline({ path: "src/pool.ts", line: 0, body: "Unanchorable.", narratorId: "B1" }),
    ],
    keptFindings: [
      kept({ id: "R-2", severity: "blocking", path: "src/pool.ts", line: 42, body: "The expert's body." }),
    ],
    mergePool: true,
  });
  assert.equal(result.file.findings.length, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.pool.dedupedAgainstInline, 0);
  assert.equal(result.pool.mergedFromPool, 1);
});

test("an anchor the probe refutes is counted, never serialized — no line is guessed", () => {
  // anchorResolvesAtHead is the adapter's checkout probe: the path
  // must exist at pr.head and the line must fall inside the file. A
  // beyond-EOF or missing-file anchor is provably not exact at
  // pr.head, so it joins the unanchored bucket instead of the file.
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [],
    keptFindings: [
      kept({ id: "B1", path: "src/pool.ts", line: 42, body: "Inside the file." }),
      kept({ id: "F2", path: "src/pool.ts", line: 9999, body: "Beyond EOF." }),
      kept({ id: "F3", path: "src/ghost.ts", line: 3, body: "No such file." }),
    ],
    mergePool: true,
    anchorResolvesAtHead: (path, line) => path === "src/pool.ts" && line <= 60,
  });
  assert.deepEqual(
    result.file.findings.map((f) => [f.file, f.start_line, f.message]),
    [["src/pool.ts", 42, "Inside the file."]],
  );
  assert.deepEqual(result.pool, {
    kept: 3,
    nonIssues: 0,
    unanchoredKept: 2,
    unserializedKept: 0,
    keptWithAnchor: 1,
    dedupedAgainstInline: 0,
    mergedFromPool: 1,
  });
});

test("narratorTagIndex agrees with the reconciler's tag resolution over a mixed pool", () => {
  // The bench join mints tags with narratorTagIndex; the reconciler
  // resolves narrator tags back through the same severity index
  // (narratorTagToCanonicalId -> findingAt). If the two ever diverge
  // (a skip rule added to one path only), pool rows silently mis-join
  // to inlines — this round trip fails the day that happens. The pool
  // mixes severities with a verified non-issue and a path-less
  // finding: both earn no tag (the same skip rules the narrator's
  // table numbering applies), and the numbering is positional.
  const pool = [
    kept({ id: "R-1", severity: "blocking", path: "src/a.ts", line: 10 }),
    kept({ id: "R-2", severity: "follow-up", path: "src/b.ts", line: 20 }),
    kept({ id: "NI", severity: "info", path: "src/c.ts", line: 30, kind: "non-issue" }),
    kept({ id: "R-4", severity: "optional", path: "src/d.ts", line: undefined }),
    kept({ id: "R-5", severity: "optional", path: "src/e.ts", line: 50 }),
    kept({ id: "R-6", severity: "info", path: "src/f.ts", line: 60 }),
  ];
  const tags = narratorTagIndex(pool);
  assert.deepEqual([...tags.values()], ["B1", "F1", "O1", "I1"]);
  for (const f of pool) {
    const tag = tags.get(f);
    if (f.kind === "non-issue" || !Number.isInteger(f.line ?? Number.NaN)) {
      assert.equal(tag, undefined, "non-issues and path-less findings earn no narrator tag");
      continue;
    }
    assert.ok(tag, "every anchored finding earns a tag");
    assert.equal(
      narratorTagToCanonicalId(tag, pool),
      f.id,
      `tag ${tag} must resolve back to the finding it was minted from`,
    );
  }
});

test("two kept findings at the same anchor serialize as two rows — the pool does not dedupe itself", () => {
  // Matches the inline path, where two inlines at one anchor both
  // serialize. The kill filter deliberately leaves (path, line) dedup
  // to gather's id-based pass; two distinct findings at one line are
  // two rows for the judge.
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [],
    keptFindings: [
      kept({ id: "B1", body: "The null check is missing." }),
      kept({ id: "F1", body: "The error path swallows the reason." }),
    ],
    mergePool: true,
  });
  assert.deepEqual(
    result.file.findings.map((f) => f.message),
    ["The null check is missing.", "The error path swallows the reason."],
  );
  assert.equal(result.pool.mergedFromPool, 2);
  assert.equal(result.pool.dedupedAgainstInline, 0);
});

test("a kept finding with an anchor but no usable message is counted, never serialized; title is the fallback", () => {
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [],
    keptFindings: [kept({ body: "   ", title: "  ", id: "F1" }), kept({ body: "", id: "F2", title: "The title" })],
    mergePool: true,
  });
  assert.equal(result.file.findings.length, 1);
  assert.equal(result.file.findings[0]?.message, "The title");
  assert.equal(result.pool.unserializedKept, 1);
  assert.equal(result.pool.mergedFromPool, 1);
});

test("without a pool the funnel is all zeros and the file is byte-identical to the inline-only shape", () => {
  const inlines = [inline({ path: "src/a.ts", line: 3, body: "One." }), inline({ path: "src/a.ts", line: 3 })];
  const withoutPool = serializeBenchFindings({ identity, agent: AGENT, inlineComments: inlines, timeInMs: 10 });
  const withPool = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: inlines,
    keptFindings: [],
    timeInMs: 10,
  });
  assert.deepEqual(withPool, withoutPool);
  assert.deepEqual(withPool.pool, {
    kept: 0,
    nonIssues: 0,
    unanchoredKept: 0,
    unserializedKept: 0,
    keptWithAnchor: 0,
    dedupedAgainstInline: 0,
    mergedFromPool: 0,
  });
});

test("mergePool off measures the funnel but emits no pool rows (the github comparison profile)", () => {
  const inlines = [inline({ path: "src/pool.ts", line: 42, body: "Narrator prose." })];
  const poolOnly = [kept({ line: 42 }), kept({ line: 99, id: "F2" }), kept({ line: 0, id: "F3" })];
  const inlineOnly = serializeBenchFindings({ identity, agent: AGENT, inlineComments: inlines, timeInMs: 10 });
  const measured = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: inlines,
    keptFindings: poolOnly,
    mergePool: false,
    timeInMs: 10,
  });
  // The file is byte-identical to the inline-only shape.
  assert.deepEqual(measured.file, inlineOnly.file);
  assert.deepEqual(measured.pool, {
    kept: 3,
    nonIssues: 0,
    unanchoredKept: 1,
    unserializedKept: 0,
    keptWithAnchor: 2,
    dedupedAgainstInline: 1,
    mergedFromPool: 0,
  });
});

test("the pool funnel's arithmetic closes over every drop", () => {
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [inline({ path: "src/pool.ts", line: 42 })],
    keptFindings: [
      kept({}),
      kept({ kind: "non-issue", id: "NI" }),
      kept({ path: undefined, id: "F3" }),
      kept({ body: "  ", title: "", id: "F4" }),
      kept({ line: 99, id: "F2" }),
    ],
    mergePool: true,
  });
  const { pool } = result;
  assert.equal(
    pool.kept,
    pool.nonIssues + pool.unanchoredKept + pool.unserializedKept + pool.keptWithAnchor,
  );
  assert.equal(pool.mergedFromPool, pool.keptWithAnchor - pool.dedupedAgainstInline);
  assert.equal(result.file.findings.length, 1 + pool.mergedFromPool);
});

test("pool rows normalize paths exactly like inline rows", () => {
  const result = serializeBenchFindings({
    identity,
    agent: AGENT,
    inlineComments: [],
    keptFindings: [kept({ path: "./src//win\\path.ts" })],
    mergePool: true,
  });
  assert.equal(result.file.findings[0]?.file, "src/win/path.ts");
});

// --- validation: the rules, named after the rule each one pins ----------------

test("valid: a serializer-produced file passes the strict validation", () => {
  const file = serialize(
    [
      inline({ path: "src/pool.ts", line: 42, endLine: 45, body: "Race condition." }),
      inline({ path: "docs/README.md", line: 3, body: "The changelog overstates the fix." }),
    ],
    60_000,
  );
  assert.deepEqual(validateBenchFindingsFile(file), []);
});

test("valid: an empty findings array is accepted (the reviewer completed and found nothing)", () => {
  assert.deepEqual(validateBenchFindingsFile(serialize([])), []);
});

test("rule pr identity: a non-object root, a missing pr, or a non-object pr is rejected", () => {
  assert.deepEqual(validateBenchFindingsFile(null), ["root is not an object"]);
  assert.deepEqual(validateBenchFindingsFile({ agent: "x", findings: [] }), [
    "pr is missing or not an object",
  ]);
  assert.ok(validateBenchFindingsFile({ pr: "x", agent: "a", findings: [] }).some((v) => v.includes("pr is missing")));
});

test("rule pr.repo: only an upstream GitHub repository URL passes", () => {
  const withRepo = (repo: unknown): BenchFindingsFile => ({
    ...serialize([]),
    pr: { ...serialize([]).pr, repo: repo as string },
  });
  assert.deepEqual(
    validateBenchFindingsFile(withRepo("PierreJanineh/TechDebtMCP")).filter((v) => v.includes("pr.repo")),
    ["pr.repo is not an upstream GitHub repository URL"],
  );
  assert.deepEqual(
    validateBenchFindingsFile(withRepo("https://gitlab.com/o/r")).filter((v) => v.includes("pr.repo")),
    ["pr.repo is not an upstream GitHub repository URL"],
  );
  assert.deepEqual(validateBenchFindingsFile(withRepo(REPO)), []);
});

test("rule pr.pr_number: a non-integer or non-positive number is rejected", () => {
  const withNumber = (n: unknown): BenchFindingsFile => ({
    ...serialize([]),
    pr: { ...serialize([]).pr, pr_number: n as number },
  });
  const violations = validateBenchFindingsFile(withNumber("135")).filter((v) => v.includes("pr.pr_number"));
  assert.deepEqual(violations, ["pr.pr_number is not a positive integer"]);
  assert.ok(validateBenchFindingsFile(withNumber(0)).some((v) => v.includes("pr.pr_number")));
});

test("rule pr.base/pr.head: only 40-character lowercase hex SHAs pass", () => {
  const withSha = (patch: Partial<Record<"base" | "head", string>>): BenchFindingsFile => ({
    ...serialize([]),
    pr: { ...serialize([]).pr, ...patch },
  });
  assert.ok(validateBenchFindingsFile(withSha({ base: "ea0385c" })).some((v) => v.includes("pr.base")));
  assert.ok(validateBenchFindingsFile(withSha({ head: HEAD.toUpperCase() })).some((v) => v.includes("pr.head")));
  assert.ok(validateBenchFindingsFile(withSha({ head: `${HEAD}extra` })).some((v) => v.includes("pr.head")));
  assert.deepEqual(validateBenchFindingsFile(withSha({ base: BASE, head: HEAD })), []);
});

test("rule agent: a missing or empty agent is rejected", () => {
  assert.ok(validateBenchFindingsFile({ ...serialize([]), agent: "" }).some((v) => v.includes("agent")));
  assert.ok(validateBenchFindingsFile({ ...serialize([]), agent: 7 }).some((v) => v.includes("agent")));
});

test("rule findings: a non-array findings field is rejected", () => {
  assert.deepEqual(
    validateBenchFindingsFile({ ...serialize([]), findings: "none" }).filter((v) => v.includes("findings is not an array")),
    ["findings is not an array"],
  );
});

test("rule file: a finding path must be a string with forward slashes and no ./ or / prefix", () => {
  const file = serialize([inline({ path: "src/a.ts" })]);
  const cases: Array<[unknown, string]> = [
    [7, "file is not a non-empty string"],
    ["", "file is not a non-empty string"],
    ["src\\a.ts", "does not use forward slashes"],
    ["./src/a.ts", "starts with ./ or /"],
    ["/abs/src/a.ts", "starts with ./ or /"],
    ["src/", "ends with /"],
  ];
  for (const [bad, fragment] of cases) {
    const violations = validateBenchFindingsFile({
      ...file,
      findings: [{ ...(file.findings[0] as BenchFindingsFile["findings"][number]), file: bad as string }],
    }).filter((v) => v.includes("file"));
    assert.equal(violations.length, 1, `expected one file violation for ${JSON.stringify(bad)}`);
    assert.ok(violations[0]?.includes(fragment), `${violations[0]} should mention ${fragment}`);
  }
});

test("rule lines: start_line and end_line must be positive integers with end >= start", () => {
  const file = serialize([inline({ path: "src/a.ts", line: 10 })]);
  const row = file.findings[0] as BenchFindingsFile["findings"][number];
  const withRow = (patch: Record<string, unknown>) =>
    validateBenchFindingsFile({ ...file, findings: [{ ...row, ...patch }] });
  assert.ok(withRow({ start_line: 0 }).some((v) => v.includes("start_line")));
  assert.ok(withRow({ start_line: 1.5 }).some((v) => v.includes("start_line")));
  assert.ok(withRow({ end_line: 0 }).some((v) => v.includes("end_line")));
  assert.ok(withRow({ start_line: 10, end_line: 9 }).some((v) => v.includes("end_line is before start_line")));
  assert.deepEqual(withRow({ start_line: 10, end_line: 12 }), []);
});

test("rule message: a non-string or empty message is rejected", () => {
  const file = serialize([inline({ path: "src/a.ts", line: 10, body: "Real message." })]);
  const row = file.findings[0] as BenchFindingsFile["findings"][number];
  const withMessage = (m: unknown) =>
    validateBenchFindingsFile({ ...file, findings: [{ ...row, message: m as string }] });
  assert.ok(withMessage(42).some((v) => v.includes("message")));
  assert.ok(withMessage("   ").some((v) => v.includes("message")));
  assert.deepEqual(withMessage("ok"), []);
});

test("rule producer: a missing or empty producer is rejected", () => {
  const file = serialize([inline({ path: "src/a.ts", line: 10 })]);
  const row = file.findings[0] as BenchFindingsFile["findings"][number];
  const violations = validateBenchFindingsFile({
    ...file,
    findings: [{ ...row, producer: undefined } as unknown as BenchFindingsFile["findings"][number]],
  });
  assert.ok(violations.some((v) => v.includes("producer")));
});

test("rule usage: present usage must be an object whose known fields are non-negative numbers", () => {
  const file = serialize([inline({})], 100);
  assert.deepEqual(validateBenchFindingsFile({ ...file, usage: { time_in_ms: -1 } }).filter((v) => v.includes("usage")), [
    "usage.time_in_ms is not a non-negative number",
  ]);
  assert.deepEqual(
    validateBenchFindingsFile({ ...file, usage: "fast" }).filter((v) => v.includes("usage")),
    ["usage is present but not an object"],
  );
  assert.deepEqual(validateBenchFindingsFile({ ...file, usage: { prompt_tokens: 10, total_tokens: 12 } }), []);
});

// --- the on-disk name ---------------------------------------------------------

test("findingsKey matches the benchmark's own try-agent.sh naming", () => {
  assert.equal(findingsKey("PierreJanineh/TechDebtMCP", 135, HEAD), "PierreJanineh_TechDebtMCP_135-16a54f0f");
});

// --- the harness contracts, run against a real adapter output (BOOP-406) -------
//
// docs/JUDGING_INPUT.md (the judge's strict validation — the offline
// path's contract) and scripts/try-agent.sh (the container path's
// weaker acceptance check) are two statements of one file shape. The
// tests above pin the serializer and the validator in isolation; this
// section pins the WRITTEN file: every rule below runs against the
// bytes runBenchAdapter puts on disk, so a change to the adapter's
// writer fails here, named after the rule it broke. The identity
// fixture is corpus/manifest.json's record for
// PierreJanineh/TechDebtMCP#135 — the same PR the judge cross-checks
// the file against.

const MANIFEST_RECORD = {
  repo: "https://github.com/PierreJanineh/TechDebtMCP",
  pr_number: 135,
  base: BASE,
  head: HEAD,
};

type BenchRunImpl = NonNullable<Parameters<typeof runBenchAdapter>[1]["runImpl"]>;

function stubRun(state: Partial<State>): BenchRunImpl {
  return (async () => state as State) as BenchRunImpl;
}

let adapterDir: string | null = null;
let adapterOutput: Promise<{
  written: BenchFindingsFile;
  result: Awaited<ReturnType<typeof runBenchAdapter>>;
}> | null = null;

after(async () => {
  if (adapterDir) await rm(adapterDir, { recursive: true, force: true });
});

/**
 * realAdapterOutput runs the adapter once — the real writer: env
 * parsing, pr.json intake, the checkout anchor probe, serialization,
 * strict validation and the atomic write — with only the pipeline
 * stages stubbed, then reads the bytes back off disk. Every contract
 * test below asserts on this output, never a hand-written fixture.
 */
function realAdapterOutput() {
  adapterOutput ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), "boop406-"));
    adapterDir = dir;
    const repo = join(dir, "repo");
    const filler = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src", "pool.ts"), filler);
    await writeFile(join(repo, "src", "other.ts"), filler);
    // pr.json exactly as the harness writes it from the manifest — the
    // .git suffix is intake tolerance; the written file must still
    // carry the manifest's canonical upstream URL.
    await writeFile(
      join(dir, "pr.json"),
      JSON.stringify({ ...MANIFEST_RECORD, repo: `${MANIFEST_RECORD.repo}.git` }),
    );
    // Deliberately case-fold RB_NWO while pr.json keeps the manifest's
    // mixed case: the intake match is case-insensitive, but its URL
    // canonicalization must preserve casing from pr.json, not fallback.
    const env: NodeJS.ProcessEnv = {
      RB_NWO: "pierrejanineh/techdebtmcp",
      RB_PR_NUMBER: String(MANIFEST_RECORD.pr_number),
      RB_BASE: MANIFEST_RECORD.base,
      RB_HEAD: MANIFEST_RECORD.head,
      RB_AGENT: AGENT,
      RB_REPO: repo,
      RB_PR_JSON: join(dir, "pr.json"),
      RB_OUT: join(
        dir,
        `${findingsKey("PierreJanineh/TechDebtMCP", MANIFEST_RECORD.pr_number, MANIFEST_RECORD.head)}.json`,
      ),
      RB_CONFIG_OPENROUTER_API_KEY: "boop-406-test-key",
      BOOP_BENCH_KEY_PATH: join(dir, "key"),
    };
    const result = await runBenchAdapter(env, {
      runImpl: stubRun({
        review: {
          summary: "summary",
          inlineComments: [
            { path: "src/pool.ts", line: 42, endLine: 45, body: "Race: conns is read without the mutex." },
            { path: "./src/other.ts", line: 7, body: "The cap is not enforced." },
          ],
          confidence: "medium",
        },
        findings: [
          // Same (path, line) as the first inline — the inline wins it.
          { id: "R-1", expert: "regression-hunter", severity: "blocking", title: "t", body: "expert body", path: "src/pool.ts", line: 42 },
          // Anchored where the narrator never inlined — merged from the pool.
          { id: "R-2", expert: "regression-hunter", severity: "follow-up", title: "t", body: "The lock is released twice on the error path.", path: "src/other.ts", line: 30 },
          // R-3 is exactly at EOF and must be kept; R-4 is one past EOF and must be dropped.
          { id: "R-3", expert: "regression-hunter", severity: "follow-up", title: "t", body: "Last line exists at RB_HEAD.", path: "src/other.ts", line: 60 },
          { id: "R-4", expert: "regression-hunter", severity: "follow-up", title: "t", body: "This line does not exist at RB_HEAD.", path: "src/other.ts", line: 61 },
        ],
      }),
    });
    const raw = await readFile(env.RB_OUT as string, "utf8");
    return { written: JSON.parse(raw) as BenchFindingsFile, result };
  })();
  return adapterOutput;
}

/**
 * mirroredContainerPathViolations is a test-local mirror of the
 * container-path acceptance subset described by
 * review-bench/ReviewBench's scripts/try-agent.sh (BOOP-406 source,
 * 2026-10-19). It does NOT execute or import that external script.
 * Keep this mirror and its named tests in sync when that upstream
 * acceptance check changes; the judge's strict validator is tested
 * independently above.
 */
function mirroredContainerPathViolations(value: unknown): string[] {
  const violations: string[] = [];
  const file = value as BenchFindingsFile;
  if (typeof file?.pr?.head !== "string" || !/^[0-9a-f]{40}$/.test(file.pr.head)) {
    violations.push("pr.head is not a 40-character hex SHA");
  }
  if (typeof file?.pr?.pr_number !== "number" || !Number.isInteger(file.pr.pr_number)) {
    violations.push("pr.pr_number is not an integer");
  }
  if (!Array.isArray(file?.findings)) {
    violations.push("findings is not an array");
    return violations;
  }
  file.findings.forEach((row, i) => {
    const at = `findings[${i}]`;
    if (typeof row?.file !== "string") violations.push(`${at}.file is not a string`);
    else if (row.file.startsWith("./") || row.file.startsWith("/")) violations.push(`${at}.file starts with ./ or /`);
    if (!Number.isInteger(row?.start_line)) violations.push(`${at}.start_line is not an integer`);
    if (!Number.isInteger(row?.end_line)) violations.push(`${at}.end_line is not an integer`);
    if (typeof row?.message !== "string") violations.push(`${at}.message is not a string`);
  });
  return violations;
}

test("BOOP-406: the adapter's written findings file passes the judge's strict validation", async () => {
  const { written } = await realAdapterOutput();
  assert.deepEqual(validateBenchFindingsFile(written), []);
});

test("JUDGING_INPUT pr.repo: the written file carries the manifest's upstream GitHub repository URL", async () => {
  const { written } = await realAdapterOutput();
  assert.equal(written.pr.repo, MANIFEST_RECORD.repo);
  assert.match(written.pr.repo, /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+$/);
});

test("JUDGING_INPUT pr identity: pr_number, base and head are the manifest's PR and commits, head exactly RB_HEAD", async () => {
  const { written } = await realAdapterOutput();
  assert.equal(written.pr.pr_number, MANIFEST_RECORD.pr_number);
  assert.equal(written.pr.base, MANIFEST_RECORD.base);
  assert.equal(written.pr.head, MANIFEST_RECORD.head);
  assert.equal(written.pr.head, HEAD);
});

test("JUDGING_INPUT file: every written path is repository-relative, forward-slashed, no leading ./ or /", async () => {
  const { written } = await realAdapterOutput();
  assert.ok(written.findings.length > 0);
  for (const row of written.findings) {
    assert.equal(typeof row.file, "string");
    assert.ok(row.file.length > 0);
    assert.ok(!row.file.includes("\\"), `${row.file} must use forward slashes`);
    assert.ok(!row.file.startsWith("./") && !row.file.startsWith("/"), row.file);
  }
  // The `./`-prefixed input path is normalized, not rejected.
  assert.ok(written.findings.some((row) => row.file === "src/other.ts"));
});

test("JUDGING_INPUT lines: start_line and end_line are positive integers at the contract-provided RB_REPO with end >= start", async () => {
  const { written, result } = await realAdapterOutput();
  for (const row of written.findings) {
    assert.ok(Number.isInteger(row.start_line) && row.start_line >= 1, `${row.file}: start_line`);
    assert.ok(Number.isInteger(row.end_line) && row.end_line >= 1, `${row.file}: end_line`);
    assert.ok(row.end_line >= row.start_line, `${row.file}: end >= start`);
  }
  // The contract supplies RB_REPO at RB_HEAD; this fixture stages the
  // corresponding 60-line content. Pin both sides of the actual boundary:
  // R-3 at line 60 is kept, while R-4 at line 61 is dropped. The local
  // adapter probe reads RB_REPO; it does not independently verify Git HEAD.
  assert.deepEqual(
    written.findings.map((row) => [row.file, row.start_line, row.end_line]),
    [
      ["src/pool.ts", 42, 45],
      ["src/other.ts", 7, 7],
      ["src/other.ts", 30, 30],
      ["src/other.ts", 60, 60],
    ],
  );
  assert.equal(
    written.findings.some((row) => row.file === "src/other.ts" && row.start_line === 61),
    false,
    "R-4 is one past EOF and must not be serialized",
  );
  assert.equal(
    result.keptWithAnchor,
    3,
    "R-1 (inline-covered), R-2 (merged), and R-3 (line 60) are anchored; R-4 (line 61) is not",
  );
});

test("JUDGING_INPUT message + producer: every row explains the finding and names the reviewer", async () => {
  const { written } = await realAdapterOutput();
  for (const row of written.findings) {
    assert.equal(typeof row.message, "string");
    assert.ok(row.message.trim().length > 0, row.file);
    assert.equal(row.producer, AGENT);
  }
  assert.equal(written.agent, AGENT);
});

test("JUDGING_INPUT usage: the optional block carries only the judge's non-negative numeric fields", async () => {
  const { written } = await realAdapterOutput();
  assert.ok(written.usage);
  for (const [key, value] of Object.entries(written.usage)) {
    assert.ok(
      ["prompt_tokens", "completion_tokens", "total_tokens", "cached_tokens", "time_in_ms", "cost_usd"].includes(key),
      `unexpected usage field ${key}`,
    );
    assert.equal(typeof value, "number");
    assert.ok(Number.isFinite(value) && value >= 0, `${key} must be a non-negative number`);
  }
});

test("JUDGING_INPUT findings: an empty review writes [] accepted by the judge and the mirrored container rules", async () => {
  const dir = await mkdtemp(join(tmpdir(), "boop406empty-"));
  try {
    const repo = join(dir, "repo");
    await mkdir(repo, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      RB_NWO: "PierreJanineh/TechDebtMCP",
      RB_PR_NUMBER: String(MANIFEST_RECORD.pr_number),
      RB_BASE: MANIFEST_RECORD.base,
      RB_HEAD: MANIFEST_RECORD.head,
      RB_AGENT: AGENT,
      RB_REPO: repo,
      RB_OUT: join(dir, "findings.json"),
      RB_CONFIG_OPENROUTER_API_KEY: "boop-406-test-key",
      BOOP_BENCH_KEY_PATH: join(dir, "key"),
    };
    await runBenchAdapter(env, {
      runImpl: stubRun({
        review: { summary: "summary", inlineComments: [], confidence: "medium" },
        findings: [],
      }),
    });
    const written = JSON.parse(await readFile(env.RB_OUT as string, "utf8")) as BenchFindingsFile;
    assert.deepEqual(written.findings, []);
    assert.deepEqual(validateBenchFindingsFile(written), []);
    assert.deepEqual(mirroredContainerPathViolations(written), []);
    assert.equal(written.pr.head, MANIFEST_RECORD.head);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("mirrored try-agent.sh container rules: the written file passes the local acceptance-rule mirror", async () => {
  const { written } = await realAdapterOutput();
  assert.deepEqual(mirroredContainerPathViolations(written), []);
});

test("BOOP-406 mirrored container subset: repo/base defects are outside the mirrored rules but fail strict validation", async () => {
  const { written } = await realAdapterOutput();
  const corrupted = structuredClone(written);
  corrupted.pr.repo = "PierreJanineh/TechDebtMCP";
  corrupted.pr.base = MANIFEST_RECORD.head.slice(0, 7);
  // This pins the current subset described by ReviewBench's
  // scripts/try-agent.sh (BOOP-406 source, 2026-10-19); it does not run
  // that external script. If the upstream acceptance check changes,
  // update this mirror and its assertion together.
  assert.deepEqual(mirroredContainerPathViolations(corrupted), []);
  assert.deepEqual(
    validateBenchFindingsFile(corrupted).filter((v) => v.includes("pr.repo") || v.includes("pr.base")),
    ["pr.repo is not an upstream GitHub repository URL", "pr.base is not a 40-character hex SHA"],
  );
});
