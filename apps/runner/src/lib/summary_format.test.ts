import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeReviewConfidence,
  computeReviewVerdict,
  deriveReviewCoverage,
  extractVerdictToken,
  formatReviewAndVerdict,
  formatReviewComment,
  openBlockingCount,
  renderConvergenceBlock,
  signalBlockers,
  stripEmojiFromProse,
  unanchoredBullet,
  writeNarrateMergeSignal,
} from "./summary_format.ts";
import type { Finding, PacketResult, State } from "../types.ts";

function finding(partial: Partial<Finding>): Finding {
  return {
    id: "B1",
    expert: "regression-hunter",
    severity: "blocking",
    title: "t",
    body: "b",
    path: "src/a.ts",
    line: 10,
    ...partial,
  } as Finding;
}

function findings(): Finding[] {
  return [
    finding({ id: "B1", severity: "blocking", path: "src/a.ts", line: 10 }),
    finding({ id: "F1", severity: "follow-up", path: "src/b.ts", line: 20 }),
    finding({ id: "O1", severity: "optional", path: "src/c.ts", line: 30 }),
  ];
}

function tableSummary(): string {
  return [
    "## TL;DR",
    "",
    "The wrapper is solid. One marker gap needs a look.",
    "",
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "| B1 | 🔴 Blocking | `apps/x/workflow.ts:2773` | Prompt marker pair omits the skill paths |",
    "| F1 | 🟡 Follow-up | `apps/x/workflow.test.ts:5509` | Only the prompt-level framing test seeds an empty skill list |",
    "| O1 | 🟢 Optional | `apps/x/prompt_parts.ts:138` | Pair shape has no exported name |",
    "",
    "## Inline comments",
    "",
    "B1 is the one to fix first.",
    "",
    "## Non-Issues (explicitly verified)",
    "",
    "- `untrustedDelimiters` terminates for any input.",
    "- `wrapUntrusted` preserves the body byte for byte.",
    "",
    "## What this PR does well",
    "",
    "The escalation loop is short and terminating.",
    "",
    "Changes requested",
  ].join("\n");
}

test("formatReviewComment: the findings table becomes a presented table", () => {
  const out = formatReviewComment(tableSummary(), findings());
  // Two columns: the joined id+tier badge, and the finding with its
  // location as the sub line. The header, separator, and first row
  // must be contiguous — a blank line anywhere in that run stops GFM
  // from rendering a table at all, so the three are asserted as one
  // string.
  assert.match(
    out,
    /\| ID \| Finding \|\n\| -- \| ------- \|\n\| !\[B1 Blocking\]\(https:\/\/shieldcn\.dev\/group\/badge\/B1-grey\+badge\/Blocking-critical\.svg\?size=xs&color=critical\) \| \*\*Prompt marker pair omits the skill paths\*\*<br><sub>`apps\/x\/workflow\.ts:2773`<\/sub> \|/,
  );
  assert.match(out, /!\[F1 Follow-up\].*Only the prompt-level framing test/);
  assert.match(out, /<sub>`apps\/x\/workflow\.test\.ts:5509`<\/sub>/);
  assert.ok(!out.includes("| ID | Tier |"), "the narrator's table header is gone");
  assert.ok(!out.includes("🔴"), "tier emoji gone");
});

test("formatReviewComment: a finding with a verification receipt carries the verification line (BOOP-320)", () => {
  // The receipt line is deterministic, not narrator-dependent: the
  // narrator receives it as input but may drop it from its prose,
  // and the #677 live run posted summaries with receipts in
  // findings.json and no line in the comment.
  const withReceipt = findings().map((f) =>
    f.id === "B1"
      ? finding({
          id: "B1",
          severity: "blocking",
          path: "src/a.ts",
          line: 10,
          verification: {
            description: "discount(1000, 10) != 900",
            interpreter: "python3",
            status: "confirmed",
            exitCode: 0,
          },
        })
      : f,
  );
  const out = formatReviewComment(tableSummary(), withReceipt);
  assert.ok(
    out.includes("verification: confirmed — discount(1000, 10) != 900"),
    out,
  );
  // No receipt, no line.
  assert.ok(!formatReviewComment(tableSummary(), findings()).includes("verification:"));
});

