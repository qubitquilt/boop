import { beforeAll, expect, mock, test } from "bun:test";
import { act } from "react";
import {
  create,
  type ReactTestInstance,
  type ReactTestRenderer,
} from "react-test-renderer";
import { BoopApiError } from "@boop/api-client";
import type {
  AcceptanceResult,
  Goal,
  Initiative,
} from "@boop/api-client/tenant";
import {
  CRITERION_REMOVE_CONFIRM_COPY,
  CRITERION_THRESHOLD_EXPLANATION_COPY,
  GOAL_COST_CONSEQUENCE_COPY,
} from "@/lib/goals";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = "2026-12-23T12:00:00Z";

const fakeServer = {
  createGoalCalls: [] as unknown[],
  createInitiativeCalls: [] as unknown[],
  failGoalWith: null as Error | null,
  failInitiativeWith: null as Error | null,
};

function resetFakeServer() {
  fakeServer.createGoalCalls = [];
  fakeServer.createInitiativeCalls = [];
  fakeServer.failGoalWith = null;
  fakeServer.failInitiativeWith = null;
}

mock.module("@/lib/client-api", () => ({
  tenantApi: () => ({
    async createTenantGoal(_slug: string, body: Record<string, unknown>) {
      fakeServer.createGoalCalls.push(body);
      if (fakeServer.failGoalWith) throw fakeServer.failGoalWith;
      return {
        id: "goal-created",
        title: String(body.title ?? ""),
        why: String(body.why ?? ""),
        state: "draft",
        criteria: Array.isArray(body.criteria)
          ? body.criteria.map((c: Record<string, unknown>, i: number) => ({
              id: `crit-${i}`,
              dimension: String(c.dimension),
              question: String(c.question),
              threshold: Number(c.threshold ?? 0.8),
              position: i,
              created_at: NOW,
              updated_at: NOW,
            }))
          : [],
        created_at: NOW,
        updated_at: NOW,
      };
    },
    async createTenantInitiative(_slug: string, body: Record<string, unknown>) {
      fakeServer.createInitiativeCalls.push(body);
      if (fakeServer.failInitiativeWith) throw fakeServer.failInitiativeWith;
      return {
        id: "init-created",
        title: String(body.title ?? ""),
        description: String(body.description ?? ""),
        ...(body.parent_id ? { parent_id: String(body.parent_id) } : {}),
        created_at: NOW,
        updated_at: NOW,
      };
    },
  }),
}));

let GoalsView: typeof import("./goals-view").GoalsView;

beforeAll(async () => {
  ({ GoalsView } = await import("./goals-view"));
});

function textOf(renderer: ReactTestRenderer): string {
  function walk(node: unknown): string {
    if (node === null || node === undefined) return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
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

const SAMPLE_INITIATIVES: Initiative[] = [
  {
    id: "init-top",
    title: "Acme Platform",
    description: "Top-level platform initiative",
    created_at: NOW,
    updated_at: NOW,
  },
  {
    id: "init-child",
    parent_id: "init-top",
    title: "Authentication",
    description: "Child initiative under Acme Platform",
    created_at: NOW,
    updated_at: NOW,
  },
];

const ZERO_CRITERIA_GOAL: Goal = {
  id: "goal-zero",
  title: "Explore caching strategy",
  why: "",
  state: "draft",
  criteria: [],
  created_at: NOW,
  updated_at: NOW,
};

const TWO_CRITERIA_GOAL: Goal = {
  id: "goal-sso",
  initiative_id: "init-child",
  title: "Support SSO login",
  why: "Enterprise sign-in",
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
    {
      id: "c-2",
      dimension: "code-correctness",
      question: "Is the change correct and safe to merge?",
      threshold: 0.8,
      position: 1,
      created_at: NOW,
      updated_at: NOW,
    },
  ],
  created_at: NOW,
  updated_at: NOW,
};

test("zero-criteria goal reads '0 of 0 criteria' and renders no progress bar", async () => {
  resetFakeServer();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <GoalsView
        slug="acme"
        initialGoals={[ZERO_CRITERIA_GOAL, TWO_CRITERIA_GOAL]}
        initialInitiatives={SAMPLE_INITIATIVES}
        initialError={null}
      />,
    );
  });

  const zeroRow = renderer.root.findByProps({
    "data-testid": "goal-row-goal-zero",
  });
  const zeroProgressBars = zeroRow.findAll(
    (node) => node.props?.role === "progressbar",
    { deep: true },
  );
  expect(zeroProgressBars).toHaveLength(0);
  expect(textOf(renderer)).toContain("0 of 0 criteria");

  const twoRow = renderer.root.findByProps({
    "data-testid": "goal-row-goal-sso",
  });
  const twoProgressBars = twoRow.findAll(
    (node) => node.props?.role === "progressbar",
    { deep: true },
  );
  expect(twoProgressBars).toHaveLength(1);
  expect(twoProgressBars[0]!.props["aria-valuemax"]).toBe(2);

  await act(async () => {
    renderer.unmount();
  });
});

