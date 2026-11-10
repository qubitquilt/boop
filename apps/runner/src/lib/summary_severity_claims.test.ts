import { test } from "node:test";
import assert from "node:assert/strict";

import { reconcileSeverityClaims } from "./summary_severity_claims.ts";
import type { Finding } from "../types.ts";

function finding(over: Partial<Finding> & Pick<Finding, "id" | "title">): Finding {
  return {
    expert: over.expert ?? "test",
    severity: over.severity ?? "follow-up",
    body: over.body ?? over.title,
    ...over,
  } as Finding;
}

const supersede = finding({
  id: "supersede-1",
  severity: "blocking",
  title: "Compile supersede drops the earlier declaration",
  path: "internal/compile/compile.go",
  line: 88,
});

const stats = finding({
  id: "scenario-walk-2",
  severity: "follow-up",
  title: "Stats reports stale chunk embeddings as a constant 0",
  path: "internal/api/stats.go",
  line: 42,
});

function canonInput(represented: Finding[]) {
  return {
    canonicalBlocking: 1,
    tagByFinding: new Map<Finding, string>([
      [supersede, "B1"],
      [stats, "F1"],
    ]),
    represented: new Set<Finding>(represented),
    adjacent: new Set<Finding>(),
  };
}

test("severity claims: the canon#5 replay fixes the count and asks for the named follow-up row", () => {
  const summary = [
    "## TL;DR",
    "",
    "Two blocking bugs survive the pass, both silent: compile supersede at " +
      "`internal/compile/compile.go:88` and tenant-wide `internal/api/stats.go` " +
      "reports stale chunk embeddings as a constant 0.",
    "",
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "| B1 | 🔴 Blocking | `internal/compile/compile.go:88` | Compile supersede drops the earlier declaration |",
    "",
    "## Inline comments",
    "",
    "B1 is the one to look at first. The stats finding is also follow-up: " +
      "`internal/api/stats.go:42` reports stale chunk embeddings as a constant 0.",
    "",
  ].join("\n");

  const out = reconcileSeverityClaims(summary, [supersede, stats], canonInput([supersede]));
  assert.match(out.summary, /^One blocking bug survive the pass/m);
  assert.equal(out.summary.includes("Two blocking bugs"), false);
  assert.deepEqual(out.report.claims, [2]);
  assert.equal(out.report.countRewritten, 1);
  assert.deepEqual(out.report.appendedIds, ["scenario-walk-2"]);
  assert.deepEqual(out.report.gaps, []);
  // The inline-comments paragraph is outside the gate's region.
  assert.match(out.summary, /B1 is the one to look at first\./);
  assert.match(out.summary, /stats finding is also follow-up/);
});

test("severity claims: a named blocking finding with no row is requested at its canonical tier", () => {
  const summary = [
    "## TL;DR",
    "",
    "The blocking bug is the compile supersede at `internal/compile/compile.go:88`.",
    "",
  ].join("\n");

  const out = reconcileSeverityClaims(summary, [supersede], {
    canonicalBlocking: 1,
    tagByFinding: new Map([[supersede, "B1"]]),
    represented: new Set<Finding>(),
    adjacent: new Set<Finding>(),
  });
  assert.deepEqual(out.report.appendedIds, ["supersede-1"]);
  assert.deepEqual(out.report.gaps, []);
  // The count already agrees; the prose is unchanged.
  assert.equal(out.summary, summary);
});

test("severity claims: a finding the table already shows is not appended twice", () => {
  const summary = [
    "## TL;DR",
    "",
    "One blocking bug: `internal/compile/compile.go:88`.",
    "",
  ].join("\n");
  const out = reconcileSeverityClaims(summary, [supersede], {
    canonicalBlocking: 1,
    tagByFinding: new Map([[supersede, "B1"]]),
    represented: new Set([supersede]),
    adjacent: new Set<Finding>(),
  });
  assert.deepEqual(out.append, []);
  assert.equal(out.summary, summary);
});

