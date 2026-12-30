import { beforeAll, expect, mock, test } from "bun:test";
import { act, Suspense } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import type {
  Goal,
  KnowledgeEntry,
  Plan,
  Theme,
  Ticket,
} from "@boop/api-client/tenant";

/**
 * #1065: the theme detail page.
 *
 * The page opens on attributed knowledge entries and puts the theme's
 * tickets, the pull requests it produced, and the goal it serves on the
 * same page. The fake API drives that contract, including the display
 * half of the trust envelope: a runless entry and an unattributed claim
 * are never shown, and every lookup fails closed on its own.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = "2026-12-24T09:00:00.000Z";
const THEME_ID = "theme-auth";

type TicketPage = { tickets: Ticket[]; next_cursor?: string };

const server = {
  themes: [] as Theme[],
  entries: [] as KnowledgeEntry[],
  tickets: [] as Ticket[],
  goals: [] as Goal[],
  plans: {} as Record<string, Plan | null>,
  ticketPages: [] as TicketPage[],
  calls: [] as string[],
  failThemes: false,
  failEntries: false,
  failTickets: false,
  failGoals: false,
  failPlansFor: new Set<string>(),
};

function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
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
    ...overrides,
  };
}

function planItem(overrides: Partial<Plan["items"][number]> = {}): Plan["items"][number] {
  return {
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
    ...overrides,
  };
}

function plan(items: Plan["items"]): Plan {
  return {
    id: "plan-1",
    goal_id: "goal-1",
    run_id: "run-plan",
    status: "completed",
    input_ticket_digest: "abc",
    input_repo_ref: "main",
    input_repo_sha: "abcdef1",
    theme_groups: [],
    items,
    proposed_themes: [],
    created_at: NOW,
    updated_at: NOW,
  };
}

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
    ticket(),
    ticket({
      id: "ticket-other",
      external_id: "qubitquilt/boop#99",
      state: "new",
      title: "Unrelated ticket",
      body_digest: "def",
      number: 99,
      goal_id: undefined,
      theme_id: "theme-billing",
    }),
  ];
  server.goals = [
    {
      id: "goal-1",
      title: "Support SSO",
      why: "Enterprise",
      state: "met",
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
        {
          id: "c2",
          dimension: "change-clarity",
          question: "Is it clear?",
          threshold: 0.8,
          position: 1,
          created_at: NOW,
          updated_at: NOW,
        },
      ],
      created_at: NOW,
      updated_at: NOW,
    },
  ];
  server.plans = {
    "goal-1": plan([
      planItem(),
      planItem({
        id: "item-2",
        theme_id: "theme-billing",
        ticket_id: "ticket-other",
        title: "Other PR",
        branch: "boop/99-other",
        pr_number: 88,
        pr_url: "https://github.com/qubitquilt/boop/pull/88",
        position: 1,
      }),
    ]),
  };
  server.ticketPages = [{ tickets: server.tickets }];
  server.calls = [];
  server.failThemes = false;
  server.failEntries = false;
  server.failTickets = false;
  server.failGoals = false;
  server.failPlansFor.clear();
}

mock.module("@/lib/client-api", () => ({
  tenantApi: () => ({
    async listTenantThemes() {
      server.calls.push("themes");
      if (server.failThemes) throw new Error("refused");
      return { themes: server.themes.map((t) => ({ ...t })) };
    },
    async listTenantThemeKnowledge(_id: string, themeId: string) {
      server.calls.push(`knowledge:${themeId}`);
      if (server.failEntries) throw new Error("refused");
      return { entries: server.entries.map((e) => ({ ...e })) };
    },
    async listTenantTickets(_id: string, params?: { cursor?: string }) {
      server.calls.push(`tickets:${params?.cursor ?? "first"}`);
      if (server.failTickets) throw new Error("refused");
      const index = params?.cursor ? Number(params.cursor) : 0;
      return server.ticketPages[index] ?? { tickets: [] };
    },
    async listTenantGoals() {
      server.calls.push("goals");
      if (server.failGoals) throw new Error("refused");
      return { goals: server.goals.map((g) => ({ ...g })) };
    },
    async getTenantGoalPlan(_id: string, goalId: string) {
      server.calls.push(`plan:${goalId}`);
      if (server.failPlansFor.has(goalId)) throw new Error("refused");
      return { plan: server.plans[goalId] ?? null };
    },
  }),
}));

let ThemeDetailPage: typeof import("./page").default;

beforeAll(async () => {
  ({ default: ThemeDetailPage } = await import("./page"));
});

/**
 * Wait until the fake API stops receiving calls, with a timeout so an
 * extra await in the loader fails with a meaningful error instead of a
 * text mismatch.
 */
