import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  KnowledgeEntryList,
  formatLearnedAt,
  shortCommitSha,
  visibleKnowledgeEntries,
  type KnowledgeEntryItem,
} from "./index";

function entry(overrides: Partial<KnowledgeEntryItem> = {}): KnowledgeEntryItem {
  return {
    id: "entry-1",
    tenant_id: "acme",
    theme_id: "theme-1",
    run_id: "run-1",
    ticket_id: "ticket-1",
    body: "Token refresh retries on 401.",
    confidence: 0.85,
    learned_at: "2026-12-24T09:30:00.000Z",
    ...overrides,
  };
}

describe("knowledge entry list", () => {
  test("shows the theme, text, provenance, learned time and confidence", () => {
    const html = renderToStaticMarkup(
      <KnowledgeEntryList
        entries={[
          entry({
            pr_ref: "qubitquilt/boop#42",
            commit_sha: "abcdef1234567890",
            impact: "Cut refresh failures.",
            goal_id: "goal-1",
            goal_progress: "2 of 3 criteria met",
          }),
        ]}
        themeTitle="Authentication"
        runHref={(id) => `/t/acme/runs/${id}`}
        ticketHref={(id) => `/t/acme/tickets/${id}`}
        goalHref={(id) => `/t/acme/goals/${id}`}
        prHref={() => "https://github.com/qubitquilt/boop/pull/42"}
      />,
    );
    expect(html).toContain("Token refresh retries on 401.");
    expect(html).toContain("Authentication");
    expect(html).toContain('href="/t/acme/runs/run-1"');
    expect(html).toContain('href="/t/acme/tickets/ticket-1"');
    expect(html).toContain('href="https://github.com/qubitquilt/boop/pull/42"');
    expect(html).toContain("Commit abcdef1");
    expect(html).toContain("Learned 24 Dec 2026, 09:30 UTC");
    expect(html).toContain("Confidence 85%");
    expect(html).toContain("Impact: Cut refresh failures.");
    expect(html).toContain("Goal progress: 2 of 3 criteria met");
  });

  test("does not show an entry with no run behind it", () => {
    const html = renderToStaticMarkup(
      <KnowledgeEntryList
        entries={[
          entry({ id: "no-run", run_id: "  ", body: "Rumor with no run" }),
          entry(),
        ]}
      />,
    );
    expect(html.match(/data-testid="knowledge-entry"/g)).toHaveLength(1);
    expect(html).toContain("Run run-1");
    expect(html).not.toContain("Rumor with no run");
  });

  test("does not show an unattributed impact or unmeasured goal progress", () => {
    const html = renderToStaticMarkup(
      <KnowledgeEntryList
        entries={[
          entry({
            ticket_id: "",
            commit_sha: "abcdef1",
            impact: "Unattributed impact claim",
            goal_progress: "Unmeasured progress claim",
          }),
        ]}
      />,
    );
    expect(html).toContain("Commit abcdef1");
    expect(html).not.toContain("Unattributed impact claim");
    expect(html).not.toContain("Unmeasured progress claim");
  });

  test("filters runless entries through the shared predicate", () => {
    expect(
      visibleKnowledgeEntries([entry({ run_id: "" }), entry({ confidence: Number.NaN }), entry()]),
    ).toHaveLength(1);
  });

  test("formats the learned time in deterministic UTC", () => {
    expect(formatLearnedAt("2026-12-24T09:30:00.000Z")).toBe(
      "24 Dec 2026, 09:30 UTC",
    );
    expect(formatLearnedAt("not a date")).toBe("");
    expect(shortCommitSha("abcdef1234567890")).toBe("abcdef1");
  });
});
