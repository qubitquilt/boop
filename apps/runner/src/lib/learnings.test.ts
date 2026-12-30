import { test } from "node:test";
import assert from "node:assert/strict";

import {
  LEARNINGS_MAX_LINES,
  buildLearningsBlock,
  buildLearningsToc,
  fetchRepoLearnings,
  parseHeadings,
  readLines,
  truncateAtLineBoundary,
} from "./learnings.ts";
import type { Ctx, Deps } from "../types.ts";

// BOOP-299: the TOC renderer, the line-boundary cap, and the read
// adapter. The properties pinned here are the ones the design rests
// on — the TOC never carries the body, a fence is not mistaken for
// a heading, a truncation cannot cut a line in half, and no fetch
// failure can reach the caller as a throw.

const DOC = [
  "# Build & test", // 1
  "", // 2
  "- `pnpm test`", // 3
  "", // 4
  "## Go receiver", // 5
  "", // 6
  "- the suite needs Postgres", // 7
  "", // 8
  "## TypeScript", // 9
  "", // 10
  "- `bun test src/lib/*.test.ts`", // 11
  "", // 12
  "# Conventions", // 13
  "", // 14
  "- migrations are additive", // 15
].join("\n");

test("buildLearningsToc renders indented bullets with line ranges", () => {
  assert.equal(
    buildLearningsToc(DOC),
    [
      "- Build & test (L1-L12)",
      "  - Go receiver (L5-L8)",
      "  - TypeScript (L9-L12)",
      "- Conventions (L13-L15)",
    ].join("\n"),
  );
});

test("buildLearningsToc is empty for a document with no headings", () => {
  // A brand-new repo has nothing to show. Returning "" is what keeps
  // the first review from carrying a placeholder block.
  assert.equal(buildLearningsToc(""), "");
  assert.equal(buildLearningsToc("just some prose\nand more prose\n"), "");
});

test("buildLearningsToc nests relative to the shallowest heading present", () => {
  // A document that starts at `##` is not indented just for
  // starting at `##`.
  assert.equal(
    buildLearningsToc("## Alpha\n\ntext\n\n### Beta\n\ntext\n"),
    ["- Alpha (L1-L8)", "  - Beta (L5-L8)"].join("\n"),
  );
});

test("parseHeadings ignores headings inside fenced code blocks", () => {
  // The reflection turn curates literal commands, so a fenced block
  // can hold lines that look exactly like headings. Counting those
  // puts a range in the TOC that points at an example.
  const body = [
    "# Real", // 1
    "```md", // 2
    "# Not a heading", // 3
    "## Also not", // 4
    "```", // 5
    "## Also real", // 6
  ].join("\n");
  assert.deepEqual(
    parseHeadings(body).map((e) => e.text),
    ["Real", "Also real"],
  );
  assert.deepEqual(
    parseHeadings(body).map((e) => [e.startLine, e.endLine]),
    [
      [1, 6],
      [6, 6],
    ],
  );
});

test("parseHeadings ignores a tilde fence and honours its length", () => {
  const body = ["# Real", "~~~", "# Fenced", "~~~", "## After"].join("\n");
  assert.deepEqual(
    parseHeadings(body).map((e) => e.text),
    ["Real", "After"],
  );
});

test("a shorter marker does not close a fence, a longer one does", () => {
  // The closer must be at least as long as the opener. If a shorter
  // run closed it, every markdown document using a four-backtick
  // fence around a three-backtick example would have half its body
  // counted as headings.
  const shortCloser = ["# Real", "````", "```", "# Still fenced", "````", "## After"].join("\n");
  assert.deepEqual(
    parseHeadings(shortCloser).map((e) => e.text),
    ["Real", "After"],
  );
  const longerCloser = ["# Real", "```", "# Fenced", "````", "## After"].join("\n");
  assert.deepEqual(
    parseHeadings(longerCloser).map((e) => e.text),
    ["Real", "After"],
  );
  // A tilde fence is not closed by backticks, and vice versa.
  const mixed = ["# Real", "~~~", "```", "# Fenced", "~~~", "## After"].join("\n");
  assert.deepEqual(
    parseHeadings(mixed).map((e) => e.text),
    ["Real", "After"],
  );
});

test("parseHeadings strips a closing hash sequence", () => {
  assert.deepEqual(
    parseHeadings("## Title ##\n").map((e) => e.text),
    ["Title"],
  );
});

test("parseHeadings does not treat a seven-hash line as a heading", () => {
  assert.deepEqual(parseHeadings("####### too deep\n"), []);
});

test("buildLearningsBlock never inlines the body", () => {
  const block = buildLearningsBlock({
    body: DOC,
    filePath: "/work/.boop/learnings.md",
    canRead: true,
  });
  assert.match(block, /- Build & test \(L1-L12\)/);
  assert.match(block, /`read_learnings`/);
  assert.match(block, /run-start snapshot/);
  // The load-bearing assertion: a line that is in the body must not
  // be in the block. Headings and ranges yes; prose no.
  assert.doesNotMatch(block, /migrations are additive/);
  assert.doesNotMatch(block, /bun test src\/lib/);
});