test("formatReviewComment: the unanchored findings get the same table shape", () => {
  // The bullets are built by unanchoredBullet — the same builder the
  // fold (workflow.ts) calls — so this test parses the producer's
  // real output, not a hand-copy of its shape. The fold emits a bare
  // path, never a path:line: an unanchored finding has no inline key,
  // so a line reference would be stripped by the placement check and
  // the sub line would never ship.
  const summary = [
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "| B1 | Blocking | `apps/x/workflow.ts:2773` | Off-by-one |",
    "",
    "## Findings without a resolved anchor",
    "",
    "These findings could not be anchored to a line in the diff.",
    "",
    unanchoredBullet("F2", "apps/x/workflow.test.ts", "Only the prompt-level framing test seeds an empty skill list"),
    "",
    "Commented",
  ].join("\n");
  const out = formatReviewComment(summary, findings());
  assert.match(out, /## Findings without a resolved anchor/);
  assert.match(out, /\| ID \| Finding \|\n\| -- \| ------- \|\n\| !\[F2 Follow-up\]\(https:\/\/shieldcn\.dev\/group\/badge\/F2-grey\+badge\/Follow--up-important\.svg\?size=xs&color=important\) \| \*\*Only the prompt-level framing test seeds an empty skill list\*\*<br><sub>`apps\/x\/workflow\.test\.ts`<\/sub> \|/);
  assert.ok(!out.includes("- `F2` (apps/x"), "the bullet form is gone");
});

test("formatReviewComment: an unanchored row carries its finding's verification receipt (BOOP-320)", () => {
  const summary = [
    "## Findings without a resolved anchor",
    "",
    unanchoredBullet("avg-empty-raises", "apps/x/workflow.ts", "average raises on empty input"),
    "",
    "Commented",
  ].join("\n");
  const withReceipt = [
    finding({
      id: "avg-empty-raises",
      severity: "follow-up",
      path: "apps/x/workflow.ts",
      verification: {
        description: "average([]) raises instead of returning 0.0",
        interpreter: "python3",
        status: "unverified",
        exitCode: 1,
        reason: "the script exited 1",
      },
    }),
  ];
  const out = formatReviewComment(summary, withReceipt);
  assert.ok(
    out.includes(
      "verification: not confirmed — average([]) raises instead of returning 0.0",
    ),
    out,
  );
});

test("formatReviewComment: an unanchored path with spaces keeps its location", () => {
  // Git paths carry spaces, and the fold emits them verbatim. The
  // location must survive into the sub line, not dissolve into the
  // body cell.
  const summary = [
    "## Findings without a resolved anchor",
    "",
    unanchoredBullet("F1", "docs/My File.md", "the doc is stale"),
    "",
    "Commented",
  ].join("\n");
  const out = formatReviewComment(summary, findings());
  assert.match(
    out,
    /\| !\[F1 Follow-up\]\([^)]*\) \| \*\*the doc is stale\*\*<br><sub>`docs\/My File\.md`<\/sub> \|/,
  );
});

test("formatReviewComment: a parenthesized prose bullet is not a location", () => {
  // `(nit) rename the flag` is prose, not a path: the parenthetical
  // must stay in the body cell — and since it carries neither an id
  // nor a path, the bullet is not the runner's shape and the section
  // bails rather than inventing a row.
  const summary = [
    "## Findings without a resolved anchor",
    "",
    "- (nit) rename the flag",
    "",
    "Commented",
  ].join("\n");
  const out = formatReviewComment(summary, findings());
  assert.match(out, /- \(nit\) rename the flag/);
  assert.ok(!out.includes("<sub>`nit`</sub>"), "prose rendered as a location");
  assert.ok(!out.includes("| ID | Finding |"), "no half-rendered table");
});

test("formatReviewComment: an unanchored body with a pipe cannot break the table", () => {
  // The body is the first line of an inline comment, which often
  // carries code with a pipe (`a || b`, `x | y`). Unescaped, it ends
  // the cell and splits the row into extra columns.
  const summary = [
    "## Findings without a resolved anchor",
    "",
    unanchoredBullet("F1", "apps/x/workflow.ts", "`run() || fallback()` hides the error path | silently"),
    "",
    "Commented",
  ].join("\n");
  const out = formatReviewComment(summary, findings());
  assert.ok(out.includes("\\| silently"), `pipe not escaped: ${out}`);
  assert.ok(
    !/\*\*[^|]*[^\\]\|[^|]*\*\*/.test(out),
    `an unescaped pipe reached a table cell: ${out}`,
  );
});

test("formatReviewComment: an unanchored finding with an empty body still lands", () => {
  // The fold invariant (workflow.ts) is that every comment passed to
  // it lands in the posted review. A body that reduces to empty must
  // not drop the row — the id and the path still identify it, so the
  // cell reads as "no description" (an em dash, distinct from the
  // identity column's "(no id)").
  const summary = [
    "## Findings without a resolved anchor",
    "",
    unanchoredBullet("F3", "apps/x/workflow.ts", ""),
    "",
    "Commented",
  ].join("\n");
  const out = formatReviewComment(summary, findings());
  assert.match(
    out,
    /\| !\[F3 Follow-up\]\([^)]*\) \| —<br><sub>`apps\/x\/workflow\.ts`<\/sub> \|/,
  );
  assert.ok(!out.includes("- `F3`"), "the finding rendered as a bullet, not a row");
});

test("formatReviewComment: an id-less unanchored bullet still renders a row", () => {
  // The fold emits `- (path) body` when the comment carried no
  // narrator id. It is a conforming shape — the finding must reach
  // the table with a plain fallback in the identity column. The
  // wording differs from the body's em dash so the reader can tell
  // which field is missing when either column shows a filler.
  const summary = [
    "## Findings without a resolved anchor",
    "",
    unanchoredBullet(null, "apps/x/workflow.ts", "The fold emits this shape for an id-less comment"),
    "",
    "Commented",
  ].join("\n");
  const out = formatReviewComment(summary, findings());
  assert.match(
    out,
    /\| \(no id\) \| \*\*The fold emits this shape for an id-less comment\*\*<br><sub>`apps\/x\/workflow\.ts`<\/sub> \|/,
  );
});

test("formatReviewComment: a nonconforming unanchored bullet leaves the section alone", () => {
  const summary = [
    "## Findings without a resolved anchor",
    "",
    "- a bullet the runner did not write",
    "",
    "Commented",
  ].join("\n");
  const out = formatReviewComment(summary, findings());
  assert.match(out, /- a bullet the runner did not write/);
  assert.ok(!out.includes("| ID | Finding |"), "no half-rendered table");
});

test("formatReviewComment: a missing path cell falls back to the canonical finding", () => {
  const summary = tableSummary().replace(
    "| B1 | 🔴 Blocking | `apps/x/workflow.ts:2773` |",
    "| B1 | 🔴 Blocking |  |",
  );
  const out = formatReviewComment(summary, findings());
  assert.match(out, /<sub>`src\/a\.ts:10`<\/sub>/);
});

