import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { AcceptanceResult, MergeRecord } from "@boop/api-client/tenant";
import { PRAcceptanceView } from "./_acceptance-view";

const NOW = "2026-12-29T12:00:00Z";

function result(overrides: Partial<AcceptanceResult> = {}): AcceptanceResult {
  return {
    run_id: "run-1",
    attempt: 1,
    dimension: "ticket-completion",
    question: "Does the change deliver what the ticket asked for?",
    threshold: 0.8,
    answer: "Delivered",
    confidence: 0.91,
    met: true,
    evidence: ["Delivered"],
    recorded_at: NOW,
    ...overrides,
  };
}

function merge(overrides: Partial<MergeRecord> = {}): MergeRecord {
  return {
    id: "merge-1",
    tenant_id: "acme",
    plan_id: "plan-1",
    plan_item_id: "item-1",
    foreman_run_id: "foreman-1",
    goal_id: "goal-1",
    owner: "acme",
    repo: "widget",
    pr_number: 42,
    head_sha: "abc1234",
    outcome: "merged",
    merge_commit_sha: "deadbeef1234",
    created_at: NOW,
    ...overrides,
  };
}

test("renders nothing when a PR has neither acceptance results nor merge records", () => {
  expect(
    renderToStaticMarkup(
      <PRAcceptanceView slug="acme" results={[]} records={[]} />,
    ),
  ).toBe("");
});

test("shows the acceptance strip with confidence as a percentage and says plainly when criteria did not pass", () => {
  const html = renderToStaticMarkup(
    <PRAcceptanceView
      slug="acme"
      results={[
        result(),
        result({
          dimension: "code-correctness",
          question: "Is the change correct and safe to merge?",
          confidence: 0.62,
          met: false,
          answer: "Two findings block the change.",
          evidence: ["Two findings block the change.", "Nil pointer dereference"],
        }),
      ]}
      records={[]}
    />,
  );
  expect(html).toContain('data-testid="acceptance-strip"');
  expect(html).toContain('data-testid="acceptance-criterion-ticket-completion"');
  expect(html).toContain('data-testid="acceptance-criterion-code-correctness"');
  expect(html).toContain("Confidence 91%, threshold 80%");
  expect(html).toContain("Confidence 62%, threshold 80%");
  expect(html).toContain("Nil pointer dereference");
  expect(html).toContain('data-testid="acceptance-not-passed"');
  expect(html).toContain("The acceptance criteria did not pass.");
  expect(html).not.toContain("0.91");
  expect(html).not.toContain("0.62");
});

test("shows who merged, which criteria passed, when, and the branch-protection refusal", () => {
  const html = renderToStaticMarkup(
    <PRAcceptanceView
      slug="acme"
      results={[
        result(),
        result({
          dimension: "code-correctness",
          question: "Is the change correct and safe to merge?",
          confidence: 0.62,
          met: false,
        }),
      ]}
      records={[
        merge({ outcome: "merged" }),
        merge({
          id: "merge-2",
          foreman_run_id: "foreman-2",
          outcome: "merge_refused_by_branch_protection",
          merge_commit_sha: "",
        }),
      ]}
    />,
  );
  // Recording order is oldest first; newest record leads.
  expect(html).toContain("Merge refused by branch protection");
  expect(html).toContain('data-testid="merge-record-refusal"');
  expect(html).toContain("The plan halted and the item was blocked.");
  expect(html).toContain("by the BoopPr foreman");
  expect(html).toContain("run foreman-2");
  expect(html).toContain("Criteria passed: Ticket completion");
  expect(html).toContain("Merge commit deadbee");
  expect(html).toContain('<time dateTime="2026-12-29T12:00:00Z">');
});
