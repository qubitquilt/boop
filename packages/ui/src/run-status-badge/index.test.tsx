import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "bun:test";
import { RunStatusBadge, runStatusLabel } from "./index";

describe("RunStatusBadge audience", () => {
  test("tenant audience uses tenant words and sublines, not operator wire words", () => {
    expect(runStatusLabel("queued", "tenant")).toBe("Waiting");
    expect(runStatusLabel("parked", "tenant")).toBe("Waiting");
    expect(runStatusLabel("pending", "tenant")).toBe("Starting");
    expect(runStatusLabel("succeeded", "tenant")).toBe("Completed");

    const queued = renderToStaticMarkup(
      <RunStatusBadge status="queued" audience="tenant" />,
    );
    expect(queued).toContain("Waiting");
    expect(queued).toContain("for a free slot in this repository");
    expect(queued).not.toContain("Queued");
    expect(queued).not.toContain("Pending");

    const parked = renderToStaticMarkup(
      <RunStatusBadge status="parked" audience="tenant" />,
    );
    expect(parked).toContain("for the review to finish, or for approval");
  });

  test("default audience keeps operator vocabulary", () => {
    expect(runStatusLabel("queued")).toBe("Queued");
    expect(runStatusLabel("parked")).toBe("Parked");
    expect(runStatusLabel("pending")).toBe("Pending");
    expect(runStatusLabel("succeeded")).toBe("Completed");
  });
});