test("formatReviewComment: Non-Issues moves after does-well and collapses", () => {
  const out = formatReviewComment(tableSummary(), findings());
  const wellAt = out.indexOf("## What this PR does well");
  const detailsAt = out.indexOf("<details>");
  assert.ok(wellAt >= 0 && detailsAt > wellAt, "Non-Issues collapsed after does-well");
  assert.match(
    out,
    /<details>\n<summary>Non-Issues \(explicitly verified\)<\/summary>\n\n- `untrustedDelimiters` terminates for any input\./,
  );
  assert.ok(!/\n## Non-Issues/.test(out), "the heading is replaced by the details block");
});

test("formatReviewComment: Non-Issues collapses in place when does-well is missing", () => {
  const summary = tableSummary()
    .replace(/## What this PR does well[\s\S]*?The escalation loop is short and terminating\./, "## TL;DR extra")
    .replace("## TL;DR\n\nThe wrapper is solid. One marker gap needs a look.\n\n", "");
  const out = formatReviewComment(summary, findings());
  assert.match(out, /<details>\n<summary>Non-Issues \(explicitly verified\)<\/summary>/);
});

test("formatReviewComment: strips the closing verdict token", () => {
  const out = formatReviewComment(tableSummary(), findings());
  assert.ok(!/\nChanges requested$/.test(out), "token line removed");
  assert.ok(!out.includes("Changes requested\n"), "token gone from the body");
});

test("formatReviewComment: no findings table passes through (token + emoji only)", () => {
  const summary = "## TL;DR\n\nNo blocking issues found.\n\nApproving";
  const out = formatReviewComment(summary, []);
  assert.match(out, /## TL;DR/);
  assert.ok(!out.includes("Approving"));
});

test("formatReviewComment: leaves a nonconforming section alone rather than deleting it", () => {
  const summary = [
    "## Findings",
    "",
    "The narrator wrote prose instead of a table.",
    "",
    "Commented",
  ].join("\n");
  const out = formatReviewComment(summary, findings());
  assert.match(out, /The narrator wrote prose instead of a table\./);
});

test("extractVerdictToken: standalone line only", () => {
  const withToken = "body\n\nApproving";
  assert.deepEqual(extractVerdictToken(withToken), { body: "body", verdict: "approved" });
  // Prose mention is not a token.
  const prose = "The team may Approving this later.\n\nCommented";
  const res = extractVerdictToken(prose);
  assert.equal(res.verdict, "commented");
  assert.match(res.body, /may Approving this later/);
  const none = extractVerdictToken("no token here");
  assert.equal(none.verdict, null);
  assert.equal(none.body, "no token here");
});

const NO_EXCLUSIONS = new Set<string>();

test("merge signal: an open blocking finding holds the verdict and the badge", () => {
  const blocking = [finding({ severity: "blocking" })];
  assert.equal(openBlockingCount(blocking, [], NO_EXCLUSIONS), 1);
  assert.equal(
    computeReviewConfidence({
      coverage: "complete",
      openBlocking: openBlockingCount(blocking, [], NO_EXCLUSIONS),
    }),
    "low",
  );
  assert.equal(
    computeReviewVerdict({
      findings: blocking,
      carried: [],
      excludeIds: NO_EXCLUSIONS,
      confidence: "low",
    }),
    "changes-requested",
  );
});

test("merge signal: follow-ups and optionals never hold an approval back", () => {
  // Blocking-only verdict: the tier mix below blocking is listed for the
  // author and leaves the signal alone.
  const findings = [
    finding({ severity: "follow-up" }),
    finding({ severity: "optional" }),
    finding({ severity: "info" }),
  ];
  const openBlocking = openBlockingCount(findings, [], NO_EXCLUSIONS);
  const confidence = computeReviewConfidence({ coverage: "complete", openBlocking });
  assert.equal(confidence, "high");
  assert.equal(
    computeReviewVerdict({
      findings,
      carried: [],
      excludeIds: NO_EXCLUSIONS,
      confidence,
    }),
    "approved",
  );
});

test("merge signal: partial coverage comments, failed coverage is low and never approves", () => {
  assert.equal(
    computeReviewConfidence({
      coverage: "partial",
      openBlocking: openBlockingCount([], [], NO_EXCLUSIONS),
    }),
    "medium",
  );
  assert.equal(
    computeReviewVerdict({
      findings: [],
      carried: [],
      excludeIds: NO_EXCLUSIONS,
      confidence: "medium",
    }),
    "commented",
  );
  assert.equal(
    computeReviewConfidence({
      coverage: "failed",
      openBlocking: openBlockingCount([], [], NO_EXCLUSIONS),
    }),
    "low",
  );
  assert.equal(
    computeReviewVerdict({
      findings: [],
      carried: [],
      excludeIds: NO_EXCLUSIONS,
      confidence: "low",
    }),
    "changes-requested",
  );
});

test("merge signal: a passed check stamped blocking is not a defect", () => {
  // The round-6 shape: a non-issue carries the blocking severity its
  // expert gave it, the table shows no blocker, and the verdict must
  // still approve.
  const nonIssue = [finding({ severity: "blocking", kind: "non-issue" })];
  assert.equal(openBlockingCount(nonIssue, [], NO_EXCLUSIONS), 0);
  const confidence = computeReviewConfidence({
    coverage: "complete",
    openBlocking: openBlockingCount(nonIssue, [], NO_EXCLUSIONS),
  });
  assert.equal(
    computeReviewVerdict({
      findings: nonIssue,
      carried: [],
      excludeIds: NO_EXCLUSIONS,
      confidence,
    }),
    "approved",
  );
});

test("merge signal: a pre-existing note does not hold the verdict (BOOP-471)", () => {
  // The gate stamped the finding as unchanged at base and moved it to
  // the labeled note. Counting it here would undo that demotion.
  const stamped = [
    finding({
      id: "B1",
      severity: "blocking",
      path: "src/old.ts",
      preExisting: true,
    }),
  ];
  const excludeIds = new Set(["B1"]);
  assert.equal(openBlockingCount(stamped, [], excludeIds), 0);
  const confidence = computeReviewConfidence({
    coverage: "complete",
    openBlocking: openBlockingCount(stamped, [], excludeIds),
  });
  assert.equal(
    computeReviewVerdict({
      findings: stamped,
      carried: [],
      excludeIds,
      confidence,
    }),
    "approved",
  );
  // The exclusion is what demotes it: without the gate's id it blocks.
  assert.equal(openBlockingCount(stamped, [], NO_EXCLUSIONS), 1);
});

test("signalBlockers drops a carried blocker on the stamped coordinate", () => {
  const state = {
    findings: [
      finding({
        id: "B1",
        severity: "blocking",
        path: "src/old.ts",
        line: 10,
        preExisting: true,
      }),
    ],
    priorFindings: [
      {
        ...finding({ id: "old", severity: "blocking", path: "src/old.ts", line: 10 }),
        status: "still-open",
        rationale: "",
      },
      {
        ...finding({ id: "new", severity: "blocking", path: "src/new.ts", line: 20 }),
        status: "still-open",
        rationale: "",
      },
    ],
  } as unknown as State;
  const { excludeIds, carried } = signalBlockers(state);
  assert.deepEqual([...excludeIds], ["B1"]);
  assert.deepEqual(carried.map((c) => c.path), ["src/new.ts"]);
});

test("signalBlockers keeps a carried blocker when an unrelated finding shares its path", () => {
  // The stamped finding is on line 50; the carried blocker is on line
  // 10. A path-level exclusion would erase the blocker (PR #932 B1).
  const state = {
    findings: [
      finding({
        id: "B1",
        severity: "blocking",
        path: "src/a.ts",
        line: 50,
        preExisting: true,
      }),
    ],
    priorFindings: [
      {
        ...finding({ id: "old", severity: "blocking", path: "src/a.ts", line: 10 }),
        status: "still-open",
        rationale: "",
      },
    ],
  } as unknown as State;
  const { excludeIds, carried } = signalBlockers(state);
  assert.deepEqual(carried.map((c) => c.line), [10]);
  const confidence = computeReviewConfidence({
    coverage: "complete",
    openBlocking: openBlockingCount(state.findings, carried, excludeIds),
  });
  assert.equal(confidence, "low");
});

test("signalBlockers clears a moved pre-existing finding by its snippet", () => {
  // The prior-findings classifier re-anchors a moved snippet but keeps
  // the old line. The coordinate differs, the snippet does not, so the
  // demoted finding must clear the carried blocker (PR #932 TRAP-1).
  const moved = {
    findings: [
      finding({
        id: "B1",
        severity: "blocking",
        path: "src/a.ts",
        line: 60,
        snippet: "if (x) return;",
        preExisting: true,
      }),
    ],
    priorFindings: [
      {
        ...finding({
          id: "old",
          severity: "blocking",
          path: "src/a.ts",
          line: 10,
          snippet: "if (x) return;",
        }),
        status: "still-open",
        rationale: "",
      },
    ],
  } as unknown as State;
  assert.deepEqual(signalBlockers(moved).carried, []);
  // A different snippet is a different concern and stays carried.
  const unrelated = {
    ...moved,
    findings: [
      finding({
        id: "B1",
        severity: "blocking",
        path: "src/a.ts",
        line: 60,
        snippet: "if (y) return;",
        preExisting: true,
      }),
    ],
  } as unknown as State;
  assert.equal(signalBlockers(unrelated).carried.length, 1);
});

test("merge signal: a carried blocker holds the verdict until it is fixed or re-raised", () => {
  const carried = [{ path: "src/a.ts" }];
  // Still open, nothing current on that path: it holds the verdict.
  assert.equal(openBlockingCount([], carried, NO_EXCLUSIONS), 1);
  // A current blocking finding on the same path is the same blocker.
  const reraised = [finding({ severity: "blocking", path: "src/a.ts" })];
  assert.equal(openBlockingCount(reraised, carried, NO_EXCLUSIONS), 1);
  // A current finding on another path does not settle it.
  const elsewhere = [finding({ severity: "follow-up", path: "src/b.ts" })];
  assert.equal(openBlockingCount(elsewhere, carried, NO_EXCLUSIONS), 1);
});

test("formatReviewAndVerdict: a carried blocker holds the posted verdict", () => {
  // The counter and the verdict must agree: this is the case the
  // counter-only test missed (PR #932 F3).
  const summary = "## TL;DR\n\nA carried blocker is still open.\n\nCommented";
  const carried = [{ path: "src/a.ts", title: "race" }];
  const res = formatReviewAndVerdict(summary, [], {
    coverage: "complete",
    carried,
    excludeIds: NO_EXCLUSIONS,
  });
  assert.equal(res.openBlocking, 1);
  assert.equal(res.confidence, "low");
  assert.equal(res.verdict, "changes-requested");
});

test("merge signal: only still-open blocking prior findings carry", () => {
  const state = {
    findings: [],
    priorFindings: [
      { ...finding({ status: "still-open", severity: "blocking", path: "a.ts" }) },
      { ...finding({ status: "fixed", severity: "blocking", path: "b.ts" }) },
      { ...finding({ status: "not-verifiable", severity: "blocking", path: "c.ts" }) },
      { ...finding({ status: "still-open", severity: "follow-up", path: "d.ts" }) },
    ].map((p) => ({ ...p, rationale: "" })),
  } as unknown as State;
  const carried = signalBlockers(state).carried;
  assert.deepEqual(carried.map((c) => c.path), ["a.ts"]);
});

test("deriveReviewCoverage: each recorded gap is partial, a missing run is failed", () => {
  const clean = { findings: [] } as unknown as State;
  assert.equal(deriveReviewCoverage(clean), "complete");
  assert.equal(
    deriveReviewCoverage({ ...clean, classifierDegraded: true } as State),
    "partial",
  );
  // BOOP-80: a TL;DR claim the severity gate could not reconcile marks
  // the run partial, so a mismatch never reads as a clean high-confidence
  // approval.
  assert.equal(
    deriveReviewCoverage({ ...clean, severityClaimDegraded: true } as State),
    "partial",
  );
  // A lens salvaged by the step-cap forced final turn contributed
  // partial findings; the run must not read as complete coverage.
  assert.equal(
    deriveReviewCoverage({
      ...clean,
      findings: [finding({ severity: "optional" })],
      lensTelemetry: [{ lens: "x", partial: true }],
    } as unknown as State),
    "partial",
  );
  assert.equal(
    deriveReviewCoverage({
      ...clean,
      chunkCoverage: {
        chunkCount: 3,
        chunksRun: 2,
        chunksFailed: 1,
        filesInScope: 9,
        filesCovered: 6,
        uncoveredPaths: [],
        failedChunks: [],
      },
    } as State),
    "partial",
  );
  // A file the chunk budget never reached is a hole, even when no
  // chunk failed (PR #932 F3).
  assert.equal(
    deriveReviewCoverage({
      ...clean,
      chunkCoverage: {
        chunkCount: 3,
        chunksRun: 3,
        chunksFailed: 0,
        filesInScope: 9,
        filesCovered: 7,
        uncoveredPaths: ["src/unreached.ts"],
        failedChunks: [],
      },
    } as State),
    "partial",
  );
  // A chunk the time budget never started is a hole too.
  assert.equal(
    deriveReviewCoverage({
      ...clean,
      chunkCoverage: {
        chunkCount: 3,
        chunksRun: 2,
        chunksFailed: 0,
        filesInScope: 9,
        filesCovered: 6,
        uncoveredPaths: [],
        unreachedChunks: [{ index: 2, paths: ["src/skipped.ts"] }],
        failedChunks: [],
      },
    } as State),
    "partial",
  );
  assert.equal(
    deriveReviewCoverage({
      ...clean,
      chunkCoverage: {
        chunkCount: 3,
        chunksRun: 0,
        chunksFailed: 0,
        filesInScope: 9,
        filesCovered: 0,
        uncoveredPaths: [],
        failedChunks: [],
      },
    } as State),
    "failed",
  );
  // A change set that needed chunks and never got them is partial; the
  // selector did not run, so the size is only partly known.
  assert.equal(
    deriveReviewCoverage({
      ...clean,
      chunkCoverage: {
        skipped: {
          reason: "the file selection did not run",
          filesInScope: 9,
        },
      },
    } as State),
    "partial",
  );
  assert.equal(deriveReviewCoverage({ ...clean, narrateFailed: true } as State), "failed");
  // Every expert failed and nothing substantive came back: the audit did not run.
  assert.equal(
    deriveReviewCoverage({
      ...clean,
      failedExperts: [{ name: "x", err: new Error("boom") }],
    } as State),
    "failed",
  );
  // One expert failed but findings still came back: covered in part.
  assert.equal(
    deriveReviewCoverage({
      findings: [finding({ severity: "optional" })],
      failedExperts: [{ name: "x", err: new Error("boom") }],
    } as unknown as State),
    "partial",
  );
  // A non-issue is not substantive, so it does not rescue an audit that did not run.
  assert.equal(
    deriveReviewCoverage({
      findings: [finding({ kind: "non-issue" })],
      failedExperts: [{ name: "x", err: new Error("boom") }],
    } as unknown as State),
    "failed",
  );
});

test("deriveReviewCoverage: packet coverage caps the signal (B + partial-read (i))", () => {
  // Decision B+(i): packet/coverage input mirrors classifierDegraded.
  // An unanswered unit (failed, malformed, or reason-bearing packet,
  // judged by reading_coverage's packetProducedAnswer) with nothing
  // reported is failed; with findings reported it is partial.
  // Unread owned ranges alone cap an answered run at partial.
  // failedExperts semantics are unchanged (see the dispatch-stage
  // pin in packet_reader.test.ts).
  const emptyAnswer = {
    findings: [],
    verdict: "clear",
    rangesRead: [],
    unverified: [],
    nonIssues: [],
  } as PacketResult["answer"];
  const packet = (
    index: number,
    over: Partial<PacketResult> = {},
  ): PacketResult => ({
    index,
    answer: emptyAnswer,
    malformed: false,
    failed: false,
    reason: "",
    telemetry: null,
    ...over,
  });
  const unread = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      path: `src/f${i}.ts`,
      start: 1,
      end: 2,
    }));
  const signal = (state: State) => {
    const coverage = deriveReviewCoverage(state);
    const confidence = computeReviewConfidence({
      coverage,
      openBlocking: openBlockingCount(
        state.findings || [],
        [],
        NO_EXCLUSIONS,
      ),
    });
    return {
      coverage,
      confidence,
      verdict: computeReviewVerdict({
        findings: state.findings || [],
        carried: [],
        excludeIds: NO_EXCLUSIONS,
        confidence,
      }),
    };
  };

  // (a) #1556 shape: the sole packet is malformed, nothing was
  // reported, and 63 owned ranges went unread. The malformed packet
  // is not in failedExperts, yet the audit did not run: failed.
  const shape1556 = {
    findings: [],
    failedExperts: [],
    packetResults: [
      packet(0, { malformed: true, reason: "reply was not JSON" }),
    ],
    coverageReport: { unreadRanges: unread(63) },
  } as unknown as State;
  assert.deepEqual(signal(shape1556), {
    coverage: "failed",
    confidence: "low",
    verdict: "changes-requested",
  });

  // (b) #1547 shape: one packet threw (it alone lands in
  // failedExperts), three are malformed, but a non-blocking finding
  // came back and ranges went unread: partial, never approved.
  const shape1547 = {
    findings: [finding({ severity: "optional" })],
    failedExperts: [{ name: "packet:0", err: new Error("boom") }],
    packetResults: [
      packet(0, { failed: true, reason: "the model refused the call" }),
      packet(1, { malformed: true, reason: "reply was not JSON" }),
      packet(2, { malformed: true, reason: "reply was not JSON" }),
      packet(3, { malformed: true, reason: "reply was not JSON" }),
    ],
    coverageReport: { unreadRanges: unread(4) },
  } as unknown as State;
  assert.deepEqual(signal(shape1547), {
    coverage: "partial",
    confidence: "medium",
    verdict: "commented",
  });

  // (c) Partial-read (i): every packet answered, but owned ranges
  // went unread and a finding came back — capped at partial, never
  // approved. Unread alone never fails an answered run, even with
  // nothing reported.
  const answeredIncomplete = {
    findings: [finding({ severity: "optional" })],
    failedExperts: [],
    packetResults: [packet(0), packet(1)],
    coverageReport: { unreadRanges: unread(2) },
  } as unknown as State;
  assert.deepEqual(signal(answeredIncomplete), {
    coverage: "partial",
    confidence: "medium",
    verdict: "commented",
  });
  assert.equal(
    deriveReviewCoverage({
      findings: [],
      packetResults: [packet(0)],
      coverageReport: { unreadRanges: unread(1) },
    } as unknown as State),
    "partial",
  );

  // Unanswered with findings reported is partial (B's else branch),
  // and a non-issue does not rescue it (not reported work).
  assert.equal(
    deriveReviewCoverage({
      findings: [finding({ severity: "follow-up" })],
      packetResults: [packet(0, { reason: "the packet produced no answer" })],
      coverageReport: { unreadRanges: [] },
    } as unknown as State),
    "partial",
  );
  assert.equal(
    deriveReviewCoverage({
      findings: [finding({ kind: "non-issue" })],
      packetResults: [packet(0, { malformed: true, reason: "not JSON" })],
      coverageReport: { unreadRanges: [] },
    } as unknown as State),
    "failed",
  );

  // A unit with no packet record is unanswered via the coverage
  // report's units (the same predicate, applied per plan packet).
  assert.equal(
    deriveReviewCoverage({
      findings: [],
      coverageReport: { units: [{ answered: false }], unreadRanges: [] },
    } as unknown as State),
    "failed",
  );
  assert.equal(
    deriveReviewCoverage({
      findings: [finding({ severity: "optional" })],
      coverageReport: { units: [{ answered: false }], unreadRanges: [] },
    } as unknown as State),
    "partial",
  );

  // narrateFailed still dominates every packet shape.
  assert.equal(
    deriveReviewCoverage({
      ...answeredIncomplete,
      narrateFailed: true,
    } as unknown as State),
    "failed",
  );

  // (d) Clean regression: all answered, nothing unread, no findings.
  const cleanPackets = {
    findings: [],
    failedExperts: [],
    packetResults: [packet(0), packet(1)],
    coverageReport: { units: [{ answered: true }, { answered: true }], unreadRanges: [] },
  } as unknown as State;
  assert.deepEqual(signal(cleanPackets), {
    coverage: "complete",
    confidence: "high",
    verdict: "approved",
  });

  // (e) Fallback regression: packet fields absent (fallback/no-plan
  // runs), so the pre-packet derivation is unchanged.
  assert.equal(
    deriveReviewCoverage({ findings: [] } as unknown as State),
    "complete",
  );
  assert.equal(
    deriveReviewCoverage({
      findings: [],
      packetResults: undefined,
      coverageReport: undefined,
      classifierDegraded: true,
    } as unknown as State),
    "partial",
  );
  assert.equal(
    deriveReviewCoverage({
      findings: [],
      packetResults: undefined,
      coverageReport: undefined,
    } as unknown as State),
    "complete",
  );
});

