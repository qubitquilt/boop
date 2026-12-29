import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  AcceptanceResult,
  TenantRun,
} from "@boop/api-client/tenant";

const NOW = "2026-12-29T12:00:00Z";
const results: AcceptanceResult[] = [
  {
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
  },
  {
    run_id: "run-1",
    attempt: 1,
    dimension: "code-correctness",
    question: "Is the change correct and safe to merge?",
    threshold: 0.8,
    answer: "Two findings block the change.",
    confidence: 0.62,
    met: false,
    evidence: ["Two findings block the change."],
    recorded_at: NOW,
  },
];

const calls: string[] = [];

mock.module("@/lib/server-api", () => ({
  ServerApiError: class ServerApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
  serverGet: async (path: string) => {
    calls.push(path);
    if (path.endsWith("/acceptance-results")) return { results };
    if (path.endsWith("/summary")) return { verdict: "not_met" };
    if (path.endsWith("/findings")) return { findings: [] };
    if (path.endsWith("/telemetry")) return { lenses: [] };
    throw new Error(`unexpected path ${path}`);
  },
}));

const run: TenantRun = {
  id: "run-1",
  owner: "acme",
  repo: "widget",
  pr_number: 42,
  status: "succeeded",
  cost_usd: 1.25,
  created_at: NOW,
  updated_at: NOW,
} as unknown as TenantRun;

test("Summary tab carries the same acceptance strip as the PR hub (BOOP-556)", async () => {
  const { SummaryTab } = await import("./summary-tab");
  const element = await SummaryTab({ slug: "acme", runID: "run-1", run });
  const html = renderToStaticMarkup(element);

  expect(calls).toContain(
    "/api/tenants/acme/runs/run-1/acceptance-results",
  );
  expect(html).toContain('data-testid="acceptance-strip"');
  expect(html).toContain('data-testid="acceptance-criterion-ticket-completion"');
  expect(html).toContain('data-testid="acceptance-criterion-code-correctness"');
  expect(html).toContain("Confidence 91%, threshold 80%");
  expect(html).toContain("Confidence 62%, threshold 80%");
  expect(html).toContain("confidence 62% measured against a threshold of 80%");
  expect(html).toContain("Not met");
  expect(html).toContain("Two findings block the change.");
  expect(html).not.toContain("0.62");
});