test("one failed acceptance criterion drops goal progress by one and reads Blocked (BOOP-556)", async () => {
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
      evidence: ["Two findings block the change."],
      recorded_at: NOW,
    },
  ];
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <GoalsView
        slug="acme"
        initialGoals={[TWO_CRITERIA_GOAL]}
        initialInitiatives={SAMPLE_INITIATIVES}
        initialAcceptanceResults={{ [TWO_CRITERIA_GOAL.id]: results }}
        initialError={null}
      />,
    );
  });

  const row = renderer.root.findByProps({
    "data-testid": `goal-row-${TWO_CRITERIA_GOAL.id}`,
  });
  const progressLabel = renderer.root.findByProps({
    "data-testid": `goal-progress-label-${TWO_CRITERIA_GOAL.id}`,
  });
  expect(progressLabel.children.join(" ")).toContain("1 of 2 criteria");
  const progressbar = row.findAll(
    (node) => node.props?.role === "progressbar",
    { deep: true },
  )[0];
  expect(progressbar?.props["aria-valuenow"]).toBe(1);
  expect(
    row.findAll(
      (node) => node.type === "span" && node.children.includes("Blocked"),
      { deep: true },
    ),
  ).toHaveLength(1);

  await act(async () => {
    renderer.unmount();
  });
});

test("goal form starts with 2 defaults, persistent threshold label/explanation, cost consequence, and remove confirmation", async () => {
  resetFakeServer();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <GoalsView
        slug="acme"
        initialGoals={[]}
        initialInitiatives={SAMPLE_INITIATIVES}
        initialError={null}
      />,
    );
  });

  await act(async () => {
    findButtonByText(renderer, "New goal").props.onClick?.();
  });

  const form = renderer.root.findByProps({ "data-testid": "new-goal-form" });
  const text = textOf(renderer);

  // Title is the first input in the form.
  const inputs = form.findAll((node) => node.type === "input", { deep: true });
  expect(inputs[0]!.props.id).toBe("new-goal-title");

  // Starts with the 2 platform default criteria.
  expect(
    form.findAll(
      (n) =>
        n.props?.["data-testid"] === "new-goal-criterion-ticket-completion" ||
        n.props?.["data-testid"] === "new-goal-criterion-code-correctness",
      { deep: true },
    ),
  ).toHaveLength(2);

  // Threshold field has persistent label, allowed range, and plain explanation sentence.
  const thresholdLabel = form.findAll(
    (n) =>
      n.type === "label" &&
      n.props.htmlFor === "new-goal-ticket-completion-threshold",
    { deep: true },
  );
  expect(thresholdLabel).toHaveLength(1);
  expect(text).toContain("[0.5, 0.95]");
  expect(text).toContain(CRITERION_THRESHOLD_EXPLANATION_COPY);

  // Cost consequence sentence sits before the submit button.
  expect(text).toContain(GOAL_COST_CONSEQUENCE_COPY);

  // Removing a criterion asks for confirmation and names what happens to already-recorded results.
  await act(async () => {
    findButtonByText(renderer, "Remove Ticket completion").props.onClick?.();
  });
  expect(textOf(renderer)).toContain(CRITERION_REMOVE_CONFIRM_COPY);

  // Confirm removing Ticket completion and Code correctness -> 0 of 0 criteria allowed.
  await act(async () => {
    findButtonByText(
      renderer,
      "Confirm remove Ticket completion",
    ).props.onClick?.();
  });
  await act(async () => {
    findButtonByText(renderer, "Remove Code correctness").props.onClick?.();
  });
  await act(async () => {
    findButtonByText(
      renderer,
      "Confirm remove Code correctness",
    ).props.onClick?.();
  });

  expect(textOf(renderer)).toContain("0 of 0 criteria");
  expect(
    form.findAll((n) => n.props?.role === "progressbar", { deep: true }),
  ).toHaveLength(0);

  await act(async () => {
    renderer.unmount();
  });
});

