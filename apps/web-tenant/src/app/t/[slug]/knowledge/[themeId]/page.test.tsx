import { beforeAll, expect, mock, test } from "bun:test";
import { act, Suspense } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";

/**
 * #1065: the theme detail page.
 *
 * The page opens on attributed knowledge entries and puts the theme's
 * tickets, the pull requests it produced, and the goal it serves on the
 * same page. The fake API drives that contract, including the display
 * half of the trust envelope: a runless entry and an unattributed claim
 * are never shown.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = "2026-12-24T09:00:00.000Z";
const THEME_ID = "theme-auth";

type Entry = {
  id: string;
  tenant_id: string;
  theme_id: string;
  run_id: string;
  ticket_id?: string;
  commit_sha?: string;
  pr_ref?: string;
  body: string;
  impact?: string;
  goal_id?: string;
  goal_progress?: string;
  confidence: number;
  learned_at: string;
};

type Ticket = {
  id: string;
  source: string;
  external_id: string;
  state: string;
  title: string;
  body: string;
  body_digest: string;
  owner?: string;
  repo?: string;
  number?: number;
  goal_id?: string;
  theme_id?: string;
  created_at: string;
  updated_at: string;
};

const server = {
  themes: [] as Record<string, unknown>[],
  entries: [] as Entry[],
  tickets: [] as Ticket[],
  goals: [] as Record<string, unknown>[],
  plans: {} as Record<string, Record<string, unknown> | null>,
  calls: [] as string[],
  failEntries: false,
};

function resetServer() {
  server.themes = [
    {
      id: THEME_ID,
      title: "Authentication",
      description: "Sign-in and tokens",
      state: "confirmed",
      goal_id: "goal-1",
      entry_count: 2,
      created_at: NOW,
      updated_at: NOW,
    },
  ];
  server.entries = [
    {
      id: "entry-1",
      tenant_id: "acme",
      theme_id: THEME_ID,
      run_id: "run-1",
      ticket_id: "ticket-1",
      commit_sha: "abcdef1234567890",
      pr_ref: "qubitquilt/boop#42",
      body: "Token refresh retries on 401.",
      impact: "Cut refresh failures.",
      goal_id: "goal-1",
      goal_progress: "1 of 2 criteria",
      confidence: 0.85,
      learned_at: "2026-12-24T09:30:00.000Z",
    },
    {
      id: "entry-unattributed",
      tenant_id: "acme",
      theme_id: THEME_ID,
      run_id: "run-2",
      commit_sha: "1234567",
      body: "Direct push to main.",
      impact: "Fully unattributed impact",
      goal_progress: "Fully unmeasured progress",
      confidence: 0.6,
      learned_at: "2026-12-23T09:30:00.000Z",
    },
    {
      id: "entry-no-run",
      tenant_id: "acme",
      theme_id: THEME_ID,
      run_id: "",
      ticket_id: "ticket-1",
      body: "An entry with no run behind it",
      confidence: 0.9,
      learned_at: NOW,
    },
  ];
  server.tickets = [
    {
      id: "ticket-1",
      source: "github_issue",
      external_id: "qubitquilt/boop#42",
      state: "done",
      title: "Retry token refresh",
      body: "",
      body_digest: "abc",
      owner: "qubitquilt",
      repo: "boop",
      number: 42,
      goal_id: "goal-1",
      theme_id: THEME_ID,
      created_at: NOW,
      updated_at: NOW,
    },
    {
      id: "ticket-other",
      source: "github_issue",
      external_id: "qubitquilt/boop#99",
      state: "new",
      title: "Unrelated ticket",
      body: "",
      body_digest: "def",
      owner: "qubitquilt",
      repo: "boop",
      number: 99,
      theme_id: "theme-billing",
      created_at: NOW,
      updated_at: NOW,
    },
  ];
  server.goals = [
    {
      id: "goal-1",
      title: "Support SSO",
      why: "Enterprise",
      state: "active",
      criteria: [
        {
          id: "c1",
          dimension: "code-correctness",
          question: "Is it correct?",
          threshold: 0.8,
          position: 0,
          created_at: NOW,
          updated_at: NOW,
        },
      ],
      created_at: NOW,
      updated_at: NOW,
    },
  ];
  server.plans = {
    "goal-1": {
      id: "plan-1",
      goal_id: "goal-1",
      run_id: "run-plan",
      status: "completed",
      input_ticket_digest: "abc",
      input_repo_ref: "main",
      input_repo_sha: "abcdef1",
      theme_groups: [],
      items: [
        {
          id: "item-1",
          plan_id: "plan-1",
          theme_id: THEME_ID,
          ticket_id: "ticket-1",
          title: "Retry token refresh",
          branch: "boop/42-retry",
          pr_number: 77,
          pr_url: "https://github.com/qubitquilt/boop/pull/77",
          scope: "",
          definition_of_done: "",
          state: "done",
          position: 0,
          created_at: NOW,
          updated_at: NOW,
        },
        {
          id: "item-2",
          plan_id: "plan-1",
          theme_id: "theme-billing",
          ticket_id: "ticket-other",
          title: "Other PR",
          branch: "boop/99-other",
          pr_number: 88,
          pr_url: "https://github.com/qubitquilt/boop/pull/88",
          scope: "",
          definition_of_done: "",
          state: "done",
          position: 1,
          created_at: NOW,
          updated_at: NOW,
        },
      ],
      proposed_themes: [],
      created_at: NOW,
      updated_at: NOW,
    },
  };
  server.calls = [];
  server.failEntries = false;
}

mock.module("@/lib/client-api", () => ({
  tenantApi: () => ({
    async listTenantThemes() {
      server.calls.push("themes");
      return { themes: server.themes.map((t) => ({ ...t })) };
    },
    async listTenantThemeKnowledge(_id: string, themeId: string) {
      server.calls.push(`knowledge:${themeId}`);
      if (server.failEntries) throw new Error("refused");
      return { entries: server.entries.map((e) => ({ ...e })) };
    },
    async listTenantTickets(_id: string, params?: { cursor?: string }) {
      server.calls.push(`tickets:${params?.cursor ?? "first"}`);
      return { tickets: server.tickets.map((t) => ({ ...t })) };
    },
    async listTenantGoals() {
      server.calls.push("goals");
      return { goals: server.goals.map((g) => ({ ...g })) };
    },
    async getTenantGoalPlan(_id: string, goalId: string) {
      server.calls.push(`plan:${goalId}`);
      return { plan: server.plans[goalId] ?? null };
    },
  }),
}));

let ThemeDetailPage: typeof import("./page").default;

beforeAll(async () => {
  ({ default: ThemeDetailPage } = await import("./page"));
});

async function renderPage(): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <Suspense fallback={null}>
        <ThemeDetailPage params={Promise.resolve({ slug: "acme", themeId: THEME_ID })} />
      </Suspense>,
    );
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
  return renderer;
}

function textOf(renderer: ReactTestRenderer): string {
  function walk(node: unknown): string {
    if (node === null || node === undefined) return "";
    if (typeof node === "string") return node;
    if (typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(walk).join(" ");
    const children = (node as { children?: unknown[] }).children;
    return children ? children.map(walk).join(" ") : "";
  }
  return walk(renderer.toJSON());
}

test("opens on attributed entries and shows tickets, PRs, and the goal on one page", async () => {
  resetServer();
  const renderer = await renderPage();

  const text = textOf(renderer).replace(/\s+/g, " ");
  const entriesAt = text.indexOf("Knowledge entries");
  expect(entriesAt).toBeGreaterThan(-1);
  expect(entriesAt).toBeLessThan(text.indexOf("Tickets"));
  expect(entriesAt).toBeLessThan(text.indexOf("Pull requests"));

  // Only the two entries with a run are rendered.
  expect(
    renderer.root.findAll(
      (node) => node.props?.["data-testid"] === "knowledge-entry",
      { deep: true },
    ),
  ).toHaveLength(2);
  expect(text).toContain("Token refresh retries on 401.");
  expect(text).toContain("Run run-1");
  expect(text).toContain("Ticket ticket-1");
  expect(text).toContain("PR qubitquilt/boop#42");
  expect(text).toContain("Learned 24 Dec 2026, 09:30 UTC");
  expect(text).toContain("Confidence 85%");
  expect(text).toContain("Impact: Cut refresh failures.");
  expect(text).toContain("Goal progress: 1 of 2 criteria");

  // Unattributed claims are not shown.
  expect(text).not.toContain("An entry with no run behind it");
  expect(text).not.toContain("Fully unattributed impact");
  expect(text).not.toContain("Fully unmeasured progress");

  // Theme's tickets, its PRs, and its goal are all on this page.
  expect(text).toContain("Retry token refresh");
  expect(text).not.toContain("Unrelated ticket");
  expect(text).toContain("Support SSO");
  expect(text).toContain("PR #77");
  expect(text).not.toContain("https://github.com/qubitquilt/boop/pull/88");
  expect(
    renderer.root.findAll((node) => node.props?.["data-testid"] === "theme-pr", {
      deep: true,
    }),
  ).toHaveLength(2);

  await act(async () => {
    renderer.unmount();
  });
});

test("a failed entries lookup says so without erasing the rest of the page", async () => {
  resetServer();
  server.failEntries = true;
  const renderer = await renderPage();

  const text = textOf(renderer).replace(/\s+/g, " ");
  expect(text).toContain("We could not load this theme's knowledge entries.");
  expect(text).toContain("Authentication");
  expect(text).toContain("Retry token refresh");
  expect(text).toContain("Support SSO");

  await act(async () => {
    renderer.unmount();
  });
});
