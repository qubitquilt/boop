import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  PlanBoard,
  isPlanInFlight,
  planItemStateLabel,
  planStatusLabel,
  type PlanBoardItem,
  type PlanBoardPlan,
} from "./index";

function makeItem(overrides: Partial<PlanBoardItem> = {}): PlanBoardItem {
  return {
    id: "item-1",
    plan_id: "plan-1",
    theme_id: "theme-auth",
    ticket_id: "tkt-lin-19",
    title: "Add SSO callback validation",
    branch: "boop/plan-tkt-lin-19-add-sso-callback",
    pr_number: 357,
    pr_url: "https://github.com/qubitquilt/boop/pull/357",
    scope:
      "Validate OAuth state with subtle.ConstantTimeCompare in apps/receiver/internal/auth/handler.go and reject mismatched callbacks with 400.",
    definition_of_done:
      "Unit tests cover matching, mismatched, and missing state cookies, and existing auth tests pass.",
    state: "in_flight",
    position: 0,
    created_at: "2026-12-20T09:20:00Z",
    updated_at: "2026-12-20T09:25:00Z",
    ...overrides,
  };
}

function makePlan(overrides: Partial<PlanBoardPlan> = {}): PlanBoardPlan {
  const item = makeItem();
  return {
    id: "plan-1",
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
        items: [item],
      },
    ],
    items: [item],
    proposed_themes: [],
    created_at: "2026-12-20T09:20:00Z",
    updated_at: "2026-12-20T09:25:00Z",
    ...overrides,
  };
}

describe("plan board helpers", () => {
  test("maps all closed plan status and item state enums to plain labels", () => {
    expect(planStatusLabel("ready")).toBe("Ready");
    expect(planStatusLabel("in_flight")).toBe("In flight");
    expect(planStatusLabel("completed")).toBe("Completed");
    expect(planStatusLabel("superseded")).toBe("Superseded");

    expect(planItemStateLabel("planned")).toBe("Planned");
    expect(planItemStateLabel("in_flight")).toBe("In flight");
    expect(planItemStateLabel("in_review")).toBe("In review");
    expect(planItemStateLabel("done")).toBe("Done");
    expect(planItemStateLabel("blocked")).toBe("Blocked");
  });

  test("detects in-flight work from either plan status or any item state", () => {
    expect(isPlanInFlight(makePlan({ status: "in_flight" }))).toBe(true);

    const readyWithRunningItem = makePlan({
      status: "ready",
      theme_groups: [
        {
          theme_id: "theme-auth",
          title: "Authentication",
          description: "",
          items: [makeItem({ state: "in_flight" })],
        },
      ],
      items: [makeItem({ state: "in_flight" })],
    });
    expect(isPlanInFlight(readyWithRunningItem)).toBe(true);

    const idlePlan = makePlan({
      status: "ready",
      theme_groups: [
        {
          theme_id: "theme-auth",
          title: "Authentication",
          description: "",
          items: [makeItem({ state: "planned" })],
        },
      ],
      items: [makeItem({ state: "planned" })],
    });
    expect(isPlanInFlight(idlePlan)).toBe(false);
  });
});

