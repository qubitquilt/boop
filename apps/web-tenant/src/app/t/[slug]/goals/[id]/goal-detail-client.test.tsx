import { beforeAll, expect, mock, test } from "bun:test";
import { act } from "react";
import {
  create,
  type ReactTestInstance,
  type ReactTestRenderer,
} from "react-test-renderer";
import type {
  AcceptanceResult,
  Goal,
  Initiative,
  Plan,
  Ticket,
} from "@boop/api-client/tenant";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = "2026-12-23T12:00:00Z";

const fakeServer = {
  planCalls: [] as { slug: string; goalId: string }[],
  nextPlan: null as Plan | null,
  failPlanWith: null as Error | null,
};

function resetFakeServer() {
  fakeServer.planCalls = [];
  fakeServer.nextPlan = null;
  fakeServer.failPlanWith = null;
}

mock.module("@/lib/client-api", () => ({
  tenantApi: () => ({
    async getTenantGoalPlan(slug: string, goalId: string) {
      fakeServer.planCalls.push({ slug, goalId });
      if (fakeServer.failPlanWith) throw fakeServer.failPlanWith;
      return { plan: fakeServer.nextPlan };
    },
    async updateTenantGoal() {
      throw new Error("unexpected updateTenantGoal call");
    },
  }),
}));

let GoalDetailClient: typeof import("./goal-detail-client").GoalDetailClient;

beforeAll(async () => {
  ({ GoalDetailClient } = await import("./goal-detail-client"));
});

function textOf(renderer: ReactTestRenderer): string {
  function walk(node: unknown): string {
    if (node === null || node === undefined) return "";
    if (typeof node === "string" || typeof node === "number") {
      return String(node);
    }
    if (Array.isArray(node)) return node.map(walk).join(" ");
    const children = (node as { children?: unknown[] }).children;
    return children ? children.map(walk).join(" ") : "";
  }
  return walk(renderer.toJSON());
}

function findButtonByText(
  renderer: ReactTestRenderer,
  label: string,
): ReactTestInstance {
  const matches = renderer.root.findAll(
    (node) =>
      node.type === "button" &&
      (node.props["aria-label"] === label ||
        node.children.some((c) => c === label)),
    { deep: true },
  );
  if (matches.length === 0) {
    throw new Error(`button "${label}" not found`);
  }
  return matches[0]!;
}

async function openPlanTab(renderer: ReactTestRenderer) {
  const planTab = renderer.root.findByProps({ id: "boop-tab-plan" });
  await act(async () => {
    planTab.props.onClick?.();
  });
}

const SAMPLE_GOAL: Goal = {
  id: "goal-sso",
  initiative_id: "init-auth",
  title: "Support SSO login",
  why: "Enterprise workspaces require SAML sign-in.",
  state: "active",
  criteria: [
    {
      id: "crit-1",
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
};

const SAMPLE_INITIATIVES: Initiative[] = [
  {
    id: "init-auth",
    title: "Authentication",
    description: "SSO and session hardening",
    created_at: NOW,
    updated_at: NOW,
  },
];

const SAMPLE_TICKETS: Ticket[] = [
  {
    id: "tkt-lin-19",
    source: "linear_issue",
    external_id: "LIN-19",
    state: "planned",
    title: "Add SSO callback validation",
    body: "Reject callback requests with mismatched state parameters.",
    body_digest: "abc123",
    goal_id: "goal-sso",
    theme_id: "theme-auth",
    created_at: NOW,
    updated_at: NOW,
  },
];

const SAMPLE_PLAN: Plan = {
  id: "plan-sso-1",
  goal_id: "goal-sso",
  run_id: "boop-planning-acme-boop-2222222222",
  status: "in_flight",
  input_ticket_digest:
    "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  input_repo_ref: "main",
  input_repo_sha: "27a1e98ecbdef568d6d5d5bfc7224ead213e86d3",
  theme_groups: [
    {
      theme_id: "theme-auth",
      title: "Authentication",
      description: "Sessions and sign-in flows",
      items: [
        {
          id: "plan-item-sso-1",
          plan_id: "plan-sso-1",
          theme_id: "theme-auth",
          ticket_id: "tkt-lin-19",
          title: "Add SSO callback validation",
          branch: "boop/plan-tkt-lin-19-add-sso-callback",
          pr_number: 357,
          pr_url: "https://github.com/qubitquilt/boop/pull/357",
          scope: "Reject callback requests with mismatched state parameters.",
          definition_of_done:
            "Constant-time state check verified by unit tests.",
          state: "in_flight",
          position: 0,
          created_at: NOW,
          updated_at: NOW,
        },
      ],
    },
  ],
  items: [
    {
      id: "plan-item-sso-1",
      plan_id: "plan-sso-1",
      theme_id: "theme-auth",
      ticket_id: "tkt-lin-19",
      title: "Add SSO callback validation",
      branch: "boop/plan-tkt-lin-19-add-sso-callback",
      pr_number: 357,
      pr_url: "https://github.com/qubitquilt/boop/pull/357",
      scope: "Reject callback requests with mismatched state parameters.",
      definition_of_done: "Constant-time state check verified by unit tests.",
      state: "in_flight",
      position: 0,
      created_at: NOW,
      updated_at: NOW,
    },
  ],
  proposed_themes: [
    {
      title: "Compliance exports",
      description: "Audit log downloads",
    },
  ],
  created_at: NOW,
  updated_at: NOW,
};

test("Plan tab renders PlanBoard with theme groups, data-boop-touch rows, ticket/branch/PR links, and in-flight state", async () => {
  resetFakeServer();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <GoalDetailClient
        slug="acme"
        initialGoal={SAMPLE_GOAL}
        initiatives={SAMPLE_INITIATIVES}
        tickets={SAMPLE_TICKETS}
        initialPlan={SAMPLE_PLAN}
        initialPlanError={null}
      />,
    );
  });

  await openPlanTab(renderer);

  const board = renderer.root.findByProps({ "data-testid": "plan-board" });
  expect(board.props["data-in-flight"]).toBe("true");

  const groups = board.findAll(
    (node) => node.props?.["data-testid"] === "plan-board-group",
    { deep: true },
  );
  expect(groups).toHaveLength(1);

  const rows = board.findAll(
    (node) => node.props?.["data-testid"] === "plan-board-row",
    { deep: true },
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]!.props["data-boop-touch"]).toBe("");

  const ticketLink = board.findByProps({
    "data-testid": "plan-board-item-ticket",
  });
  expect(ticketLink.props.href).toBe("/t/acme/tickets/tkt-lin-19");

  const branchLink = board.findByProps({
    "data-testid": "plan-board-item-branch",
  });
  expect(branchLink.props.href).toBe(
    "https://github.com/qubitquilt/boop/tree/boop/plan-tkt-lin-19-add-sso-callback",
  );

  const prLink = board.findByProps({ "data-testid": "plan-board-item-pr" });
  expect(prLink.props.href).toBe("https://github.com/qubitquilt/boop/pull/357");

  const runLink = board.findByProps({ "data-testid": "plan-board-source-run" });
  expect(runLink.props.href).toBe(
    "/t/acme/runs/boop-planning-acme-boop-2222222222",
  );

  const themesLink = board.findByProps({
    "data-testid": "plan-board-proposed-themes-link",
  });
  expect(themesLink.props.href).toBe("/t/acme/knowledge");

  const text = textOf(renderer);
  expect(text).toContain("Work in flight");
  expect(text).toContain(
    "Reject callback requests with mismatched state parameters.",
  );
  expect(text).toContain(
    "Constant-time state check verified by unit tests.",
  );

  await act(async () => {
    renderer.unmount();
  });
});

