// BOOP-308: reading-coverage pre-flight.
//
// The module is pure; the tool wiring is covered by tools.test.ts.
// These cases pin the three exit-criterion behaviors:
//   - coverage is computed over the selected paths,
//   - generated files are exempt,
//   - the nudge is a single deterministic line.
//
// BOOP-1379 widened the tracker from paths to the ranges and the units
// the plan assigned. The cases below pin the five facts the published
// report names: the units that ran, the question each one answered, the
// ranges no unit read, every concern no unit could settle, and unknown
// bundle remaps — plus the fallback run, which says the fallback ran
// rather than implying the plan covered the change.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  NUDGE_MAX_PATHS,
  buildCoverageReport,
  coverageGapLine,
  createReadCoverage,
  isGeneratedPath,
  markAllRead,
  markPathRead,
  recordUnits,
  renderCoverageReport,
  markPathReadRange,
  renderReadingCoverageNudge,
  unitReadDeletions,
  unitReadRanges,
  unitsFromPlan,
  unreadReviewedPaths,
} from "./reading_coverage.ts";
import type { PacketAnswer, PacketResult, Plan } from "../types.ts";
import { compareCodeUnit } from "./strings.ts";

test("a fresh tracker reports every selected path unread", () => {
  const coverage = createReadCoverage();
  assert.deepEqual(
    unreadReviewedPaths(coverage, ["src/a.ts", "src/b.ts"]),
    ["src/a.ts", "src/b.ts"],
  );
});

test("read_file and path-scoped git_diff mark coverage", () => {
  const coverage = createReadCoverage();
  markPathRead(coverage, "./src/a.ts", "/work/repo");
  markPathRead(coverage, "src/b.ts", "/work/repo");
  assert.deepEqual(
    unreadReviewedPaths(coverage, ["src/a.ts", "src/b.ts", "src/c.ts"]),
    ["src/c.ts"],
  );
});

test("a whole-diff read covers every path", () => {
  const coverage = createReadCoverage();
  markAllRead(coverage);
  assert.deepEqual(unreadReviewedPaths(coverage, ["src/a.ts"]), []);
});

test("generated files are exempt from the nudge", () => {
  const coverage = createReadCoverage();
  const unread = unreadReviewedPaths(coverage, [
    "src/a.ts",
    "src/types.gen.ts",
    "web/app.min.js",
    "api/service.pb.go",
  ]);
  assert.deepEqual(unread, ["src/a.ts"]);
});

test("isGeneratedPath matches generated shapes but not hand-written sources", () => {
  assert.equal(isGeneratedPath("src/types.gen.ts"), true);
  assert.equal(isGeneratedPath("api/service.pb.go"), true);
  assert.equal(isGeneratedPath("src/client.generated.ts"), true);
  assert.equal(isGeneratedPath("src/a.ts"), false);
  assert.equal(isGeneratedPath("out/handwritten.ts"), false);
});

test("an absent tracker never nudges", () => {
  assert.deepEqual(unreadReviewedPaths(undefined, ["src/a.ts"]), []);
});

test("the nudge is deterministic, bounded, and names the gap", () => {
  const paths = Array.from({ length: NUDGE_MAX_PATHS + 3 }, (_, i) => `src/f${i}.ts`);
  const text = renderReadingCoverageNudge(paths);
  assert.match(text, /reading coverage:/);
  assert.match(text, new RegExp(`and 3 more`));
  assert.match(text, /src\/f0\.ts/);
  assert.equal(text, renderReadingCoverageNudge(paths));
  assert.equal(renderReadingCoverageNudge([]), "");
});

test("an absolute path returned by read_file still matches selection", () => {
  const coverage = createReadCoverage();
  markPathRead(coverage, "/work/repo/src/a.ts", "/work/repo");
  markPathRead(coverage, "./src/b.ts", "/work/repo");
  markPathRead(coverage, "../secrets/key.ts", "/work/repo");
  assert.deepEqual([...coverage.readFiles].sort(compareCodeUnit), ["src/a.ts", "src/b.ts"]);
});

// --- BOOP-1379: the units and the published coverage report -------------

const BILLING_RANGE = { path: "src/billing.ts", start: 1, end: 5 };
const LEDGER_RANGE = { path: "src/ledger.ts", start: 20, end: 30 };