test("writeNarrateMergeSignal: writes the derived confidence onto the review", () => {
  const state = {
    findings: [finding({ severity: "follow-up" })],
    review: { summary: "s", inlineComments: [], confidence: "medium", telemetry: null },
    classifierDegraded: false,
  } as unknown as State;
  // The narrator said medium for follow-ups. With full coverage and no
  // blocker the derived signal is high.
  writeNarrateMergeSignal(state);
  assert.equal(state.review?.confidence, "high");
  state.findings = [finding({ severity: "blocking" })];
  writeNarrateMergeSignal(state);
  assert.equal(state.review?.confidence, "low");
});

function signalAgreement(state: State): {
  checklist: string;
  posted: ReturnType<typeof formatReviewAndVerdict>;
} {
  writeNarrateMergeSignal(state);
  const { excludeIds, carried } = signalBlockers(state);
  const posted = formatReviewAndVerdict(state.review!.summary, state.findings, {
    coverage: deriveReviewCoverage(state),
    carried,
    excludeIds,
  });
  return { checklist: state.review!.confidence, posted };
}

test("composition: a carried blocker plus a stamped same-path finding agrees", () => {
  // The risky inputs: a carried blocker on the same path as an
  // unrelated stamped finding, plus the coordinate exclusion. Both
  // derivation points must keep the blocker (PR #932 F3).
  const state = {
    findings: [
      finding({
        id: "B1",
        severity: "blocking",
        path: "src/a.ts",
        line: 50,
        preExisting: true,
      }),
    ],
    priorFindings: [
      {
        ...finding({ id: "old", severity: "blocking", path: "src/a.ts", line: 10 }),
        status: "still-open",
        rationale: "",
      },
    ],
    review: { summary: "s", inlineComments: [], confidence: "high", telemetry: null },
  } as unknown as State;
  const { checklist, posted } = signalAgreement(state);
  assert.equal(checklist, "low");
  assert.equal(posted.confidence, "low");
  assert.equal(posted.verdict, "changes-requested");
});