async function settleUntilIdle(timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let idleTicks = 0;
  while (Date.now() < deadline) {
    const before = server.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (server.calls.length === before) {
      idleTicks++;
      if (idleTicks >= 2) return;
    } else {
      idleTicks = 0;
    }
  }
  throw new Error(
    `fake API did not settle within ${timeoutMs}ms; calls: ${server.calls.join(", ")}`,
  );
}

async function renderPage(): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <Suspense fallback={null}>
        <ThemeDetailPage
          params={Promise.resolve({ slug: "acme", themeId: THEME_ID })}
        />
      </Suspense>,
    );
    await settleUntilIdle();
  });
  return renderer;
}

function textOf(renderer: ReactTestRenderer, node?: unknown): string {
  function walk(value: unknown): string {
    if (value === null || value === undefined) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number") return String(value);
    if (Array.isArray(value)) return value.map(walk).join(" ");
    const children = (value as { children?: unknown[] }).children;
    return children ? children.map(walk).join(" ") : "";
  }
  return walk(node ?? renderer.toJSON()).replace(/\s+/g, " ");
}

/** Rendered `data-testid` values in document order. */
function testIdsOf(renderer: ReactTestRenderer): string[] {
  const ids: string[] = [];
  function walk(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    const node = value as {
      props?: Record<string, unknown>;
      children?: unknown[];
    };
    const id = node.props?.["data-testid"];
    if (typeof id === "string") ids.push(id);
    node.children?.forEach(walk);
  }
  walk(renderer.toJSON());
  return ids;
}

function findAll(renderer: ReactTestRenderer, testId: string) {
  return renderer.root.findAll(
    (node) => node.props?.["data-testid"] === testId,
    { deep: true },
  );
}

test("opens on attributed entries and shows tickets, PRs, and the goal on one page", async () => {
  resetServer();
  const renderer = await renderPage();

  const order = testIdsOf(renderer);
  expect(order.indexOf("theme-header")).toBeLessThan(
    order.indexOf("knowledge-entries-section"),
  );
  expect(order.indexOf("knowledge-entries-section")).toBeLessThan(
    order.indexOf("theme-tickets-section"),
  );
  expect(order.indexOf("knowledge-entries-section")).toBeLessThan(
    order.indexOf("theme-goal-section"),
  );
  expect(order.indexOf("knowledge-entries-section")).toBeLessThan(
    order.indexOf("theme-prs-section"),
  );

  // Only the two entries with a run are rendered.
  expect(findAll(renderer, "knowledge-entry")).toHaveLength(2);
  const text = textOf(renderer);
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
  expect(text).toContain("Met");
  // A stored entry's measured goal progress is attributed; the goal's
  // criteria progress is never invented from its state.
  expect(
    textOf(renderer, findAll(renderer, "theme-goal-section")[0]),
  ).toContain("0 of 2 criteria");
  expect(text).toContain("PR #77");
  expect(text).not.toContain("https://github.com/qubitquilt/boop/pull/88");
  expect(findAll(renderer, "theme-pr")).toHaveLength(2);

  await act(async () => {
    renderer.unmount();
  });
});

test("deduplicates an entry pr_ref and a plan item pr_url naming the same PR", async () => {
  resetServer();
  server.entries[0]!.pr_ref = "qubitquilt/boop#77";

  const renderer = await renderPage();
  expect(findAll(renderer, "theme-pr")).toHaveLength(1);

  await act(async () => {
    renderer.unmount();
  });
});

