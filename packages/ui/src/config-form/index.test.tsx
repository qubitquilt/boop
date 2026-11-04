import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ConfigForm } from "./index";

/**
 * BOOP-478 review: ConfigForm composes FormField, and only a render
 * proves the wiring reaches each control shape. A dropped
 * `aria-describedby` or `aria-invalid` in AutoControl would leave every
 * other check green — these cases fail instead.
 */
describe("ConfigForm", () => {
  const render = () =>
    renderToStaticMarkup(
      <ConfigForm
        values={{ enabled: true, retries: 2, note: "hi" }}
        fields={[
          { key: "enabled", label: "Enabled", help: "Turn it on." },
          { key: "retries", label: "Retries", help: "How many." },
          { key: "note", label: "Note" },
        ]}
        serverErrors={[
          { field: "enabled", message: "must be off" },
          { field: "retries", message: "too many" },
        ]}
        onSubmit={() => {}}
      />,
    );

  const tag = (html: string, pattern: RegExp) => {
    const match = html.match(pattern);
    if (!match) throw new Error(`no match for ${pattern}`);
    return match[0];
  };

  test("the error wiring lands on the checkbox", () => {
    const checkbox = tag(render(), /<input[^>]*type="checkbox"[^>]*>/);
    expect(checkbox).toContain('aria-invalid="true"');
    expect(checkbox).toMatch(
      /aria-describedby="[^"]*-enabled-error [^"]*-enabled-description"/,
    );
  });

  test("the error wiring lands on the number input", () => {
    const input = tag(render(), /<input[^>]*type="number"[^>]*>/);
    expect(input).toContain('aria-invalid="true"');
    expect(input).toMatch(
      /aria-describedby="[^"]*-retries-error [^"]*-retries-description"/,
    );
    // The border follows the invalid state: blocking when set, the
    // normal border when not. A truthy check that ran the other way
    // would flip one of these.
    expect(input).toContain("border:1px solid var(--boop-blocking)");
  });

  test("the error wiring lands on the textarea", () => {
    const textarea = tag(render(), /<textarea[^>]*>/);
    // The third field carries neither error nor help, so it has no
    // invalid state and no description to point at — and keeps the
    // normal border.
    expect(textarea).not.toContain("aria-invalid");
    expect(textarea).not.toContain("aria-describedby");
    expect(textarea).toMatch(/id="[^"]*-note"/);
    expect(textarea).toContain("border:1px solid var(--boop-border)");
  });

  test("the messages render once per failing field", () => {
    const html = render();
    expect(html).toContain("must be off");
    expect(html).toContain("too many");
    expect(html).toContain(`role="alert"`);
    expect((html.match(/aria-invalid="true"/g) ?? []).length).toBe(2);
  });
});