test("severity claims: an unknown id and an unknown path stay visible as gaps", () => {
  const summary = [
    "## TL;DR",
    "",
    "Two blocking bugs remain: B9 in `src/missing.ts:44` and the compile supersede.",
    "",
  ].join("\n");
  const out = reconcileSeverityClaims(summary, [supersede], {
    canonicalBlocking: 1,
    tagByFinding: new Map([[supersede, "B1"]]),
    represented: new Set([supersede]),
    adjacent: new Set<Finding>(),
  });
  assert.match(out.summary, /^One blocking bug remain/m);
  assert.equal(out.report.gaps.length, 2);
  assert.match(out.report.gaps.join("\n"), /B9/);
  assert.match(out.report.gaps.join("\n"), /src\/missing\.ts:44/);
  // No invented row: the only canonical finding was already represented.
  assert.deepEqual(out.append, []);
});

test("severity claims: a named finding without a path is a gap, never a row", () => {
  const anchorless = finding({
    id: "anchorless-1",
    severity: "blocking",
    title: "A blocking concern with no anchor at all",
  });
  const summary = [
    "## TL;DR",
    "",
    "The blocking concern is A blocking concern with no anchor at all.",
    "",
  ].join("\n");
  const out = reconcileSeverityClaims(summary, [anchorless], {
    canonicalBlocking: 0,
    tagByFinding: new Map([[anchorless, "B1"]]),
    represented: new Set<Finding>(),
    adjacent: new Set<Finding>(),
  });
  assert.deepEqual(out.append, []);
  assert.match(out.report.gaps.join("\n"), /no path:line/);
});

test("severity claims: the confidence header follows the canonical blocking count", () => {
  const withBlocker = [
    "🚨 **Confidence: high** — ready to merge.",
    "",
    "## TL;DR",
    "",
    "One blocking bug: `internal/compile/compile.go:88`.",
    "",
  ].join("\n");
  const repaired = reconcileSeverityClaims(withBlocker, [supersede], {
    canonicalBlocking: 1,
    tagByFinding: new Map([[supersede, "B1"]]),
    represented: new Set([supersede]),
    adjacent: new Set<Finding>(),
  });
  assert.match(repaired.summary, /\*\*Confidence: low\*\* — Blocking finding\(s\) present, not safe to merge\./);
  assert.equal(repaired.report.headerRewritten, 1);

  const noBlocker = [
    "🚨 **Confidence: low** — Blocking finding(s) present, not safe to merge.",
    "",
    "## TL;DR",
    "",
    "No blocking bugs found.",
    "",
  ].join("\n");
  const cleared = reconcileSeverityClaims(noBlocker, [stats], {
    canonicalBlocking: 0,
    tagByFinding: new Map([[stats, "F1"]]),
    represented: new Set([stats]),
    adjacent: new Set<Finding>(),
  });
  assert.match(cleared.summary, /\*\*Confidence: low\*\* — no Blocking finding present\./);
  assert.equal(cleared.summary.includes("Blocking finding(s) present"), false);
});

test("severity claims: a body that already agrees re-renders byte-identically", () => {
  const summary = [
    "## TL;DR",
    "",
    "One blocking bug: `internal/compile/compile.go:88`.",
    "",
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "| B1 | 🔴 Blocking | `internal/compile/compile.go:88` | Compile supersede drops the earlier declaration |",
    "",
  ].join("\n");
  const out = reconcileSeverityClaims(summary, [supersede], {
    canonicalBlocking: 1,
    tagByFinding: new Map([[supersede, "B1"]]),
    represented: new Set([supersede]),
    adjacent: new Set<Finding>(),
  });
  assert.equal(out.summary, summary);
  assert.equal(out.report.countRewritten, 0);
  assert.deepEqual(out.append, []);
});