test("composition: a partial-coverage run agrees on medium and commented", () => {
  const state = {
    findings: [],
    priorFindings: [],
    classifierDegraded: true,
    review: { summary: "s", inlineComments: [], confidence: "high", telemetry: null },
  } as unknown as State;
  const { checklist, posted } = signalAgreement(state);
  assert.equal(checklist, "medium");
  assert.equal(posted.confidence, "medium");
  assert.equal(posted.verdict, "commented");
});

test("composition: a clean run agrees on high and approved", () => {
  const state = {
    findings: [finding({ severity: "follow-up" })],
    priorFindings: [],
    review: { summary: "s", inlineComments: [], confidence: "medium", telemetry: null },
  } as unknown as State;
  const { checklist, posted } = signalAgreement(state);
  assert.equal(checklist, "high");
  assert.equal(posted.confidence, "high");
  assert.equal(posted.verdict, "approved");
});

test("renderConvergenceBlock: null on a first review, names carried blockers", () => {
  assert.equal(renderConvergenceBlock(undefined, []), null);
  assert.equal(
    renderConvergenceBlock({ total: 0, fixed: 0, stillOpen: 0, notVerifiable: 0 }, []),
    null,
  );
  const block = renderConvergenceBlock(
    { total: 4, fixed: 2, stillOpen: 1, notVerifiable: 1 },
    [{ path: "src/a.ts", title: "Race on the ring buffer" }],
  );
  assert.ok(block);
  assert.match(block, /2 fixed, 1 still open, 1 not verifiable/);
  assert.match(block, /Race on the ring buffer \(`src\/a\.ts`\)/);
});

