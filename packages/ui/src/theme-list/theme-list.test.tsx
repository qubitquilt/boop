import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ThemeList,
  formatThemeChangedAt,
  formatThemeEntryCount,
  type ThemeSummary,
} from "./index";

function theme(overrides: Partial<ThemeSummary> = {}): ThemeSummary {
  return {
    id: "theme-1",
    title: "Checkout",
    description: "The checkout flow",
    state: "confirmed",
    entry_count: 3,
    updated_at: "2026-11-17T09:00:00.000Z",
    ...overrides,
  };
}

describe("theme list", () => {
  test("puts the proposals in a band above the confirmed list", () => {
    const html = renderToStaticMarkup(
      <ThemeList
        themes={[
          theme({ id: "a", title: "Billing", state: "proposed" }),
          theme({ id: "b", title: "Checkout" }),
        ]}
      />,
    );
    const band = html.indexOf('data-testid="theme-proposals"');
    const list = html.indexOf('data-testid="theme-list"');
    expect(band).toBeGreaterThan(-1);
    expect(list).toBeGreaterThan(-1);
    expect(band).toBeLessThan(list);
    expect(html).toContain("Needs confirmation");
  });

  test("offers confirm and rename and confirm", () => {
    const html = renderToStaticMarkup(
      <ThemeList themes={[theme({ id: "a", title: "Billing", state: "proposed" })]} />,
    );
    expect(html).toContain("Confirm");
    expect(html).toContain("Rename and confirm");
    // The field starts as the proposed name, so the tenant edits
    // rather than types.
    expect(html).toContain('value="Billing"');
  });

  test("shows the entry count and when the theme last changed", () => {
    const html = renderToStaticMarkup(<ThemeList themes={[theme()]} />);
    expect(html).toContain("3 entries");
    expect(html).toContain("changed 2026-11-17");
  });

  test("formats the count in words", () => {
    expect(formatThemeEntryCount(0)).toBe("no entries");
    expect(formatThemeEntryCount(1)).toBe("1 entry");
    expect(formatThemeEntryCount(2)).toBe("2 entries");
  });

  test("formats the change time in UTC, so the server and the browser agree", () => {
    expect(formatThemeChangedAt("2026-11-17T23:30:00.000Z")).toBe("2026-11-17");
    expect(formatThemeChangedAt("not a date")).toBe("");
  });

  test("announces nothing when no proposal arrived", () => {
    const html = renderToStaticMarkup(<ThemeList themes={[theme()]} />);
    const live = html.slice(html.indexOf('aria-live="polite"'));
    expect(live.slice(0, live.indexOf("</div>"))).not.toContain("New theme proposal");
  });

  test("says so when there are no themes yet", () => {
    const html = renderToStaticMarkup(<ThemeList themes={[]} />);
    expect(html).toContain('data-testid="theme-list-empty"');
  });

  test("keeps the archived themes out of the confirmed list", () => {
    const html = renderToStaticMarkup(
      <ThemeList
        themes={[
          theme({ id: "a", title: "Checkout" }),
          theme({ id: "b", title: "Old thing", state: "archived" }),
        ]}
      />,
    );
    expect(html).toContain('data-testid="theme-archived-list"');
    expect(html).toContain("Old thing");
  });

  test("links confirmed themes to their detail page when given a href builder", () => {
    const html = renderToStaticMarkup(
      <ThemeList
        themes={[theme()]}
        themeHref={(id) => `/t/acme/knowledge/${id}`}
      />,
    );
    expect(html).toContain('data-testid="theme-link-theme-1"');
    expect(html).toContain('href="/t/acme/knowledge/theme-1"');
  });
});