test("Plan tab renders explicit error Alert on initialPlanError instead of empty state, and Retry refetches", async () => {
  resetFakeServer();
  fakeServer.nextPlan = SAMPLE_PLAN;

  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <GoalDetailClient
        slug="acme"
        initialGoal={SAMPLE_GOAL}
        initiatives={SAMPLE_INITIATIVES}
        tickets={SAMPLE_TICKETS}
        initialPlan={null}
        initialPlanError="We could not load the goal plan because the service had a problem. Try again in a moment."
      />,
    );
  });

  await openPlanTab(renderer);

  const alert = renderer.root.findByProps({ "data-testid": "goal-plan-error" });
  expect(alert.props.role).toBe("alert");
  expect(textOf(renderer)).toContain(
    "We could not load the goal plan because the service had a problem.",
  );
  expect(
    renderer.root.findAll(
      (n) => n.props?.["data-testid"] === "boop-empty-state",
      { deep: true },
    ),
  ).toHaveLength(0);

  await act(async () => {
    findButtonByText(renderer, "Retry").props.onClick?.();
    await Promise.resolve();
  });

  expect(fakeServer.planCalls).toEqual([{ slug: "acme", goalId: "goal-sso" }]);
  expect(
    renderer.root.findAll((n) => n.props?.["data-testid"] === "plan-board", {
      deep: true,
    }),
  ).toHaveLength(1);

  await act(async () => {
    renderer.unmount();
  });
});

test("Plan tab renders honest EmptyState when initialPlan is null with no error", async () => {
  resetFakeServer();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <GoalDetailClient
        slug="acme"
        initialGoal={SAMPLE_GOAL}
        initiatives={SAMPLE_INITIATIVES}
        tickets={SAMPLE_TICKETS}
        initialPlan={null}
        initialPlanError={null}
      />,
    );
  });

  await openPlanTab(renderer);

  const empty = renderer.root.findByProps({
    "data-testid": "boop-empty-state",
  });
  expect(empty).toBeDefined();
  const text = textOf(renderer);
  expect(text).toContain("No plan recorded yet");
  expect(text).not.toContain("Work in flight");

  await act(async () => {
    renderer.unmount();
  });
});

test("acceptance results drive goal progress, Blocked reading, and the strip (BOOP-556)", async () => {
  resetFakeServer();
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
      evidence: ["Two findings block the change.", "Nil pointer dereference"],
      recorded_at: NOW,
    },
  ];
  const goal: Goal = {
    ...SAMPLE_GOAL,
    criteria: [
      ...SAMPLE_GOAL.criteria,
      {
        id: "crit-2",
        dimension: "code-correctness",
        question: "Is the change correct and safe to merge?",
        threshold: 0.8,
        position: 1,
        created_at: NOW,
        updated_at: NOW,
      },
    ],
  };
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <GoalDetailClient
        slug="acme"
        initialGoal={goal}
        initiatives={SAMPLE_INITIATIVES}
        tickets={[]}
        initialPlan={null}
        initialPlanError={null}
        initialAcceptanceResults={results}
      />,
    );
  });

  const text = textOf(renderer);
  expect(text).toContain("1 of 2 criteria");
  expect(text).toContain("Blocked");
  const progressbar = renderer.root.findByProps({ role: "progressbar" });
  expect(progressbar.props["aria-valuenow"]).toBe(1);
  expect(renderer.root.findByProps({ "data-testid": "acceptance-strip" })).toBeDefined();
  expect(text).toContain("confidence 91% measured against a threshold of 80%");
  expect(text).toContain("confidence 62% measured against a threshold of 80%");
  expect(text).toContain("Nil pointer dereference");
  expect(text).not.toContain("0.91");

  await act(async () => {
    renderer.unmount();
  });
});