test("stripEmojiFromProse: removes emoji, keeps arrows and code fences", () => {
  const text = [
    "The mapping maps `d` → `document`. ✅",
    "```js",
    "const flag = '✅'; // emoji inside code stays",
    "```",
    "⚠️ heads up 🚨",
  ].join("\n");
  const out = stripEmojiFromProse(text);
  assert.match(out, /`d` → `document`/);
  assert.doesNotMatch(out.split("```")[0], /✅/);
  assert.match(out, /const flag = '✅';/);
  assert.match(out, /heads up$/m);
});

test("formatReviewAndVerdict: a downgraded finding keeps the badge and rows in agreement (F2)", () => {
  // The adversary pass runs BEFORE narrate, so a finding downgraded
  // to Follow-up is already a Follow-up when the narrator writes the
  // table and the reconciler patches it. The visible row and the
  // verdict must tell the same story: a follow-up is listed, and it
  // does not hold the verdict back.
  const downgraded = [finding({ id: "F1", severity: "follow-up" })];
  const summary = [
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "| F1 | Follow-up | `src/a.ts:10` | Ring buffer risk |",
    "",
    "Commented",
  ].join("\n");
  const res = formatReviewAndVerdict(summary, downgraded, {
    coverage: "complete",
    carried: [],
    excludeIds: NO_EXCLUSIONS,
  });
  assert.equal(res.verdict, "approved");
  assert.equal(res.confidence, "high");
  assert.match(res.summary, /!\[F1 Follow-up\]/);
  assert.doesNotMatch(res.summary, /Blocking/);
});