test("severity claims: a summary with no TL;DR is untouched", () => {
  const summary = "## Findings\n\nTwo blocking bugs found.\n";
  const out = reconcileSeverityClaims(summary, [supersede], {
    canonicalBlocking: 1,
    tagByFinding: new Map([[supersede, "B1"]]),
    represented: new Set([supersede]),
    adjacent: new Set<Finding>(),
  });
  assert.equal(out.summary, summary);
});
test("severity claims: a count scoped to one file is not rewritten as the review total", () => {
  const summary = [
    "## TL;DR",
    "",
    "One blocking bug in `internal/compile/compile.go:88` and another in `internal/api/stats.go:42`.",
    "",
  ].join("\n");
  const other = finding({
    id: "second-blocker",
    severity: "blocking",
    title: "A second blocker",
    path: "internal/api/stats.go",
    line: 42,
  });
  const out = reconcileSeverityClaims(summary, [supersede, other], {
    canonicalBlocking: 2,
    tagByFinding: new Map([
      [supersede, "B1"],
      [other, "B2"],
    ]),
    represented: new Set([supersede, other]),
    adjacent: new Set<Finding>(),
  });
  assert.equal(out.summary, summary);
  assert.equal(out.report.countRewritten, 0);
});

test("severity claims: a safe clause's path is not a blocking reference", () => {
  const summary = [
    "## TL;DR",
    "",
    "One blocking bug in `internal/compile/compile.go:88`; the changes in `internal/api/stats.go` are safe.",
    "",
  ].join("\n");
  const out = reconcileSeverityClaims(summary, [supersede], {
    canonicalBlocking: 1,
    tagByFinding: new Map([[supersede, "B1"]]),
    represented: new Set([supersede]),
    adjacent: new Set<Finding>(),
  });
  assert.equal(out.summary, summary);
  assert.deepEqual(out.report.gaps, []);
});

test("severity claims: an explicit blocking follow-up id is appended at its ledger tier and reported", () => {
  const summary = [
    "## TL;DR",
    "",
    "F1 is blocking.",
    "",
  ].join("\n");
  const out = reconcileSeverityClaims(summary, [supersede, stats], {
    canonicalBlocking: 1,
    tagByFinding: new Map([
      [supersede, "B1"],
      [stats, "F1"],
    ]),
    represented: new Set<Finding>(),
    adjacent: new Set<Finding>(),
  });
  assert.deepEqual(out.report.appendedIds, ["scenario-walk-2"]);
  // The row must keep the ledger's tier: resolving the id must not
  // promote the follow-up to Blocking just because the prose did.
  assert.equal(out.append[0]?.narratorId, "F1");
  assert.equal(out.append[0]?.finding.severity, "follow-up");
  assert.match(
    out.report.gaps.join("\n"),
    /prose names F1 as blocking, but findings\.json records it as follow-up/,
  );
});

test("severity claims: confidence repair removes the full asserted clause", () => {
  const summary = [
    "🚨 **Confidence: high** — blockers remain.",
    "",
    "## TL;DR",
    "",
    "No blocking bugs found.",
    "",
  ].join("\n");
  const out = reconcileSeverityClaims(summary, [stats], {
    canonicalBlocking: 0,
    tagByFinding: new Map([[stats, "F1"]]),
    represented: new Set([stats]),
    adjacent: new Set<Finding>(),
  });
  assert.equal(
    out.summary.includes("blockers remain"),
    false,
    "the contradicted assertion must not survive",
  );
  assert.match(out.summary, /\*\*Confidence: high\*\* — no Blocking finding present\./);
});

test("severity claims: confidence repair does not cut a path at its dot", () => {
  const summary = [
    "🚨 **Confidence: low** — blockers remain in `internal/compile/compile.go:88`. Read the rest.",
    "",
    "## TL;DR",
    "",
    "No blocking bugs found.",
    "",
  ].join("\n");
  const out = reconcileSeverityClaims(summary, [stats], {
    canonicalBlocking: 0,
    tagByFinding: new Map([[stats, "F1"]]),
    represented: new Set([stats]),
    adjacent: new Set<Finding>(),
  });
  assert.equal(
    out.summary.includes("go:88`"),
    false,
    "the assertion clause is removed whole, not split at the path dot",
  );
  assert.equal(out.summary.includes("compile"), false);
  assert.match(
    out.summary,
    /\*\*Confidence: low\*\* — no Blocking finding present\. Read the rest\./,
  );
});