describe("PlanBoard", () => {
  test("renders theme groups, data-boop-touch on every item row, and ticket/branch/PR links", () => {
    const plan = makePlan({
      theme_groups: [
        {
          theme_id: "theme-auth",
          title: "Authentication",
          description: "Sessions and sign-in flows",
          items: [
            makeItem({ id: "item-1", position: 0 }),
            makeItem({
              id: "item-2",
              ticket_id: "tkt-482",
              title: "Add SAML metadata parser",
              branch: "",
              pr_number: 0,
              pr_url: "",
              state: "planned",
              position: 1,
            }),
          ],
        },
      ],
    });

    const html = renderToStaticMarkup(
      <PlanBoard
        plan={plan}
        ticketHref={(id) => `/t/acme/tickets/${encodeURIComponent(id)}`}
        branchHref={(item) =>
          item.branch
            ? `https://github.com/qubitquilt/boop/tree/${item.branch}`
            : undefined
        }
        runHref={(runId) => `/t/acme/runs/${encodeURIComponent(runId)}`}
      />,
    );

    expect(html).toContain('data-testid="plan-board"');
    expect(html).toContain('data-testid="plan-board-group"');
    expect(html).toContain("Authentication");
    expect(html).toContain("Sessions and sign-in flows");

    // Every plan item row carries data-boop-touch so coarse pointers grow it to 40px.
    const rowMatches = html.match(/data-testid="plan-board-row" data-boop-touch=""/g) ?? [];
    expect(rowMatches).toHaveLength(2);

    // Ticket, branch, PR, and source run links.
    expect(html).toContain('href="/t/acme/tickets/tkt-lin-19"');
    expect(html).toContain(
      'href="https://github.com/qubitquilt/boop/tree/boop/plan-tkt-lin-19-add-sso-callback"',
    );
    expect(html).toContain('href="https://github.com/qubitquilt/boop/pull/357"');
    expect(html).toContain("#357");
    expect(html).toContain('href="/t/acme/runs/boop-planning-acme-boop-2222222222"');

    // Second item with no branch and no PR says so honestly.
    expect(html).toContain("No branch yet");
    expect(html).toContain("No PR yet");
    expect(html).toContain("main@27a1e98");
    expect(html).toContain("2cf24dba5fb0");
  });

  test("rejects unsafe javascript: and data: URLs on PR, branch, ticket, run, and themes links", () => {
    const plan = makePlan({
      theme_groups: [
        {
          theme_id: "theme-auth",
          title: "Authentication",
          description: "",
          items: [
            makeItem({
              pr_number: 99,
              pr_url: "javascript:alert(1)",
            }),
          ],
        },
      ],
      proposed_themes: [{ title: "Telemetry", description: "Metrics" }],
    });

    const html = renderToStaticMarkup(
      <PlanBoard
        plan={plan}
        ticketHref={() => "javascript:alert(2)"}
        branchHref={() => "data:text/html,<script>alert(3)</script>"}
        prHref={() => "javascript:void(0)"}
        runHref={() => "javascript:alert(4)"}
        themesHref="javascript:alert(5)"
      />,
    );

    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:text/html");
    // PR number and branch still render cleanly as non-link text.
    expect(html).toContain("#99");
    expect(html).toContain("boop/plan-tkt-lin-19-add-sso-callback");
  });

  test("renders per-item state labels and explicit Work in flight indicator", () => {
    const plan = makePlan({
      status: "ready",
      theme_groups: [
        {
          theme_id: "theme-auth",
          title: "Authentication",
          description: "",
          items: [
            makeItem({ id: "i1", state: "planned", position: 0 }),
            makeItem({ id: "i2", state: "in_flight", position: 1 }),
            makeItem({ id: "i3", state: "in_review", position: 2 }),
            makeItem({ id: "i4", state: "done", position: 3 }),
            makeItem({ id: "i5", state: "blocked", position: 4 }),
          ],
        },
      ],
    });

    const html = renderToStaticMarkup(<PlanBoard plan={plan} />);
    expect(html).toContain('data-testid="plan-board-in-flight"');
    expect(html).toContain("Work in flight");
    expect(html).toContain("Planned");
    expect(html).toContain("In flight");
    expect(html).toContain("In review");
    expect(html).toContain("Done");
    expect(html).toContain("Blocked");

    // Idle plan does not claim work is in flight.
    const idleHtml = renderToStaticMarkup(
      <PlanBoard
        plan={makePlan({
          status: "completed",
          theme_groups: [
            {
              theme_id: "theme-auth",
              title: "Authentication",
              description: "",
              items: [makeItem({ state: "done" })],
            },
          ],
          items: [makeItem({ state: "done" })],
        })}
      />,
    );
    expect(idleHtml).not.toContain('data-testid="plan-board-in-flight"');
    expect(idleHtml).toContain("Completed");
  });

  test("renders verbatim scope and definition_of_done without truncating", () => {
    const exactScope =
      "Implement exact SAML assertion replay protection in apps/receiver/internal/auth/saml.go using the jti cache table without changing existing GitHub OAuth cookies.";
    const exactDod =
      "Replay of the same assertion ID returns 401; expired assertions fail closed; Postgres store test covers concurrent replay attempts.";

    const plan = makePlan({
      theme_groups: [
        {
          theme_id: "theme-auth",
          title: "Authentication",
          description: "",
          items: [
            makeItem({
              scope: exactScope,
              definition_of_done: exactDod,
            }),
          ],
        },
      ],
    });

    const html = renderToStaticMarkup(<PlanBoard plan={plan} />);
    expect(html).toContain(exactScope);
    expect(html).toContain(exactDod);
    expect(html).toContain("Scope");
    expect(html).toContain("Definition of done");
  });

  test("renders pending proposed_themes separately from confirmed groups and links to Knowledge", () => {
    const plan = makePlan({
      proposed_themes: [
        {
          theme_id: "theme-prop-1",
          title: "Enterprise Audit",
          description: "Exportable compliance logs",
        },
      ],
    });

    const html = renderToStaticMarkup(
      <PlanBoard plan={plan} themesHref="/t/acme/knowledge" />,
    );

    const groupIdx = html.indexOf('data-testid="plan-board-group"');
    const proposedIdx = html.indexOf('data-testid="plan-board-proposed-themes"');
    expect(groupIdx).toBeGreaterThan(-1);
    expect(proposedIdx).toBeGreaterThan(groupIdx);
    expect(html).toContain("Themes waiting for confirmation");
    expect(html).toContain("Enterprise Audit");
    expect(html).toContain("Exportable compliance logs");
    expect(html).toContain('href="/t/acme/knowledge"');
  });

  test("falls back to grouping flat items by theme_id when theme_groups is empty", () => {
    const plan = makePlan({
      theme_groups: [],
      items: [
        makeItem({ id: "i1", theme_id: "theme-billing", title: "Fix proration" }),
      ],
    });

    const html = renderToStaticMarkup(<PlanBoard plan={plan} />);
    expect(html).toContain('data-testid="plan-board-group"');
    expect(html).toContain('data-theme-id="theme-billing"');
    expect(html).toContain("Fix proration");
  });
});
