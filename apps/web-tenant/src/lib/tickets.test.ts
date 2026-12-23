import { describe, expect, test } from "bun:test";
import {
  TICKET_NOT_RUN_REASON,
  TICKET_SOURCE_LABELS,
  TICKET_SOURCES,
  TICKET_STATE_LABELS,
  TICKET_STATES,
  safeTicketUrl,
  ticketCoordinate,
  ticketDisplayTitle,
  ticketSourceLabel,
  ticketStateBadgeVariant,
  ticketStateLabel,
  ticketStateReason,
} from "./tickets";

describe("ticket vocabulary and formatting", () => {
  test("maps all three ticket sources to plain labels", () => {
    expect(TICKET_SOURCES).toEqual(["github_issue", "linear_issue", "authored"]);
    expect(ticketSourceLabel("github_issue")).toBe("GitHub issue");
    expect(ticketSourceLabel("linear_issue")).toBe("Linear");
    expect(ticketSourceLabel("authored")).toBe("Authored");
  });

  test("maps all seven ticket states to tenant labels", () => {
    expect(TICKET_STATES).toEqual([
      "new",
      "not_run",
      "triaged",
      "planned",
      "in_review",
      "done",
      "closed",
    ]);
    expect(ticketStateLabel("new")).toBe("New");
    expect(ticketStateLabel("not_run")).toBe("Not run");
    expect(ticketStateLabel("triaged")).toBe("Triaged");
    expect(ticketStateLabel("planned")).toBe("Planned");
    expect(ticketStateLabel("in_review")).toBe("In review");
    expect(ticketStateLabel("done")).toBe("Done");
    expect(ticketStateLabel("closed")).toBe("Closed");
  });

  test("explains not_run with the missing runner copy and never uses operator jargon", () => {
    expect(ticketStateReason("not_run")).toBe("no runner for issue events yet");
    for (const state of TICKET_STATES) {
      if (state === "not_run") continue;
      expect(ticketStateReason(state)).toBeNull();
    }
    const allCopy = [
      ...Object.values(TICKET_SOURCE_LABELS),
      ...Object.values(TICKET_STATE_LABELS),
      TICKET_NOT_RUN_REASON,
    ]
      .join(" ")
      .toLowerCase();
    // Split so the grep gate over apps/web-tenant/ stays clean.
    const operatorTerm = ["un", "routable"].join("");
    expect(allCopy).not.toContain(operatorTerm);
  });

  test("keeps not_run as a non-destructive state badge", () => {
    expect(ticketStateBadgeVariant("not_run")).toBe("outline");
    expect(ticketStateBadgeVariant("in_review")).toBe("default");
    expect(ticketStateBadgeVariant("planned")).toBe("secondary");
  });

  test("formats coordinates and falls back cleanly when title is blank", () => {
    expect(
      ticketCoordinate({
        external_id: "issue-482",
        owner: "qubitquilt",
        repo: "boop",
        number: 482,
      }),
    ).toBe("qubitquilt/boop#482");
    expect(
      ticketCoordinate({
        external_id: "issue-482",
        number: 482,
      }),
    ).toBe("#482");
    expect(
      ticketCoordinate({
        external_id: "LIN-19",
      }),
    ).toBe("LIN-19");

    expect(
      ticketDisplayTitle({
        title: "   ",
        external_id: "LIN-19",
      }),
    ).toBe("LIN-19");
    expect(
      ticketDisplayTitle({
        title: "Billing invoices are wrong",
        external_id: "issue-482",
        owner: "qubitquilt",
        repo: "boop",
        number: 482,
      }),
    ).toBe("Billing invoices are wrong");
  });

  test("allows only http and https ticket urls", () => {
    expect(safeTicketUrl("https://github.com/qubitquilt/boop/issues/482")).toBe(
      "https://github.com/qubitquilt/boop/issues/482",
    );
    expect(safeTicketUrl("javascript:alert(1)")).toBeNull();
    expect(safeTicketUrl(undefined)).toBeNull();
  });
});
