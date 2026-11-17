import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "bun:test";

import { LoadMoreButton } from "./index";

/**
 * BOOP-543 review O1: the shared control takes the native button
 * attributes, so a caller can set the standard button states and they
 * reach the element. The four props the component owns keep their
 * meaning, and the default test id stays the one the e2e suite reads.
 */
describe("LoadMoreButton", () => {
  test("forwards the native button attributes", () => {
    const html = renderToStaticMarkup(
      <LoadMoreButton
        disabled
        aria-busy="true"
        aria-label="More execution events"
        id="more-events"
      >
        Load more
      </LoadMoreButton>,
    );

    expect(html).toContain("disabled=");
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('aria-label="More execution events"');
    expect(html).toContain('id="more-events"');
  });

  test("keeps the default test id, the type and the caller's classes", () => {
    const html = renderToStaticMarkup(
      <LoadMoreButton className="mt-3" onClick={() => {}}>
        Load more
      </LoadMoreButton>,
    );

    expect(html).toContain('data-testid="boop-load-more"');
    expect(html).toContain('type="button"');
    expect(html).toContain("mt-3");
  });

  test("a caller's test id overrides the default one", () => {
    const html = renderToStaticMarkup(
      <LoadMoreButton testId="boop-load-more-activity">Load more</LoadMoreButton>,
    );

    expect(html).toContain('data-testid="boop-load-more-activity"');
  });
});