test("formatReviewAndVerdict: a folded blocking finding keeps the verdict conservative (F2)", () => {
  // The narrator may fold a finding into prose instead of a row (and
  // dropFindingsRows removes the row for an unanchorable finding).
  // The badge counts the real finding, so the verdict can be MORE
  // cautious than the visible rows — that direction is safe. The
  // reverse (an Approving badge beside a Follow-up row) cannot happen:
  // every visible row is reconciled against the same findings the
  // verdict reads.
  const all = [
    finding({ id: "B1", severity: "blocking", path: "src/folded.ts", line: 4 }),
    finding({ id: "F1", severity: "follow-up", path: "src/a.ts", line: 10 }),
  ];
  const summary = [
    "## Findings",
    "",
    "| ID | Tier | File : Line | Summary |",
    "|----|------|-------------|---------|",
    "| F1 | Follow-up | `src/a.ts:10` | Ring buffer risk |",
    "",
    "B1 is folded into this sentence.",
    "",
    "Commented",
  ].join("\n");
  const res = formatReviewAndVerdict(summary, all, {
    coverage: "complete",
    carried: [],
    excludeIds: NO_EXCLUSIONS,
  });
  assert.equal(res.verdict, "changes-requested", "the badge counts the folded blocking finding");
  assert.doesNotMatch(res.summary, /Blocking/, "the visible rows carry only the follow-up");
});

