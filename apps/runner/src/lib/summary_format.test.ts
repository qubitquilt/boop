import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeReviewVerdict,
  extractVerdictToken,
  formatReviewAndVerdict,
  formatReviewComment,
  stripEmojiFromProse,
  unanchoredBullet,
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