const PLAN: Plan = {
  packets: [
    {
      index: 0,
      bundles: ["performance"],
      contracts: ["invoiceSummaries"],
      ranges: [BILLING_RANGE],
    },
    {
      index: 1,
      bundles: ["failure"],
      contracts: ["ledgerTotals"],
      ranges: [LEDGER_RANGE],
    },
  ],
  coverage: { changedRanges: 2, assignedRanges: 2, complete: true },
  ceiling: 3,
  ceilingExceeded: false,
};

function answer(over: Partial<PacketAnswer> = {}): PacketAnswer {
  return {
    findings: [],
    verdict: "clear",
    rangesRead: [],
    unverified: [],
    nonIssues: [],
    ...over,
  };
}

function result(index: number, over: Partial<PacketResult> = {}): PacketResult {
  return {
    index,
    answer: answer(),
    malformed: false,
    failed: false,
    reason: "",
    telemetry: null,
    ...over,
  };
}

test("the report names the units that ran and the question each one answered", () => {
  const coverage = createReadCoverage();
  recordUnits(
    coverage,
    unitsFromPlan(PLAN, [
      result(0, { answer: answer({ rangesRead: [BILLING_RANGE] }) }),
      result(1, {
        answer: answer({ verdict: "clear", rangesRead: [LEDGER_RANGE] }),
      }),
    ]),
  );
  const report = buildCoverageReport(coverage, undefined);
  assert.equal(report.units.length, 2);
  assert.equal(report.units[0]!.bundle, "performance");
  const text = renderCoverageReport(report).join("\n");
  assert.match(text, /performance/);
  assert.match(text, /failure/);
  // The question is the registry's, not a copy of it.
  assert.match(text, /Does the work cost what the change makes it cost\?/);
  assert.match(text, /What can fail here/);
});

test("a unit with clear verdict, a concern, and no read range pins the unverified branch", () => {
  const coverage = createReadCoverage();
  recordUnits(
    coverage,
    unitsFromPlan(PLAN, [
      result(0, {
        answer: answer({
          verdict: "clear",
          rangesRead: [],
          unverified: [{
            kind: "missing-context",
            question: "Does this cover the error path?",
            path: "src/billing.ts",
          }],
        }),
      }),
    ]),
  );
  const unit = coverage.units.get("0")!;
  assert.ok(unit, "the unit was recorded");
  // Without the unverified-length branch the function would return
  // the owned range. The branch exists because a unit that raised a
  // concern and named no read range has read only its declared set.
  assert.deepEqual(
    unitReadRanges(unit),
    [],
    "a unit with a concern and no read range returns the declared read set",
  );
  assert.equal(
    unit.verdict,
    "clear",
    "the verdict is clear, so the incomplete branch does not apply",
  );
});

test("a unit that judged its scope read all of it", () => {
  const coverage = createReadCoverage();
  recordUnits(
    coverage,
    unitsFromPlan(PLAN, [
      result(0, { answer: answer() }),
      result(1, { answer: answer() }),
    ]),
  );
  const report = buildCoverageReport(coverage, undefined);
  const unit = report.units[0]!;
  assert.deepEqual(unitReadRanges(unit), [BILLING_RANGE]);
  assert.deepEqual(report.unreadRanges, []);
});

test("the report names the ranges no unit read", () => {
  const coverage = createReadCoverage();
  recordUnits(
    coverage,
    unitsFromPlan(PLAN, [
      result(0, { answer: answer({ rangesRead: [BILLING_RANGE] }) }),
      // The second unit judged only part of its scope.
      result(1, {
        answer: answer({ verdict: "incomplete", rangesRead: [] }),
      }),
    ]),
  );
  const report = buildCoverageReport(coverage, undefined);
  assert.deepEqual(report.unreadRanges, [LEDGER_RANGE]);
  const text = renderCoverageReport(report).join("\n");
  assert.match(text, /Ranges no unit read \(1\)/);
  assert.match(text, /src\/ledger\.ts:20-30/);
});

