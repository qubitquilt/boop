import { test } from "node:test";
import assert from "node:assert/strict";

import { REVIEW_SUB_STAGES, runSubWorkflow } from "./workflow.ts";
import { parseReviewOutput } from "./openrouter.ts";
import { recordingDeps, fakeCtx } from "./workflow_test_helpers.ts";

// BOOP-469: the performance lens reaches the dispatch panel for the PR
// types the pools name, and a seeded cost defect — a per-item query
// inside a loop over the query's own result, the N+1 shape — survives
// the pipeline into the posted review.
//
// The fixture diff is the PR under review. `pickExperts` is
// deliberately NOT overridden: the real per-type fallback must put
// performance-lens on the panel, which is the wiring this ticket adds.
// The scripted expert reply stands in for the lens's finding, so the
// assertion covers dispatch + gather + verification + narration, not
// the model call itself.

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
  "| B1 | Blocking | `src/billing.ts:" + COST_DEFECT_LINE + "` | Per-item query in a loop (N+1) |",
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

test("BOOP-469: a feature PR with a per-item query in a loop dispatches performance-lens and flags the cost defect", async () => {
  let panel: string[] = [];
  const deps = recordingDeps({
    execFile: async (cmd: string, args: string[]) =>
      cmd === "git" && args[0] === "diff"
        ? { stdout: N_PLUS_ONE_DIFF }
        : { stdout: "" },
    fs: {
      readFile: async () =>
        'import { db } from "./db";\n\nexport async function invoiceSummaries(orgId: string) {\n',
    },
  });
  const overrides = {
    classify: async () => ({ type: "feature", confidence: "high" }),
    // No pickExperts override: the real feature pool runs. When this
    // test fails with a panel missing performance-lens, the pool wiring
    // (pr_type_pools.ts) regressed, not the test.
    runExperts: async (names: string[]) => {
      panel = names;
      return [COST_FINDING];
    },
    gather: (findings: unknown[]) => findings,
    metaReview: async () => ({ reDispatch: [] }),
    runNarrator: async () => parseReviewOutput(NARRATOR_BLOCK),
  };
  const state: Record<string, unknown> = { openrouterApiKey: "fake" };
  await runSubWorkflow(
    REVIEW_SUB_STAGES,
    { ...fakeCtx },
    deps,
    overrides as never,
    state as never,
  );

  // Reachability: the feature fallback panel carries the new lens.
  assert.ok(
    panel.includes("performance-lens"),
    `feature panel must include performance-lens; got [${panel.join(", ")}]`,
  );
  assert.deepEqual(state.dispatchedExperts, panel);

  // The seeded cost defect survives gather/verification anchored to
  // the per-item query, not folded or dropped.
  const findings = state.findings as Array<{ path?: string; line?: number }>;
  assert.ok(
    findings.some(
      (f) => f.path === "src/billing.ts" && f.line === COST_DEFECT_LINE,
    ),
    `the cost finding must survive anchored at src/billing.ts:${COST_DEFECT_LINE}; got ${JSON.stringify(findings)}`,
  );

  // And it reaches the review Boop posts.
  const review = state.review as {
    summary: string;
    inlineComments: Array<{ path: string; line: number }>;
  };
  assert.ok(review, "state.review must be set");
  assert.match(review.summary, /src\/billing\.ts:7/, "the N+1 row must post");
  assert.ok(
    review.inlineComments.some(
      (c) => c.path === "src/billing.ts" && c.line === COST_DEFECT_LINE,
    ),
    "the N+1 inline comment must anchor at the per-item query",
  );
});
