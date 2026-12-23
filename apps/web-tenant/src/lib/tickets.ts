import type {
  Ticket,
  TicketSource,
  TicketState,
} from "@boop/api-client/tenant";

/**
 * Shared vocabulary and formatting for tenant tickets (BOOP-549).
 *
 * Tenant-facing state copy uses "Not run" for the state where issue
 * events have no runner profile yet, never internal routing terms.
 */

export const TICKET_SOURCES: readonly TicketSource[] = [
  "github_issue",
  "linear_issue",
  "authored",
];

export const TICKET_STATES: readonly TicketState[] = [
  "new",
  "not_run",
  "triaged",
  "planned",
  "in_review",
  "done",
  "closed",
];

export const TICKET_SOURCE_LABELS: Readonly<Record<TicketSource, string>> = {
  github_issue: "GitHub issue",
  linear_issue: "Linear",
  authored: "Authored",
};

export const TICKET_STATE_LABELS: Readonly<Record<TicketState, string>> = {
  new: "New",
  not_run: "Not run",
  triaged: "Triaged",
  planned: "Planned",
  in_review: "In review",
  done: "Done",
  closed: "Closed",
};

export const TICKET_NOT_RUN_REASON = "no runner for issue events yet";

export const PLAN_ITEM_EMPTY_LABEL = "No plan item yet";
export const LINKED_PRS_EMPTY_LABEL = "No pull requests linked yet";
export const ACCEPTANCE_RESULT_EMPTY_LABEL = "No acceptance result yet";

export function ticketSourceLabel(source: TicketSource): string {
  return TICKET_SOURCE_LABELS[source] ?? source;
}

export function ticketStateLabel(state: TicketState): string {
  return TICKET_STATE_LABELS[state] ?? state;
}

export function ticketStateReason(state: TicketState): string | null {
  return state === "not_run" ? TICKET_NOT_RUN_REASON : null;
}

export function ticketStateBadgeVariant(
  state: TicketState,
): "default" | "secondary" | "outline" {
  switch (state) {
    case "in_review":
    case "done":
      return "default";
    case "triaged":
    case "planned":
      return "secondary";
    case "new":
    case "not_run":
    case "closed":
    default:
      return "outline";
  }
}

export function ticketCoordinate(
  ticket: Pick<Ticket, "external_id" | "owner" | "repo" | "number">,
): string {
  if (ticket.number != null && ticket.owner && ticket.repo) {
    return `${ticket.owner}/${ticket.repo}#${ticket.number}`;
  }
  if (ticket.number != null) {
    return `#${ticket.number}`;
  }
  return ticket.external_id;
}

export function ticketDisplayTitle(
  ticket: Pick<Ticket, "title" | "external_id" | "owner" | "repo" | "number">,
): string {
  const trimmed = ticket.title.trim();
  return trimmed || ticketCoordinate(ticket);
}

/** Accept only http(s) URLs before rendering an external link. */
export function safeTicketUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}
