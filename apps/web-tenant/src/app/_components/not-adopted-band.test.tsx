import { describe, expect, test } from "bun:test";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import type { Ticket } from "@boop/api-client/tenant";
import { NotAdoptedBand } from "./not-adopted-band";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function sampleTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: "tkt-482",
    source: "github_issue",
    external_id: "qubitquilt/boop#482",
    state: "not_run",
    title: "Billing invoices are wrong",
    body: "Invoice totals double count discounts.",
    body_digest: "abc123",
    owner: "qubitquilt",
    repo: "boop",
    number: 482,
    created_at: "2026-12-20T10:00:00Z",
    updated_at: "2026-12-20T10:00:00Z",
    ...overrides,
  };
}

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

describe("NotAdoptedBand", () => {
  test("renders nothing at all when the lookup succeeded and the list is empty", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <NotAdoptedBand slug="acme" tickets={[]} unavailable={false} />,
      );
    });
    expect(renderer.toJSON()).toBeNull();
    await act(async () => {
      renderer.unmount();
    });
  });

  test("shows an explicit alert instead of hiding a failed lookup", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <NotAdoptedBand slug="acme" tickets={[]} unavailable={true} />,
      );
    });
    const text = textOf(renderer);
    expect(text).toContain("Not adopted");
    expect(text).toContain("We could not load unadopted tickets.");
    await act(async () => {
      renderer.unmount();
    });
  });

  test("lists unadopted tickets with not_run copy and ticket detail links", async () => {
    let renderer!: ReactTestRenderer;
    await act(async () => {
      renderer = create(
        <NotAdoptedBand
          slug="acme"
          tickets={[sampleTicket()]}
          unavailable={false}
        />,
      );
    });
    const text = textOf(renderer);
    expect(text).toContain("Not adopted");
    expect(text).toContain("Billing invoices are wrong");
    expect(text).toContain("Not run");
    expect(text).toContain("no runner for issue events yet");
    expect(text).toContain("GitHub issue");
    expect(text).toContain("qubitquilt/boop#482");
    expect(
      renderer.root.findAll(
        (node) =>
          node.type === "a" &&
          node.props["href"] === "/t/acme/tickets/tkt-482",
        { deep: true },
      ),
    ).toHaveLength(1);
    const operatorTerm = ["un", "routable"].join("");
    expect(text.toLowerCase()).not.toContain(operatorTerm);
    await act(async () => {
      renderer.unmount();
    });
  });
});