test("severity claims: a false scoped count is reported, not silently trusted", () => {
  const summary = [
    "## TL;DR",
    "",
    "One blocking bug in `internal/api/stats.go:42`.",
    "",
  ].join("\n");
  const out = reconcileSeverityClaims(summary, [stats], {
    canonicalBlocking: 0,
    tagByFinding: new Map([[stats, "F1"]]),
    represented: new Set<Finding>(),
    adjacent: new Set<Finding>(),
  });
  assert.equal(out.summary, summary, "a scoped count is not rewritten");
  assert.match(
    out.report.gaps.join("\n"),
    /claims 1 blocking finding\(s\) at internal\/api\/stats\.go:42, but findings\.json records 0/,
  );
  assert.deepEqual(out.report.appendedIds, ["scenario-walk-2"]);
  assert.equal(out.append[0]?.finding.severity, "follow-up");
});

test("severity claims: non-blocking ids in a blocking sentence stay clean prose", () => {
  const negative = reconcileSeverityClaims(
    [
      "## TL;DR",
      "",
      "F1 is a follow-up; the blocking bug is `internal/compile/compile.go:88`.",
      "",
    ].join("\n"),
    [supersede, stats],
    {
      canonicalBlocking: 1,
      tagByFinding: new Map([
        [supersede, "B1"],
        [stats, "F1"],
      ]),
      represented: new Set([supersede]),
      adjacent: new Set<Finding>(),
    },
  );
  assert.deepEqual(negative.report.gaps, []);
  assert.deepEqual(negative.report.appendedIds, []);

  // The before-form is still an explicit blocking claim.
  const beforeForm = reconcileSeverityClaims(
    "## TL;DR\n\nThe blocking finding F1 remains.",
    [supersede, stats],
    {
      canonicalBlocking: 1,
      tagByFinding: new Map([
        [supersede, "B1"],
        [stats, "F1"],
      ]),
      represented: new Set([supersede]),
      adjacent: new Set<Finding>(),
    },
  );
  assert.match(beforeForm.report.gaps.join("\n"), /prose names F1 as blocking/);
  assert.deepEqual(beforeForm.report.appendedIds, ["scenario-walk-2"]);
});

test("severity claims: a correct scoped count produces no gap", () => {
  const summary = [
    "## TL;DR",
    "",
    "One blocking bug in `internal/compile/compile.go:88`.",
    "",
  ].join("\n");
  const out = reconcileSeverityClaims(summary, [supersede], {
    canonicalBlocking: 1,
    tagByFinding: new Map([[supersede, "B1"]]),
    represented: new Set([supersede]),
    adjacent: new Set<Finding>(),
  });
  assert.equal(out.summary, summary);
  assert.deepEqual(out.report.gaps, []);
});

test("severity claims: a scoped count whose line does not match is a gap", () => {
  const summary = [
    "## TL;DR",
    "",
    "One blocking bug in `internal/compile/compile.go:99`.",
    "",
  ].join("\n");
  const out = reconcileSeverityClaims(summary, [supersede], {
    canonicalBlocking: 1,
    tagByFinding: new Map([[supersede, "B1"]]),
    represented: new Set([supersede]),
    adjacent: new Set<Finding>(),
  });
  assert.match(
    out.report.gaps.join("\n"),
    /claims 1 blocking finding\(s\) at internal\/compile\/compile\.go:99, but findings\.json records 0/,
  );
});

test("severity claims: scoped validation uses the resolved anchor path", () => {
  const summary = [
    "## TL;DR",
    "",
    "One blocking bug in `internal/renamed.go:88`.",
    "",
  ].join("\n");
  const out = reconcileSeverityClaims(summary, [supersede], {
    canonicalBlocking: 1,
    tagByFinding: new Map([[supersede, "B1"]]),
    represented: new Set([supersede]),
    adjacent: new Set<Finding>(),
    anchorPath: () => "internal/renamed.go",
  });
  assert.deepEqual(out.report.gaps, []);
});
