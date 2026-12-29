import { beforeAll, expect, mock, test } from "bun:test";
import { act, Suspense } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";

/**
 * BOOP-553: the Knowledge page, at the page level.
 *
 * The page is the seam between the API and the tenant's screen: it
 * reads the themes, renders them, and every action it offers ends in
 * a reload, so the screen never shows a state the server has not
 * accepted. This test drives that seam with a fake API, so a page
 * that stopped reloading after an action would fail here.
 *
 * The fake replaces the API module, not the network: the page calls
 * the same client functions the browser calls.
 */

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type ThemeState = "proposed" | "confirmed" | "archived";

type InitiativeRecord = {
  id: string;
  parent_id?: string;
  title: string;
  description: string;
  created_at: string;
  updated_at: string;
};

type GoalRecord = {
  id: string;
  initiative_id?: string;
  title: string;
  why: string;
  state: "draft" | "active" | "blocked" | "met" | "abandoned";
  criteria: { id: string; dimension: string; question: string; threshold: number; position: number; created_at: string; updated_at: string }[];
  created_at: string;
  updated_at: string;
};

type ThemeRecord = {
  id: string;
  title: string;
  description?: string;
  state: ThemeState;
  entry_count: number;
  created_at: string;
  updated_at: string;
};

const NOW = "2026-11-17T09:00:00.000Z";

/** The fake server: the themes it holds and the calls it saw. */
const server = {
  themes: [] as ThemeRecord[],
  initiatives: [] as InitiativeRecord[],
  goals: [] as GoalRecord[],
  calls: [] as string[],
  /** Set to make the next confirm fail, the way a refused theme does. */
  failConfirm: false,
};

function resetServer(themes: ThemeRecord[]) {
  server.themes = themes;
  server.initiatives = [];
  server.goals = [];
  server.calls = [];
  server.failConfirm = false;
}

function proposed(id: string, title: string): ThemeRecord {
  return {
    id,
    title,
    description: `${title} area`,
    state: "proposed",
    entry_count: 0,
    created_at: NOW,
    updated_at: NOW,
  };
}

mock.module("@/lib/client-api", () => ({
  tenantApi: () => ({
    async listTenantThemes(id: string) {
      server.calls.push(`list:${id}`);
      return { themes: server.themes.map((theme) => ({ ...theme })) };
    },
    async confirmTenantTheme(id: string, themeId: string) {
      server.calls.push(`confirm:${id}:${themeId}`);
      if (server.failConfirm) throw new Error("refused");
      const theme = server.themes.find((one) => one.id === themeId);
      if (theme) theme.state = "confirmed";
      return { ...theme };
    },
    async archiveTenantTheme(id: string, themeId: string) {
      server.calls.push(`archive:${id}:${themeId}`);
      const theme = server.themes.find((one) => one.id === themeId);
      if (theme) theme.state = "archived";
      return { ...theme };
    },
    async createTenantTheme(
      id: string,
      input: { title: string; description?: string },
    ) {
      server.calls.push(`create:${id}:${input.title}`);
      const theme: ThemeRecord = {
        id: `theme-${server.themes.length + 1}`,
        title: input.title,
        description: input.description,
        state: "confirmed",
        entry_count: 0,
        created_at: NOW,
        updated_at: NOW,
      };
      server.themes.push(theme);
      return { ...theme };
    },
    async listTenantInitiatives(id: string) {
      server.calls.push(`initiatives:${id}`);
      return { initiatives: server.initiatives.map((one) => ({ ...one })) };
    },
    async listTenantGoals(id: string) {
      server.calls.push(`goals:${id}`);
      return { goals: server.goals.map((one) => ({ ...one })) };
    },
  }),
}));

let KnowledgePage: typeof import("./page").default;

beforeAll(async () => {
  ({ default: KnowledgePage } = await import("./page"));
});

/** Render the page and let the first load land. */
async function renderPage(): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <Suspense fallback={null}>
        <KnowledgePage params={Promise.resolve({ slug: "acme" })} />
      </Suspense>,
    );
    await Promise.resolve();
  });
  return renderer;
}