test("buildLearningsBlock degrades to orientation when no tool exists", () => {
  // Tools off means `read_learnings` was never registered. Pointing
  // the model at a tool it does not have is worse than saying the
  // TOC is all there is.
  const block = buildLearningsBlock({
    body: DOC,
    filePath: "/work/.boop/learnings.md",
    canRead: false,
  });
  assert.match(block, /- Conventions \(L13-L15\)/);
  assert.doesNotMatch(block, /read_learnings/);
  assert.match(block, /orientation only/);
});

test("buildLearningsBlock is empty when the document has no headings", () => {
  assert.equal(
    buildLearningsBlock({ body: "", filePath: "/x.md", canRead: true }),
    "",
  );
});

test("truncateAtLineBoundary cuts between lines, never inside one", () => {
  // The reason this helper exists: a half-written heading would
  // produce a TOC entry pointing at a range the model reads as
  // prose, and the next run inherits the mistake.
  const body = "one\ntwo\nthree\nfour\nfive";
  assert.equal(truncateAtLineBoundary(body, 3), "one\ntwo\nthree");
  assert.equal(truncateAtLineBoundary(body, 5), body);
  assert.equal(truncateAtLineBoundary(body, 99), body);
  assert.equal(truncateAtLineBoundary(body, 0), "");
  // Every retained line is a whole line.
  assert.deepEqual(truncateAtLineBoundary(body, 3).split("\n"), [
    "one",
    "two",
    "three",
  ]);
});

test("readLines clamps to what exists and reads 1-based inclusive", () => {
  const body = "l1\nl2\nl3\nl4";
  assert.equal(readLines(body, 2, 3), "l2\nl3");
  assert.equal(readLines(body, 1, 99), body);
  assert.equal(readLines(body, 0, 2), "l1\nl2");
  // A run-start snapshot drifts; an inverted range reads one line
  // rather than nothing.
  assert.equal(readLines(body, 3, 1), "l3");
  assert.equal(readLines(body, 99, 100), "");
});

type Captured = { url: string; headers?: Record<string, string> };

function fakeFetch(
  response: { status: number; body: string } | { throws: string },
) {
  const calls: Captured[] = [];
  const fetchImpl = (async (url: string, init: { headers?: Record<string, string> }) => {
    calls.push({ url, headers: init.headers });
    if ("throws" in response) throw new Error(response.throws);
    return { status: response.status, text: async () => response.body };
  }) as unknown as Deps["fetchImpl"];
  return { fetchImpl, calls };
}

function makeCtx(overrides: Partial<Ctx> = {}): Ctx {
  return {
    dashboardUrl: "http://boop-receiver:8080",
    dashboardToken: "secret",
    jobName: "boop-qubitquilt-boop-7-aaaaaaa",
    ...overrides,
  } as Ctx;
}

const noLog: Pick<Deps, "errlog"> = { errlog: () => {} };

test("fetchRepoLearnings reads the document and its revision", async () => {
  const { fetchImpl, calls } = fakeFetch({
    status: 200,
    body: JSON.stringify({ body: DOC, revision: 7 }),
  });
  const doc = await fetchRepoLearnings(makeCtx(), { ...noLog, fetchImpl });
  assert.deepEqual(doc, { body: DOC, revision: 7 });
  assert.equal(
    calls[0]?.url,
    "http://boop-receiver:8080/api/runs/boop-qubitquilt-boop-7-aaaaaaa/learnings",
  );
  assert.equal(calls[0]?.headers?.["X-BOOP-Runner-Token"], "secret");
});

test("fetchRepoLearnings truncates an oversized body at a line boundary", async () => {
  const huge = Array.from({ length: LEARNINGS_MAX_LINES + 50 }, (_, i) => `line ${i}`).join("\n");
  const { fetchImpl } = fakeFetch({ status: 200, body: JSON.stringify({ body: huge, revision: 1 }) });
  const doc = await fetchRepoLearnings(makeCtx(), { ...noLog, fetchImpl });
  const lines = doc?.body.split("\n") ?? [];
  assert.equal(lines.length, LEARNINGS_MAX_LINES);
  assert.ok(!doc?.body.includes(`line ${LEARNINGS_MAX_LINES}`));
  // The last retained line is a WHOLE line, not a fragment. A count
  // check plus an absence check would pass on a character slice.
  assert.equal(lines[lines.length - 1], `line ${LEARNINGS_MAX_LINES - 1}`);
});

