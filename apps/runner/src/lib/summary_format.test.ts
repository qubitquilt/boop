import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeReviewVerdict,
  extractVerdictToken,
  formatReviewAndVerdict,
  formatReviewComment,
  stripEmojiFromProse,
} from "./summary_format.ts";
import type { Finding } from "../types.ts";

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

test("formatReviewComment: the findings table becomes a badge list", () => {
  const out = formatReviewComment(tableSummary(), findings());
  // Badge + summary main line + path sub line; no table syntax left.
  assert.match(out, /- !\[B1 Blocking\]\(https:\/\/img\.shields\.io\/badge\/B1%20Blocking-Blocking-critical\?style=flat-square\) \*\*Prompt marker pair omits the skill paths\*\*/);
  assert.match(out, /\n  <sub>`apps\/x\/workflow\.ts:2773`<\/sub>/);
  assert.match(out, /- !\[F1 Follow-up\].*Only the prompt-level framing test/);
  assert.match(out, /\n  <sub>`apps\/x\/workflow\.test\.ts:5509`<\/sub>/);
  assert.ok(!out.includes("| ID | Tier |"), "table header gone");
  assert.ok(!out.includes("🔴"), "tier emoji gone");
});

test("formatReviewComment: a missing path cell falls back to the canonical finding", () => {
  const summary = tableSummary().replace(
    "| B1 | 🔴 Blocking | `apps/x/workflow.ts:2773` |",
    "| B1 | 🔴 Blocking |  |",
  );
  const out = formatReviewComment(summary, findings());
  assert.match(out, /\n  <sub>`src\/a\.ts:10`<\/sub>/);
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

test("computeReviewVerdict: the tier mix decides, not the narrator's token", () => {
  // Any blocking → changes requested, regardless of the token.
  assert.equal(
    computeReviewVerdict({
      findings: [finding({ severity: "blocking" })],
      confidence: "high",
      tokenVerdict: "approved",
    }),
    "changes-requested",
  );
  // Follow-ups only → commented.
  assert.equal(
    computeReviewVerdict({
      findings: [finding({ severity: "follow-up" })],
      confidence: "medium",
      tokenVerdict: "approved",
    }),
    "commented",
  );
  // High + no blocking/follow-up → approved.
  assert.equal(
    computeReviewVerdict({
      findings: [finding({ severity: "optional" })],
      confidence: "high",
    }),
    "approved",
  );
  // Low confidence is never an approval (QUB-1) — even with no findings.
  assert.equal(
    computeReviewVerdict({ findings: [], confidence: "low" }),
    "changes-requested",
  );
  // Medium with a clean tier mix still comments.
  assert.equal(
    computeReviewVerdict({ findings: [], confidence: "medium" }),
    "commented",
  );
  // Placeholder path with no findings: the token is the fallback.
  assert.equal(
    computeReviewVerdict({ findings: [], confidence: "unknown", tokenVerdict: "approved" }),
    "approved",
  );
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
  // verdict must tell the same story.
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
  const res = formatReviewAndVerdict(summary, downgraded, "high");
  assert.equal(res.verdict, "commented");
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
  const res = formatReviewAndVerdict(summary, all, "high");
  assert.equal(res.verdict, "changes-requested", "the badge counts the folded blocking finding");
  assert.doesNotMatch(res.summary, /Blocking/, "the visible rows carry only the follow-up");
});

test("formatReviewAndVerdict: formats the body and derives the verdict together", () => {
  const res = formatReviewAndVerdict(tableSummary(), findings(), "medium");
  assert.match(res.summary, /!\[B1 Blocking\]/);
  assert.equal(res.verdict, "changes-requested");
  // The clean high-confidence path approves.
  const clean = formatReviewAndVerdict("## TL;DR\n\nAll clear.\n\nApproving", [], "high");
  assert.equal(clean.verdict, "approved");
  assert.ok(!clean.summary.includes("Approving"));
});
