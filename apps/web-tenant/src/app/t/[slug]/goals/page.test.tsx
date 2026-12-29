import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

const NOW = "2026-12-29T12:00:00Z";

class FakeServerApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const calls: string[] = [];
let acceptanceStatus = 500;

mock.module("@/lib/server-api", () => ({
  ServerApiError: FakeServerApiError,
  serverGet: async (path: string) => {
    calls.push(path);
    if (path.endsWith("/goals")) {
      return {
        goals: [
          {
            id: "goal-sso",
            title: "Support SSO login",
            why: "",
            state: "active",
            criteria: [
              {
                id: "c-1",
                dimension: "ticket-completion",
                question: "Does the change deliver what the ticket asked for?",
                threshold: 0.8,
                position: 0,
                created_at: NOW,
                updated_at: NOW,
              },
            ],
            created_at: NOW,
            updated_at: NOW,
          },
        ],
      };
    }
    if (path.endsWith("/initiatives")) return { initiatives: [] };
    if (path.endsWith("/acceptance-results")) {
      if (acceptanceStatus !== 200) {
        throw new FakeServerApiError(acceptanceStatus, "acceptance read failed");
      }
      return { results: [] };
    }
    throw new Error(`unexpected path ${path}`);
  },
}));

let TenantGoalsPage: typeof import("./page").default;

test("a failing acceptance read never hides the goals list (BOOP-556 review F4)", async () => {
  ({ default: TenantGoalsPage } = await import("./page"));
  calls.length = 0;
  acceptanceStatus = 500;

  const element = await TenantGoalsPage({
    params: Promise.resolve({ slug: "acme" }),
    searchParams: Promise.resolve({}),
  });
  const html = renderToStaticMarkup(element);

  expect(calls).toContain("/api/tenants/acme/goals/goal-sso/acceptance-results");
  expect(html).toContain('data-testid="goals-list"');
  expect(html).toContain("Support SSO login");
  expect(html).toContain("0 of 1 criteria");
  expect(html).toContain("We could not load acceptance progress");
  expect(html).toContain('aria-valuenow="0"');
});
