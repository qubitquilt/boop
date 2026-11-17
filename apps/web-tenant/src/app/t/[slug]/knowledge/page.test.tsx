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
  calls: [] as string[],
  /** Set to make the next confirm fail, the way a refused theme does. */
  failConfirm: false,
};

function resetServer(themes: ThemeRecord[]) {
  server.themes = themes;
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