test("each failed lookup shows its own error without erasing the other sections", async () => {
  const cases: Array<{
    label: string;
    arrange: () => void;
    expected: string;
    calls: string[];
  }> = [
    {
      label: "themes",
      arrange: () => {
        server.failThemes = true;
      },
      expected: "We could not load theme. Check your connection and try again.",
      calls: ["themes", `knowledge:${THEME_ID}`, "tickets:first", "goals", "plan:goal-1"],
    },
    {
      label: "entries",
      arrange: () => {
        server.failEntries = true;
      },
      expected:
        "We could not load knowledge entries. Check your connection and try again.",
      calls: ["themes", `knowledge:${THEME_ID}`, "tickets:first", "goals", "plan:goal-1"],
    },
    {
      label: "tickets",
      arrange: () => {
        server.failTickets = true;
      },
      expected:
        "We could not load theme tickets. Check your connection and try again.",
      calls: ["themes", `knowledge:${THEME_ID}`, "tickets:first", "goals", "plan:goal-1"],
    },
    {
      label: "goals",
      arrange: () => {
        server.failGoals = true;
      },
      expected: "We could not load goals. Check your connection and try again.",
      calls: ["themes", `knowledge:${THEME_ID}`, "tickets:first", "goals", "plan:goal-1"],
    },
    {
      label: "plans",
      arrange: () => {
        server.failPlansFor.add("goal-1");
      },
      expected: "We could not load goal plans. Check your connection and try again.",
      calls: ["themes", `knowledge:${THEME_ID}`, "tickets:first", "goals", "plan:goal-1"],
    },
  ];

  for (const c of cases) {
    resetServer();
    c.arrange();
    const renderer = await renderPage();
    const text = textOf(renderer);
    expect(text).toContain(c.expected);
    // A failed section never erases the complete sections around it.
    expect(text).toContain("Pull requests");
    if (c.label !== "tickets") expect(text).toContain("Retry token refresh");
    if (c.label !== "themes") expect(text).toContain("Authentication");
    if (c.label !== "entries") {
      expect(text).toContain("Token refresh retries on 401.");
    }
    if (c.label !== "themes" && c.label !== "goals") {
      expect(text).toContain("Support SSO");
    }
    expect(server.calls).toEqual(c.calls);
    await act(async () => {
      renderer.unmount();
    });
  }
});

test("an unknown theme id is distinguished from a failed themes lookup", async () => {
  resetServer();
  server.themes = [];

  const renderer = await renderPage();
  const text = textOf(renderer);
  expect(text).toContain("This theme is not in this workspace.");
  expect(text).not.toContain("Check your connection");
  expect(text).toContain("Token refresh retries on 401.");
  expect(text).toContain("Retry token refresh");

  await act(async () => {
    renderer.unmount();
  });
});

test("follows ticket pages and says so when the ticket cursor is truncated", async () => {
  resetServer();
  server.ticketPages = Array.from({ length: 5 }, (_, i) => ({
    tickets: [ticket({ id: `ticket-page-${i}`, title: `Page ${i} ticket` })],
    next_cursor: String(i + 1),
  }));

  const renderer = await renderPage();
  const text = textOf(renderer);
  expect(
    server.calls.filter((c) => c.startsWith("tickets:")),
  ).toEqual([
    "tickets:first",
    "tickets:1",
    "tickets:2",
    "tickets:3",
    "tickets:4",
  ]);
  expect(text).toContain("Showing the first 5 pages of tickets");
  expect(
    textOf(renderer, findAll(renderer, "theme-prs-section")[0]),
  ).toContain(
    "Only the first 5 pages of tickets were checked, so some goals may be missing and their pull requests may not appear.",
  );
  expect(findAll(renderer, "theme-ticket")).toHaveLength(5);

  await act(async () => {
    renderer.unmount();
  });
});

test("discloses truncated tickets in the PR section even when no goals are checked", async () => {
  resetServer();
  server.themes[0]!.goal_id = undefined;
  server.entries = [];
  server.ticketPages = Array.from({ length: 5 }, (_, i) => ({
    tickets: [
      ticket({
        id: `ticket-page-${i}`,
        title: `Page ${i} ticket`,
        goal_id: undefined,
      }),
    ],
    next_cursor: String(i + 1),
  }));

  const renderer = await renderPage();
  const prs = textOf(renderer, findAll(renderer, "theme-prs-section")[0]);
  expect(prs).toContain(
    "Only the first 5 pages of tickets were checked, so some goals may be missing and their pull requests may not appear.",
  );
  expect(prs).toContain("No pull requests linked to this theme yet.");
  expect(server.calls.filter((c) => c.startsWith("plan:"))).toEqual([]);

  await act(async () => {
    renderer.unmount();
  });
});

test("names the goal-plan cap when a theme's tickets exceed it", async () => {
  resetServer();
  server.tickets = [
    ticket(),
    ...Array.from({ length: 5 }, (_, i) =>
      ticket({
        id: `ticket-goal-${i}`,
        goal_id: `goal-${i + 2}`,
        state: "new",
        title: `Ticket for goal ${i + 2}`,
      }),
    ),
  ];
  server.ticketPages = [{ tickets: server.tickets }];

  const renderer = await renderPage();
  const text = textOf(renderer);
  expect(text).toContain(
    "Only the first 5 goal plans were checked, so pull requests from other goals may be missing.",
  );
  expect(server.calls.filter((c) => c.startsWith("plan:"))).toHaveLength(5);

  await act(async () => {
    renderer.unmount();
  });
});