test("fetchRepoLearnings resolves null instead of throwing on every failure", async () => {
  // A knowledge feature that can fail a review is not a knowledge
  // feature. 404 (no document yet), a 500, a network throw, and a
  // malformed body all resolve to null.
  for (const bad of [
    { status: 404, body: "no learnings document yet\n" },
    { status: 500, body: "store error\n" },
    { status: 200, body: "not json" },
    { status: 200, body: "" },
    { throws: "ECONNREFUSED" },
  ]) {
    const { fetchImpl } = fakeFetch(bad as never);
    assert.equal(await fetchRepoLearnings(makeCtx(), { ...noLog, fetchImpl }), null);
  }
});

test("a revision without a body is absent, not an empty document", async () => {
  // F1: a payload carrying a revision but no body is not a
  // document — it is a partial response or an error envelope. It
  // must not degrade to an empty document wearing a VALID revision,
  // because that document is eligible for a write and a later prune
  // would legally overwrite the stored row with content derived
  // from nothing.
  const { fetchImpl } = fakeFetch({ status: 200, body: JSON.stringify({ revision: 12 }) });
  assert.equal(await fetchRepoLearnings(makeCtx(), { ...noLog, fetchImpl }), null);
  const { fetchImpl: f2 } = fakeFetch({ status: 200, body: JSON.stringify({ body: null, revision: 3 }) });
  assert.equal(await fetchRepoLearnings(makeCtx(), { ...noLog, fetchImpl: f2 }), null);
  // An EMPTY body is still a document — it is a legitimate state.
  const { fetchImpl: f3 } = fakeFetch({ status: 200, body: JSON.stringify({ body: "", revision: 4 }) });
  assert.deepEqual(await fetchRepoLearnings(makeCtx(), { ...noLog, fetchImpl: f3 }), {
    body: "",
    revision: 4,
  });
});

test("fetchRepoLearnings needs dashboard credentials", async () => {
  const { fetchImpl, calls } = fakeFetch({ status: 200, body: "{}" });
  assert.equal(
    await fetchRepoLearnings(makeCtx({ dashboardToken: null }), { ...noLog, fetchImpl }),
    null,
  );
  assert.equal(
    await fetchRepoLearnings(makeCtx({ dashboardUrl: null }), { ...noLog, fetchImpl }),
    null,
  );
  assert.equal(calls.length, 0);
});

test("fetchRepoLearnings returns preloadedLearnings without dashboard credentials", async () => {
  const { fetchImpl, calls } = fakeFetch({ status: 500, body: "boom" });
  const doc = await fetchRepoLearnings(
    makeCtx({
      dashboardToken: null,
      dashboardUrl: null,
      preloadedLearnings: { body: "# Remote\n- rule\n", revision: 7 },
    }),
    { ...noLog, fetchImpl },
  );
  assert.deepEqual(doc, { body: "# Remote\n- rule\n", revision: 7 });
  assert.equal(calls.length, 0);

  const empty = await fetchRepoLearnings(
    makeCtx({ dashboardToken: null, dashboardUrl: null, preloadedLearnings: null }),
    { ...noLog, fetchImpl },
  );
  assert.equal(empty, null);
  assert.equal(calls.length, 0);
});

// --- heading decoration -------------------------------------------------
//
// parseHeadings' heading grammar moved from a lazy capture with a
// `[ \t]*#*[ \t]*$` tail into a linear scan (SonarQube
// typescript:S8786). These pin the decoration rules and the
// linear-time promise on a long decorated line.

test("parseHeadings strips a closing # decoration", () => {
  const body = "## Title ##\n\n### Sub#tag\n";
  assert.deepEqual(
    parseHeadings(body).map((e) => e.text),
    ["Title", "Sub#tag"],
  );
});

test("parseHeadings keeps one character of an all-decoration heading", () => {
  assert.deepEqual(
    parseHeadings("## #\n").map((e) => e.text),
    ["#"],
  );
});

test("parseHeadings parses a whitespace-run heading without backtracking", { timeout: 30_000 }, () => {
  // Revert tripwire: the old `(.+?)[ \t]*#*[ \t]*$` re-scanned the
  // trailing whitespace run from every capture length and measured
  // 255 s on 8 KB of this shape — the heading text never settles, so
  // the tail keeps failing until the last character. The linear scan
  // answers in under a millisecond.
  const body = "## " + "a".repeat(8_192) + " ".repeat(8_192) + "x\n";
  const start = process.hrtime.bigint();
  const heads = parseHeadings(body);
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  assert.equal(heads.length, 1);
  // The heading text keeps the internal whitespace run — the old lazy
  // capture produced the same shape.
  assert.ok(heads[0]!.text.startsWith("aaaa"));
  assert.ok(heads[0]!.text.endsWith("x"));
  assert.equal(heads[0]!.text.length, 8_192 + 8_192 + 1);
  assert.ok(elapsedMs < 2_000, `parse took ${elapsedMs.toFixed(0)}ms`);
});