/** Every string the page rendered. */
function textOf(renderer: ReactTestRenderer, node?: unknown): string {
  function walk(value: unknown): string {
    if (value === null || value === undefined) return "";
    if (typeof value === "string") return value;
    if (typeof value === "number") return String(value);
    if (Array.isArray(value)) return value.map(walk).join(" ");
    const children = (value as { children?: unknown[] }).children;
    return children ? children.map(walk).join(" ") : "";
  }
  return walk(node ?? renderer.toJSON());
}

/** The buttons the page rendered, by their accessible name. */
function button(
  renderer: ReactTestRenderer,
  label: string,
): { props: { onClick?: (event: unknown) => void } } {
  const found = renderer.root.findAll(
    (node) => node.type === "button" && node.props["aria-label"] === label,
    { deep: true },
  );
  if (found.length !== 1) {
    throw new Error(`the button ${label} appears ${found.length} times, want 1`);
  }
  return found[0] as { props: { onClick?: (event: unknown) => void } };
}

/** The input the page rendered, by its accessible name. */
function input(
  renderer: ReactTestRenderer,
  label: string,
): { props: { onChange?: (event: unknown) => void } } {
  const found = renderer.root.findAll(
    (node) => node.type === "input" && node.props["aria-label"] === label,
    { deep: true },
  );
  if (found.length !== 1) {
    throw new Error(`the input ${label} appears ${found.length} times, want 1`);
  }
  return found[0] as { props: { onChange?: (event: unknown) => void } };
}

test("the themes the API returned are the themes the page renders", async () => {
  resetServer([proposed("theme-1", "Billing")]);
  const renderer = await renderPage();

  expect(server.calls).toEqual(["list:acme"]);
  const text = textOf(renderer);
  expect(text).toContain("Billing");
  expect(text).toContain("Needs confirmation");
  // The proposal waits, so it is not in the confirmed list yet.
  expect(
    renderer.root.findAll(
      (node) => node.props?.["data-testid"] === "theme-list",
      { deep: true },
    ),
  ).toHaveLength(0);

  await act(async () => {
    renderer.unmount();
  });
});

test("an action reloads the list, so the screen shows what the server accepted", async () => {
  resetServer([proposed("theme-1", "Billing")]);
  const renderer = await renderPage();

  await act(async () => {
    button(renderer, "Confirm Billing").props.onClick?.({});
    await Promise.resolve();
  });

  // The confirm landed and the page asked for the themes again.
  expect(server.calls).toEqual([
    "list:acme",
    "confirm:acme:theme-1",
    "list:acme",
  ]);
  const text = textOf(renderer);
  expect(text).toContain("Theme confirmed.");
  // The proposal moved into the confirmed list.
  expect(
    renderer.root.findAll(
      (node) => node.props?.["data-testid"] === "theme-proposals",
      { deep: true },
    ),
  ).toHaveLength(0);
  expect(
    renderer.root.findAll(
      (node) => node.props?.["data-testid"] === "theme-list",
      { deep: true },
    ),
  ).toHaveLength(1);

  await act(async () => {
    renderer.unmount();
  });
});

test("a refused action says so and leaves the list alone", async () => {
  resetServer([proposed("theme-1", "Billing")]);
  server.failConfirm = true;
  const renderer = await renderPage();

  await act(async () => {
    button(renderer, "Confirm Billing").props.onClick?.({});
    await Promise.resolve();
  });

  expect(textOf(renderer)).toContain("We could not confirm the theme.");
  // The proposal still waits: a refused confirm changes nothing.
  expect(
    renderer.root.findAll(
      (node) => node.props?.["data-testid"] === "theme-proposals",
      { deep: true },
    ),
  ).toHaveLength(1);

  await act(async () => {
    renderer.unmount();
  });
});

test("a theme the tenant writes lands in the confirmed list", async () => {
  resetServer([]);
  const renderer = await renderPage();

  await act(async () => {
    input(renderer, "Theme name").props.onChange?.({
      target: { value: "Checkout" },
    });
  });
  await act(async () => {
    button(renderer, "Create theme").props.onClick?.({});
    await Promise.resolve();
  });

  expect(server.calls).toEqual([
    "list:acme",
    "create:acme:Checkout",
    "list:acme",
  ]);
  expect(textOf(renderer)).toContain("Theme created.");
  expect(textOf(renderer)).toContain("Checkout");

  await act(async () => {
    renderer.unmount();
  });
});