test("a unit that never answered leaves its whole scope unread", () => {
  const coverage = createReadCoverage();
  recordUnits(
    coverage,
    unitsFromPlan(PLAN, [
      result(0, { answer: answer({ rangesRead: [BILLING_RANGE] }) }),
      result(1, { failed: true, reason: "the packet's call failed" }),
    ]),
  );
  const report = buildCoverageReport(coverage, undefined);
  assert.deepEqual(report.unreadRanges, [LEDGER_RANGE]);
  const text = renderCoverageReport(report).join("\n");
  assert.match(text, /no answer \(the packet's call failed\)/);
});

test("the report names every concern no unit could settle", () => {
  const coverage = createReadCoverage();
  recordUnits(
    coverage,
    unitsFromPlan(PLAN, [
      result(0, {
        answer: answer({
          verdict: "incomplete",
          rangesRead: [BILLING_RANGE],
          unverified: [
            {
              kind: "missing-context",
              question: "Which fixture covers the retry path?",
              path: "src/billing.ts",
              line: 12,
              needed: "test/retry_test.ts",
            },
          ],
        }),
      }),
      result(1, {
        answer: answer({
          verdict: "incomplete",
          unverified: [
            {
              kind: "external-fact",
              question: "How does the billing provider handle a partial refund?",
            },
          ],
        }),
      }),
    ]),
  );
  const report = buildCoverageReport(coverage, undefined);
  assert.equal(report.unverified.length, 2);
  const text = renderCoverageReport(report).join("\n");
  assert.match(text, /Concerns no unit could settle \(2\)/);
  assert.match(text, /missing-context/);
  assert.match(text, /Which fixture covers the retry path\?/);
  assert.match(text, /src\/billing\.ts:12/);
  assert.match(text, /test\/retry_test\.ts/);
  assert.match(text, /external-fact/);
});

test("the same concern from two units is one concern", () => {
  const concern = {
    kind: "missing-context" as const,
    question: "Which fixture covers the retry path?",
    path: "src/billing.ts",
  };
  const coverage = createReadCoverage();
  recordUnits(
    coverage,
    unitsFromPlan(PLAN, [
      result(0, { answer: answer({ verdict: "incomplete", unverified: [concern] }) }),
      result(1, { answer: answer({ verdict: "incomplete", unverified: [concern] }) }),
    ]),
  );
  const report = buildCoverageReport(coverage, undefined);
  assert.equal(report.unverified.length, 1);
});

test("a fallback run says the fallback ran and claims no coverage", () => {
  const coverage = createReadCoverage();
  recordUnits(coverage, unitsFromPlan(undefined, []));
  const report = buildCoverageReport(coverage, {
    stage: "survey",
    reason: "the survey named no contract card",
  });
  const text = renderCoverageReport(report).join("\n");
  assert.match(text, /could not be produced/);
  assert.match(text, /the survey named no contract card/);
  assert.match(text, /chunk partition and the skill dispatch/);
  assert.match(text, /claims no covered range/);
  // The fallback already rides the prompt as its own gap, so the
  // report adds no second statement.
  assert.equal(coverageGapLine(report), "");
});

test("the gap line names the gaps and is empty when there are none", () => {
  const coverage = createReadCoverage();
  recordUnits(
    coverage,
    unitsFromPlan(PLAN, [
      result(0, { answer: answer({ rangesRead: [BILLING_RANGE] }) }),
      result(1, { answer: answer({ rangesRead: [LEDGER_RANGE] }) }),
    ]),
  );
  const clean = buildCoverageReport(coverage, undefined);
  assert.equal(coverageGapLine(clean), "");

  recordUnits(
    coverage,
    unitsFromPlan(PLAN, [
      result(0, { answer: answer({ rangesRead: [BILLING_RANGE] }) }),
      result(1, { failed: true, reason: "the packet's call failed" }),
    ]),
  );
  const gap = coverageGapLine(buildCoverageReport(coverage, undefined));
  assert.match(gap, /review coverage:/);
  assert.match(gap, /1 of 2 unit\(s\) did not answer/);
  assert.match(gap, /1 changed range\(s\) no unit read/);
});

test("BOOP-1396: the report states that changed ranges and deleted lines are tracked separately", () => {
  const coverage = createReadCoverage();
  recordUnits(
    coverage,
    unitsFromPlan(PLAN, [result(0, { answer: answer({ rangesRead: [BILLING_RANGE] }) })]),
  );
  const text = renderCoverageReport(buildCoverageReport(coverage, undefined)).join("\n");
  assert.match(text, /changed ranges and deleted lines/);
  assert.match(text, /pure deletions and deleted files/);
  assert.match(text, /any deletion no unit read is listed below/);
});

test("an absent tracker reports no units", () => {
  const report = buildCoverageReport(undefined, undefined);
  assert.deepEqual(report.units, []);
  assert.deepEqual(report.unreadRanges, []);
  assert.deepEqual(report.unverified, []);
  assert.match(renderCoverageReport(report).join("\n"), /No unit of the plan ran/);
});

test("BOOP-1394: published coverage names every concern bundle and question a multi-bundle unit answered", () => {
  const multiPlan: Plan = {
    packets: [
      {
        index: 0,
        bundles: ["failure", "maintainability"],
        contracts: ["billing checkout"],
        ranges: [BILLING_RANGE],
      },
    ],
    coverage: { changedRanges: 1, assignedRanges: 1, complete: true },
    ceiling: 8,
    ceilingExceeded: false,
  };
  const coverage = createReadCoverage();
  recordUnits(
    coverage,
    unitsFromPlan(multiPlan, [result(0, { answer: answer({ rangesRead: [BILLING_RANGE] }) })]),
  );
  const text = renderCoverageReport(buildCoverageReport(coverage, undefined)).join("\n");
  assert.match(text, /Each unit below is one review packet/);
  assert.match(text, /concern question or questions listed on its line/);
  assert.match(text, /`failure`, `maintainability`/);
  assert.match(text, /What can fail here/);
  assert.match(text, /Will this still read clearly/);
});

test("#1672: an unknown-bundle remap is carried into the run artifact and rendered for the reviewer", () => {
  const coverage = createReadCoverage();
  const remaps = [{
    packet: 0,
    findingId: "f-template-copy",
    rawBundle: "failure | maintainability",
    fallbackBundle: "failure",
  }];
  recordUnits(
    coverage,
    unitsFromPlan(PLAN, [
      result(0, {
        answer: answer({ rangesRead: [BILLING_RANGE] }),
        bundleRemaps: remaps,
      }),
      result(1, { answer: answer({ rangesRead: [LEDGER_RANGE] }) }),
    ]),
  );
  const report = buildCoverageReport(coverage, undefined);
  assert.deepEqual(report.units[0]!.bundleRemaps, remaps);
  assert.equal(report.units[1]!.bundleRemaps, undefined);
  const text = renderCoverageReport(report).join("\n");
  assert.match(text, /Findings re-attributed from an unknown bundle \(1\)/);
  assert.match(text, /`f-template-copy` named `failure \| maintainability`/);
  assert.match(text, /packet 0's bundles; attributed to `failure`/);
  assert.match(coverageGapLine(report), /1 finding\(s\) re-attributed from an unknown bundle/);
  // A clean run's gap line stays empty.
  recordUnits(
    coverage,
    unitsFromPlan(PLAN, [
      result(0, { answer: answer({ rangesRead: [BILLING_RANGE] }) }),
      result(1, { answer: answer({ rangesRead: [LEDGER_RANGE] }) }),
    ]),
  );
  assert.equal(coverageGapLine(buildCoverageReport(coverage, undefined)), "");
});

test("BOOP-1396: published coverage names deletions no unit read and clears them when read", () => {
  const deletionPlan: Plan = {
    packets: [
      {
        index: 0,
        bundles: ["failure"],
        contracts: ["billing checkout"],
        ranges: [BILLING_RANGE],
        deletions: [
          { path: "src/billing.ts", oldStart: 30, oldEnd: 35, deletedFile: false },
          { path: "src/legacy.ts", oldStart: 1, oldEnd: 20, deletedFile: true },
        ],
      },
    ],
    coverage: {
      changedRanges: 1,
      assignedRanges: 1,
      deletedRanges: 2,
      assignedDeletedRanges: 2,
      complete: true,
    },
    ceiling: 8,
    ceilingExceeded: false,
  };

  // Unanswered unit leaves both deletions unread and listed explicitly.
  const unreadCoverage = createReadCoverage();
  recordUnits(
    unreadCoverage,
    unitsFromPlan(deletionPlan, [
      result(0, { failed: true, reason: "the packet timed out" }),
    ]),
  );
  const unreadReport = buildCoverageReport(unreadCoverage, undefined);
  assert.equal(unreadReport.unreadDeletions?.length, 2);
  const rendered = renderCoverageReport(unreadReport).join("\n");
  assert.match(rendered, /Deletions no unit read \(2\):/);
  assert.match(rendered, /`src\/billing\.ts` \(deleted old lines 30 to 35\)/);
  assert.match(rendered, /`src\/legacy\.ts` \(deleted file, old lines 1 to 20\)/);
  assert.match(coverageGapLine(unreadReport), /2 deletion\(s\) no unit read/);

  // Answered clear unit with no unverified concerns clears the unread deletions.
  const readCoverage = createReadCoverage();
  recordUnits(
    readCoverage,
    unitsFromPlan(deletionPlan, [
      result(0, { answer: answer({ rangesRead: [BILLING_RANGE], verdict: "clear" }) }),
    ]),
  );
  const readReport = buildCoverageReport(readCoverage, undefined);
  assert.deepEqual(readReport.unreadDeletions, []);
  assert.doesNotMatch(renderCoverageReport(readReport).join("\n"), /Deletions no unit read/);

  // An incomplete unit leaves its owned deletions unread.
  const incompleteCoverage = createReadCoverage();
  recordUnits(
    incompleteCoverage,
    unitsFromPlan(deletionPlan, [
      result(0, { answer: answer({ verdict: "incomplete", rangesRead: [BILLING_RANGE] }) }),
    ]),
  );
  assert.deepEqual(unitReadDeletions(incompleteCoverage.units.get("0")!), []);
  assert.equal(buildCoverageReport(incompleteCoverage, undefined).unreadDeletions?.length, 2);

  // A clear unit that raised an unverified concern also leaves its owned deletions unread.
  const unverifiedCoverage = createReadCoverage();
  recordUnits(
    unverifiedCoverage,
    unitsFromPlan(deletionPlan, [
      result(0, {
        answer: answer({
          verdict: "clear",
          rangesRead: [BILLING_RANGE],
          unverified: [
            {
              kind: "missing-context",
              question: "Are any callers still invoking the deleted helper?",
              path: "src/legacy.ts",
            },
          ],
        }),
      }),
    ]),
  );
  assert.deepEqual(unitReadDeletions(unverifiedCoverage.units.get("0")!), []);
  assert.equal(buildCoverageReport(unverifiedCoverage, undefined).unreadDeletions?.length, 2);
});

// --- the paged read: coverage follows the pages, not the flag ----------

test("the pages that cover a file grant coverage for it", () => {
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 0, to: 100, totalChars: 250 });
  assert.deepEqual([...coverage.readFiles], []);
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 100, to: 250, totalChars: 250 });
  assert.deepEqual([...coverage.readFiles], ["src/a.ts"]);
});

