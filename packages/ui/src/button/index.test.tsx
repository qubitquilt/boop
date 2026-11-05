import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "bun:test";
import { Button } from "./index";

describe("Button loading state", () => {
  test("keeps the caller icon next to the loading spinner", () => {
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
    expect(html).toContain("disabled=");
  });
});