test("formatReviewAndVerdict: formats the body and derives the verdict together", () => {
  const res = formatReviewAndVerdict(tableSummary(), findings(), {
    coverage: "complete",
    carried: [],
    excludeIds: NO_EXCLUSIONS,
  });
  assert.match(res.summary, /!\[B1 Blocking\]/);
  assert.equal(res.verdict, "changes-requested");
  assert.equal(res.confidence, "low");
  // The clean complete-coverage path approves.
  const clean = formatReviewAndVerdict("## TL;DR\n\nAll clear.\n\nApproving", [], {
    coverage: "complete",
    carried: [],
    excludeIds: NO_EXCLUSIONS,
  });
  assert.equal(clean.verdict, "approved");
  assert.equal(clean.confidence, "high");
  assert.ok(!clean.summary.includes("Approving"));
});

// --- Also flagged (not inlined) → the presented table (BOOP-82) ----------

test("formatReviewComment: the Also-flagged section becomes the presented table (BOOP-82)", () => {
  const raw = [
    "## TL;DR",
    "",
    "One finding was folded; here it is anyway.",
    "",
    "## Also flagged (not inlined)",
    "",
    "These findings carry neither an inline comment nor a Findings-table row. " +
      "They are listed here so nothing the review posted goes unread.",
    "",
    "| ID | Tier | Location | Summary |",
    "|----|------|----------|---------|",
    "| B7 | Blocking | `src/overflow.ts:9` | The 1s deadline hides a cross-layer contract |",
    "| api-1s-deadline | Follow-up | `no anchor` | use `a \\| b` marker here |",
    "",
    "…and 2 more in the artifact bundle's findings ledger (findings.json).",
    "",
  ].join("\n");
  const out = formatReviewComment(raw, []);
  // A narrator-shaped id gets the joined badge; a canonical
  // expert-minted id renders as plain text (the fold table's rule).
  assert.match(out, /!\[B7 Blocking\]/);
  assert.match(out, /\| api-1s-deadline \|/);
  // Locations ride the same sub-line shape; the no-anchor token passes through.
  assert.match(out, /<sub>`src\/overflow\.ts:9`<\/sub>/);
  assert.match(out, /<sub>`no anchor`<\/sub>/);
  // The title's escaped pipe unescapes once, then the presented cell
  // re-escapes it once — never a doubled backslash.
  assert.match(out, /use `a \\\| b` marker here/);
  assert.doesNotMatch(out, /\\\\\|/);
  // The heading and explainer survive the rewrite.
  assert.match(out, /## Also flagged \(not inlined\)/);
  assert.match(out, /nothing the review posted goes unread/);
  // The bundle pointer stays BELOW the rows it describes — the after
  // the presented table, not riding up with the explainer (PR #744
  // review, O1).
  const pointerAt = out.indexOf("…and 2 more");
  const lastRowAt = out.lastIndexOf("<sub>`no anchor`</sub>");
  assert.ok(pointerAt > -1 && lastRowAt > -1 && pointerAt > lastRowAt,
    "the pointer must follow the presented rows");
});

test("formatReviewComment: an Also-flagged row carries its finding's verification receipt (BOOP-320)", () => {
  const raw = [
    "## Also flagged (not inlined)",
    "",
    "| ID | Tier | Location | Summary |",
    "|----|------|----------|---------|",
    "| api-1s-deadline | Follow-up | `no anchor` | use `a \\| b` marker here |",
    "",
  ].join("\n");
  const withReceipt = [
    finding({
      id: "api-1s-deadline",
      severity: "follow-up",
      path: "src/overflow.ts",
      verification: {
        description: "deadline fires at 1s under load",
        interpreter: "sh",
        status: "unverified",
        exitCode: 1,
        reason: "the script exited 1",
      },
    }),
  ];
  const out = formatReviewComment(raw, withReceipt);
  assert.ok(
    out.includes("verification: not confirmed — deadline fires at 1s under load"),
    out,
  );
  assert.ok(!out.includes("verification: unverified"), out);
});

test("formatReviewComment: a non-conforming Also-flagged row bails the rewrite (BOOP-82)", () => {
  const raw = [
    "## Also flagged (not inlined)",
    "",
    "| ID | Tier | Location | Summary |",
    "|----|------|----------|---------|",
    "| B7 | Monblocking | `src/a.ts:1` | not a tier |",
    "",
  ].join("\n");
  const out = formatReviewComment(raw, []);
  assert.match(out, /\| B7 \| Monblocking \|/, "the raw table ships untouched");
  assert.doesNotMatch(out, /!\[/);
});

test("formatReviewComment: an empty title keeps the overflow row (BOOP-82)", () => {
  const raw = [
    "## Also flagged (not inlined)",
    "",
    "| ID | Tier | Location | Summary |",
    "|----|------|----------|---------|",
    "| B7 | Blocking | `src/a.ts:1` | — |",
    "",
  ].join("\n");
  const out = formatReviewComment(raw, []);
  // The section exists so invisible findings become visible; a row the
  // runner wrote must not silently drop.
  assert.match(out, /—/);
  assert.match(out, /<sub>`src\/a\.ts:1`<\/sub>/);
});

test("formatReviewComment: a differently-cased Also-flagged heading is narrator prose, not runner-owned (BOOP-82)", () => {
  // Every reader matches the shared constant exactly. A heading that
  // varies the case is not the runner's section: it is not rewritten
  // into the presented table, so it cannot be formatted into anchors
  // the placement check would then strip (PR #744 re-review, F1).
  const raw = [
    "## ALSO FLAGGED (NOT INLINED)",
    "",
    "| ID | Tier | Location | Summary |",
    "|----|------|----------|---------|",
    "| B7 | Blocking | `src/overflow.ts:9` | contract |",
    "",
  ].join("\n");
  const out = formatReviewComment(raw, []);
  assert.match(out, /\| B7 \| Blocking \|/, "the raw table ships untouched");
  assert.doesNotMatch(out, /!\[/, "no presented rewrite for a case variant");
});