test("the pages of a file grant coverage in any order", () => {
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 200, to: 250, totalChars: 250 });
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 0, to: 200, totalChars: 250 });
  assert.deepEqual([...coverage.readFiles], ["src/a.ts"]);
});

test("a page that starts past the first byte grants no coverage", () => {
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 150, to: 250, totalChars: 250 });
  assert.deepEqual([...coverage.readFiles], []);
  assert.deepEqual(unreadReviewedPaths(coverage, ["src/a.ts"]), ["src/a.ts"]);
});

test("a page that stops short of the end grants no coverage", () => {
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 0, to: 100, totalChars: 250 });
  assert.deepEqual([...coverage.readFiles], []);
});

test("a gapped read grants no coverage", () => {
  // The model saw the first page and the last character, and
  // nothing between them. The endpoints are covered, so a check on
  // the endpoints alone would call this a read — and the narrator's
  // nudge would stop naming a file the model saw 41% of.
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 0, to: 40, totalChars: 100 });
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 99, to: 100, totalChars: 100 });
  assert.deepEqual([...coverage.readFiles], []);
  assert.deepEqual(unreadReviewedPaths(coverage, ["src/a.ts"]), ["src/a.ts"]);
});

test("the page that closes a gapped read grants coverage", () => {
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 0, to: 40, totalChars: 100 });
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 99, to: 100, totalChars: 100 });
  // The middle page closes the hole, and the file is covered.
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 40, to: 99, totalChars: 100 });
  assert.deepEqual([...coverage.readFiles], ["src/a.ts"]);
});

test("an empty page grants no coverage", () => {
  // A read past the end of the file saw nothing at all.
  const coverage = createReadCoverage();
  markPathReadRange(coverage, "src/a.ts", "/work/repo", { from: 250, to: 250, totalChars: 250 });
  assert.deepEqual([...coverage.readFiles], []);
});
