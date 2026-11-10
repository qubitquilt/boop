import { test } from "node:test";
import assert from "node:assert/strict";

import { REVIEW_SUB_STAGES, runSubWorkflow } from "./workflow.ts";
import { SKILL_NAMES } from "./experts/registry.ts";
import { parseReviewOutput } from "./openrouter.ts";
import { recordingDeps, fakeCtx } from "./workflow_test_helpers.ts";

// BOOP-469: the performance lens reaches the dispatch panel for the PR
// types the pools name, and a seeded cost defect — a per-item query
// inside a loop over the query's own result, the N+1 shape — survives
// the real pipeline into the review.
//
// Only model calls are scripted, the same seam every workflow test
// uses: the classifier answer, every expert's reply (only
// performance-lens returns the cost finding), the validator's verdicts,
// and the narrator's draft. Everything between them — the real
// pickExperts pool lookup, runExperts dispatch, gather, kill-filter,
// the meta-review loop, the narrator's input preparation, anchoring and
// reconciliation — runs for real.

const N_PLUS_ONE_DIFF = [
  "diff --git a/src/billing.ts b/src/billing.ts",
  "--- a/src/billing.ts",
  "+++ b/src/billing.ts",
  "@@ -1,4 +1,11 @@",
  " import { db } from \"./db\";",
  " ",
  " export async function invoiceSummaries(orgId: string) {",
  "-  return db.invoice.findMany({ where: { orgId } });",
  "+  const invoices = await db.invoice.findMany({ where: { orgId } });",
  "+  const summaries = [];",
  "+  for (const invoice of invoices) {",
  "+    const items = await db.invoiceItem.findMany({ where: { invoiceId: invoice.id } });",
  "+    summaries.push({ invoice, total: items.reduce((s, i) => s + i.amount, 0) });",
  "+  }",
  "+  return summaries;",
  " }",
].join("\n");

// Line 7 of the post-diff file is the per-item query inside the loop
// over `invoices` (the query's own result). The finding anchors there.
const COST_DEFECT_LINE = 7;

const NARRATOR_BLOCK = [
  "=== SUMMARY ===",
  "## TL;DR",
  "This PR adds per-invoice summaries for an organization. The new loop",
  "issues one invoiceItem query per invoice, so the query count grows",
  "with the organization's invoice count; that is the one area to fix",
  "before merge.",
  "",
  "## Findings",
  "",
  "| ID | Tier | File : Line | Summary |",
  "|----|------|-------------|---------|",
  `| B1 | Blocking | \`src/billing.ts:${COST_DEFECT_LINE}\` | Per-item query in a loop (N+1) |`,
  "",
  "=== INLINE COMMENTS ===",
  '{"id":"B1","path":"src/billing.ts","existing_code":"const items = await db.invoiceItem.findMany({ where: { invoiceId: invoice.id } });","body":"This query runs once per invoice. Fetch the items in one query keyed on the collected invoice ids."}',
  "=== CONFIDENCE ===",
  "high",
  "=== END ===",
].join("\n");

const COST_FINDING = {
  id: "B-1",
  expert: "performance-lens",
  severity: "blocking" as const,
  title: "Per-item query inside a loop over the invoice list (N+1)",
  body:
    "invoiceSummaries queries invoiceItem once per invoice. The invoice " +
    "list is the query's own result and grows with the org, so a " +
    "200-invoice org now issues 201 queries. Fetch the items in one query " +
    "keyed on the collected invoice ids.",
  path: "src/billing.ts",
  line: COST_DEFECT_LINE,
};

// Every expert gets a scripted reply; only performance-lens returns a
// finding, so the panel's other members stay silent.
function scriptExpertReplies(): Record<string, () => Promise<{ findings: unknown[] }>> {
  const replies = Object.fromEntries(
    SKILL_NAMES.map((name) => [name, async () => ({ findings: [] })]),
  );
  replies["performance-lens"] = async () => ({ findings: [COST_FINDING] });
  return replies;
}

test("BOOP-469: a feature PR with a per-item query in a loop dispatches performance-lens and the cost defect reaches the review", async () => {
  const deps = recordingDeps({
    execFile: async (cmd: string, args: string[]) =>
      cmd === "git" && args[0] === "diff"
        ? { stdout: N_PLUS_ONE_DIFF }
        : { stdout: "" },
    fs: {
      readFile: async () =>
        'import { db } from "./db";\n\nexport async function invoiceSummaries(orgId: string) {\n',
    },
    expertOverrides: scriptExpertReplies(),
  });
  // The finding list the real prepareNarrateReview hands to the
  // narrator. If any real stage between dispatch and narration dropped
  // it, this stays empty and the assertion below fails.
  const narrated: Array<{ path?: string; line?: number }> = [];
  const overrides = {
    classify: async () => ({ type: "feature", confidence: "high" }),
    // Confirm the finding so the real meta-review loop keeps it.
    validateFindings: async () => [
      { id: COST_FINDING.id, verdict: "confirmed" as const, reason: "stands" },
    ],
    narrate: async (findings: Array<{ path?: string; line?: number }>) => {
      narrated.push(...findings);
      return parseReviewOutput(NARRATOR_BLOCK);
    },
  };
  const state: Record<string, unknown> = { openrouterApiKey: "fake" };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    overrides as never,
    state as never,
  );

  // Reachability: the real feature fallback panel carries the new lens.
  const panel = state.dispatchedExperts as string[];
  assert.ok(
    panel.includes("performance-lens"),
    `feature panel must include performance-lens; got [${panel.join(", ")}]`,
  );

  // The cost defect survives the real gather, kill-filter and
  // meta-review anchored to the per-item query.
  const findings = state.findings as Array<{ path?: string; line?: number }>;
  assert.ok(
    findings.some(
      (f) => f.path === "src/billing.ts" && f.line === COST_DEFECT_LINE,
    ),
    `the cost finding must survive verification at src/billing.ts:${COST_DEFECT_LINE}; got ${JSON.stringify(findings)}`,
  );

  // The real narrator preparation routed it into the draft input.
  assert.ok(
    narrated.some(
      (f) => f.path === "src/billing.ts" && f.line === COST_DEFECT_LINE,
    ),
    `the narrator must receive the cost finding; got ${JSON.stringify(narrated)}`,
  );

  // And the posted review carries it: the row survives reconciliation
  // and the inline anchors at the per-item query.
  const review = state.review as {
    summary: string;
    inlineComments: Array<{ path: string; line: number }>;
  };
  assert.ok(review, "state.review must be set by the narrate stage");
  assert.match(review.summary, /src\/billing\.ts:7/, "the N+1 row must post");
  assert.ok(
    review.inlineComments.some(
      (c) => c.path === "src/billing.ts" && c.line === COST_DEFECT_LINE,
    ),
    "the N+1 inline comment must anchor at the per-item query",
  );
});