test("confirmed themes link to their detail page", async () => {
  const confirmed: ThemeRecord = {
    id: "theme-auth",
    title: "Authentication",
    state: "confirmed",
    entry_count: 2,
    created_at: NOW,
    updated_at: NOW,
  };
  resetServer([confirmed]);
  const renderer = await renderPage();

  const link = renderer.root.findAll(
    (node) => node.props?.["data-testid"] === "theme-link-theme-auth",
    { deep: true },
  );
  expect(link).toHaveLength(1);
  expect(link[0].props.href).toBe("/t/acme/knowledge/theme-auth");

  await act(async () => {
    renderer.unmount();
  });
});

test("the Initiatives view shows the goal hierarchy and progress", async () => {
  resetServer([]);
  server.initiatives = [
    { id: "init-1", title: "Platform", description: "Core work", created_at: NOW, updated_at: NOW },
    { id: "init-2", parent_id: "init-1", title: "Identity", description: "Sign-in", created_at: NOW, updated_at: NOW },
  ];
  server.goals = [
    {
      id: "goal-1",
      initiative_id: "init-2",
      title: "Support SSO",
      why: "Enterprise",
      state: "active",
      criteria: [
        { id: "c1", dimension: "code-correctness", question: "Is it correct?", threshold: 0.8, position: 0, created_at: NOW, updated_at: NOW },
        { id: "c2", dimension: "change-clarity", question: "Is it clear?", threshold: 0.8, position: 1, created_at: NOW, updated_at: NOW },
      ],
      created_at: NOW,
      updated_at: NOW,
    },
    {
      id: "goal-2",
      title: "Starter goal",
      why: "No initiative",
      state: "met",
      criteria: [
        { id: "c3", dimension: "code-correctness", question: "Is it correct?", threshold: 0.8, position: 0, created_at: NOW, updated_at: NOW },
        { id: "c4", dimension: "change-clarity", question: "Is it clear?", threshold: 0.8, position: 1, created_at: NOW, updated_at: NOW },
      ],
      created_at: NOW,
      updated_at: NOW,
    },
  ];
  const renderer = await renderPage();

  const tab = renderer.root.findAll(
    (node) => node.props?.["data-testid"] === "boop-tab-initiatives",
    { deep: true },
  );
  expect(tab).toHaveLength(1);
  await act(async () => {
    tab[0].props.onClick?.();
    await Promise.resolve();
  });

  expect(server.calls).toEqual(["list:acme", "initiatives:acme", "goals:acme"]);
  const text = textOf(renderer);
  expect(text).toContain("Platform");
  expect(text).toContain("Identity");
  expect(text).toContain("Support SSO");
  expect(text).toContain("0 of 2 criteria");
  expect(text).toContain("Active");
  expect(text).toContain("Unassigned goals");
  expect(text).toContain("Starter goal");
  expect(text).toContain("Met");
  // A Met goal never invents per-criterion results: no stored verdict
  // means zero measured criteria, with the state badge carrying status.
  const metGoalProgress = renderer.root.findAll(
    (node) =>
      node.props?.["data-testid"] === "knowledge-goal-progress-goal-2",
    { deep: true },
  );
  expect(metGoalProgress).toHaveLength(1);
  expect(textOf(renderer, metGoalProgress[0])).toContain("0 of 2 criteria");
  const bars = renderer.root.findAll(
    (node) => node.props?.["aria-label"] === "Starter goal criteria progress",
    { deep: true },
  );
  expect(bars).toHaveLength(1);
  expect(bars[0].props["aria-valuenow"]).toBe(0);
  expect(
    renderer.root.findAll(
      (node) => node.props?.["data-testid"] === "knowledge-initiatives",
      { deep: true },
    ),
  ).toHaveLength(1);

  await act(async () => {
    renderer.unmount();
  });
});
