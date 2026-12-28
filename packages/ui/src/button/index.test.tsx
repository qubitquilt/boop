import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "bun:test";
import { Button } from "./index";

describe("Button loading state", () => {
  test("keeps the caller icon next to the loading spinner without dimming", () => {
    const html = renderToStaticMarkup(
      <Button loading icon={<span data-icon="caller">Save icon</span>}>
        Saving
      </Button>,
    );

    expect(html).toContain('data-icon="caller"');
    expect(html).toContain("Save icon");
    expect(html).toContain("animate-spin");
    expect(html).toContain("Saving");
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("disabled=");
  });

  test("swaps the label when loadingLabel is provided", () => {
    const html = renderToStaticMarkup(
      <Button loading loadingLabel="Refreshing…">
        Refresh
      </Button>,
    );

    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Refreshing…");
    expect(html).not.toContain(">Refresh<");
    expect(html).not.toContain("disabled=");
  });

  test("still disables explicitly disabled buttons", () => {
    const html = renderToStaticMarkup(<Button disabled>Save</Button>);
    expect(html).toContain("disabled=");
    expect(html).not.toContain('aria-busy="true"');
  });
});
