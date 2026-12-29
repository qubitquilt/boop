import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "bun:test";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { Button } from "./index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type SimpleClickEvent = {
  preventDefault: () => void;
  stopPropagation: () => void;
};

/**
 * Invoke the rendered button's click handler with a synthetic event and
 * answer the DOM's bubbling question: an ancestor handler (e.g. a
 * DataTable row's `onRowClick`) runs only when `stopPropagation` was not
 * called. react-test-renderer has no DOM event dispatch, so the caller
 * supplies that ancestor callback.
 */
function click(renderer: ReactTestRenderer, onBubble?: () => void): {
  prevented: boolean;
  stopped: boolean;
} {
  let prevented = false;
  let stopped = false;
  const event: SimpleClickEvent = {
    preventDefault: () => {
      prevented = true;
    },
    stopPropagation: () => {
      stopped = true;
    },
  };
  act(() => {
    const handler = renderer.root.findByType("button").props.onClick as
      | ((e: SimpleClickEvent) => void)
      | undefined;
    handler?.(event);
  });
  if (!stopped) onBubble?.();
  return { prevented, stopped };
}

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

  test("accepts a ReactNode loadingLabel and keeps children for an empty one", () => {
    const node = renderToStaticMarkup(
      <Button loading loadingLabel={<span data-label="node">Working…</span>}>
        Refresh
      </Button>,
    );
    expect(node).toContain('data-label="node"');
    expect(node).toContain("Working…");
    expect(node).not.toContain(">Refresh<");

    for (const empty of [
      "",
      "   ",
      undefined,
      null,
      [],
      <></>,
    ] as const) {
      const html = renderToStaticMarkup(
        <Button loading loadingLabel={empty}>
          Refresh
        </Button>,
      );
      expect(html).toContain(">Refresh<");
    }
  });

  test("falls back to children for array with only empty elements", () => {
    const html = renderToStaticMarkup(
      <Button loading loadingLabel={[<span key="1"></span>, <span key="2"></span>]}>
        Save
      </Button>,
    );
    expect(html).toContain(">Save<");
    expect(html).toContain('aria-busy="true"');
  });

  test("keeps elements that name themselves or render their own content", () => {
    const Spinner = () => <svg aria-label="Saving" />;
    for (const loadingLabel of [
      <img key="img" alt="Saving" src="/spinner.png" />,
      <span key="aria" aria-label="Working" />,
      <Spinner key="component" />,
    ]) {
      const html = renderToStaticMarkup(
        <Button loading loadingLabel={loadingLabel}>
          Save
        </Button>,
      );
      expect(html).not.toContain(">Save<");
      expect(html).toContain('aria-busy="true"');
    }
  });

  test("uses the array label when any array element has text", () => {
    const html = renderToStaticMarkup(
      <Button loading loadingLabel={[<span key="1"></span>, <span key="2">Working…</span>]}>
        Save
      </Button>,
    );
    expect(html).toContain(">Working…<");
    expect(html).not.toContain(">Save<");
    expect(html).toContain('aria-busy="true"');
  });

  test("still disables explicitly disabled buttons", () => {
    const html = renderToStaticMarkup(<Button disabled>Save</Button>);
    expect(html).toContain("disabled=");
    expect(html).not.toContain('aria-busy="true"');
  });

  test("does not invoke caller onClick or bubble while loading, even on repeat clicks", () => {
    let activations = 0;
    let parentActivations = 0;
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <Button
          loading
          loadingLabel="Refreshing…"
          onClick={() => {
            activations += 1;
          }}
        >
          Refresh
        </Button>,
      );
    });

    expect(click(renderer, () => { parentActivations += 1; })).toEqual({
      prevented: true,
      stopped: true,
    });
    expect(click(renderer, () => { parentActivations += 1; })).toEqual({
      prevented: true,
      stopped: true,
    });
    expect(activations).toBe(0);
    expect(parentActivations).toBe(0);
  });

  test("invokes caller onClick and bubbles when not loading", () => {
    let activations = 0;
    let parentActivations = 0;
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <Button
          onClick={() => {
            activations += 1;
          }}
        >
          Refresh
        </Button>,
      );
    });

    expect(click(renderer, () => { parentActivations += 1; })).toEqual({
      prevented: false,
      stopped: false,
    });
    expect(activations).toBe(1);
    expect(parentActivations).toBe(1);
  });
});