test("goal form sets aria-invalid and aria-describedby on failed validation and failed API save", async () => {
  resetFakeServer();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <GoalsView
        slug="acme"
        initialGoals={[]}
        initialInitiatives={SAMPLE_INITIATIVES}
        initialError={null}
      />,
    );
  });

  await act(async () => {
    findButtonByText(renderer, "New goal").props.onClick?.();
  });

  const form = renderer.root.findByProps({ "data-testid": "new-goal-form" });

  // 1. Submit with empty title and out-of-range threshold.
  const thresholdInput = form.find(
    (n) =>
      n.type === "input" &&
      n.props.id === "new-goal-ticket-completion-threshold",
  );
  await act(async () => {
    thresholdInput.props.onChange?.({ target: { value: "0.99" } });
  });
  await act(async () => {
    form.props.onSubmit?.({ preventDefault() {} });
  });

  const titleInput = form.find(
    (n) => n.type === "input" && n.props.id === "new-goal-title",
  );
  expect(titleInput.props["aria-invalid"]).toBe(true);
  expect(String(titleInput.props["aria-describedby"])).toContain(
    "new-goal-title-error",
  );

  const badThreshold = form.find(
    (n) =>
      n.type === "input" &&
      n.props.id === "new-goal-ticket-completion-threshold",
  );
  expect(badThreshold.props["aria-invalid"]).toBe(true);
  expect(String(badThreshold.props["aria-describedby"])).toContain(
    "new-goal-ticket-completion-threshold-error",
  );

  // 2. Fix inputs, then fail API save -> still sets aria-invalid & aria-describedby.
  fakeServer.failGoalWith = new BoopApiError(
    400,
    "bad request",
    { field: "title", message: "title rejected by server" },
  );
  await act(async () => {
    titleInput.props.onChange?.({ target: { value: "Valid title" } });
    badThreshold.props.onChange?.({ target: { value: "0.8" } });
  });
  await act(async () => {
    form.props.onSubmit?.({ preventDefault() {} });
    await Promise.resolve();
  });

  const titleAfterFail = form.find(
    (n) => n.type === "input" && n.props.id === "new-goal-title",
  );
  expect(titleAfterFail.props["aria-invalid"]).toBe(true);
  expect(String(titleAfterFail.props["aria-describedby"])).toContain(
    "new-goal-title-error",
  );
  expect(textOf(renderer)).toContain("title rejected by server");

  await act(async () => {
    renderer.unmount();
  });
});

test("initiative form only offers top-level parents and sets aria-invalid/aria-describedby on failed save", async () => {
  resetFakeServer();
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <GoalsView
        slug="acme"
        initialGoals={[]}
        initialInitiatives={SAMPLE_INITIATIVES}
        initialError={null}
      />,
    );
  });

  await act(async () => {
    findButtonByText(renderer, "New initiative").props.onClick?.();
  });

  const form = renderer.root.findByProps({
    "data-testid": "new-initiative-form",
  });
  const parentSelect = form.find(
    (n) => n.type === "select" && n.props.id === "new-initiative-parent",
  );
  const optionValues = parentSelect
    .findAll((n) => n.type === "option", { deep: true })
    .map((o) => o.props.value);

  // Only "" (None) and "init-top" are offered — "init-child" is NEVER offered (no 3rd level).
  expect(optionValues).toEqual(["", "init-top"]);
  expect(optionValues).not.toContain("init-child");

  // Empty submit sets aria-invalid & aria-describedby on title.
  await act(async () => {
    form.props.onSubmit?.({ preventDefault() {} });
  });
  const titleInput = form.find(
    (n) => n.type === "input" && n.props.id === "new-initiative-title",
  );
  expect(titleInput.props["aria-invalid"]).toBe(true);
  expect(String(titleInput.props["aria-describedby"])).toContain(
    "new-initiative-title-error",
  );

  // Server-side parent nesting failure sets aria-invalid & aria-describedby on parent select.
  fakeServer.failInitiativeWith = new BoopApiError(
    400,
    "nesting exceeded",
    {
      field: "parent_id",
      message: "one level of nesting is allowed",
    },
  );
  await act(async () => {
    titleInput.props.onChange?.({ target: { value: "Billing" } });
  });
  await act(async () => {
    form.props.onSubmit?.({ preventDefault() {} });
    await Promise.resolve();
  });

  const parentAfterFail = form.find(
    (n) => n.type === "select" && n.props.id === "new-initiative-parent",
  );
  expect(parentAfterFail.props["aria-invalid"]).toBe(true);
  expect(String(parentAfterFail.props["aria-describedby"])).toContain(
    "new-initiative-parent-error",
  );

  await act(async () => {
    renderer.unmount();
  });
});
