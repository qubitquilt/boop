// BOOP-479 review #868: the cursor is keyed to the filter set that
// produced it. Switching filters invalidates the old cursor before the
// debounced refetch lands, so Load more cannot page the new filter set
// from the previous position. This test pins that gate: reverting
// `validCursor` to plain `cursor` leaves the old cursor visible after
// the switch and lets `loadMore` send it.

import { test } from "bun:test";
import assert from "node:assert/strict";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import {
  usePagedList,
  type ListPage,
  type PagedList,
} from "@/lib/use-paged-list";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

type Harness = {
  calls: Array<string | null>;
  latest: { state: PagedList<string> | null };
  update: (queryKey: string) => void;
};

function renderHarness(initial: {
  queryKey: string;
  cursor: string | null;
}): Harness {
  const calls: Array<string | null> = [];
  const latest: { state: PagedList<string> | null } = { state: null };
  const fetchPage = async (cursor: string | null): Promise<ListPage<string>> => {
    calls.push(cursor);
    return {
      items: [`page:${cursor ?? "first"}`],
      nextCursor: cursor ? null : "next",
    };
  };

  function View({ queryKey }: { queryKey: string }) {
    latest.state = usePagedList<string>({
      initialItems: ["first"],
      initialCursor: initial.cursor,
      initialError: null,
      queryKey,
      fetchPage,
      errorFor: (err) => String(err),
    });
    return null;
  }

  let renderer: ReactTestRenderer;
  act(() => {
    renderer = create(<View queryKey={initial.queryKey} />);
  });
  return {
    calls,
    latest,
    update: (queryKey: string) =>
      act(() => {
        renderer.update(<View queryKey={queryKey} />);
      }),
  };
}

test("a filter change invalidates the cursor before the refetch lands", async () => {
  const harness = renderHarness({ queryKey: "filter-a", cursor: "cursor-a" });

  // The server-rendered first page carries the cursor for filter A.
  assert.equal(harness.latest.state?.cursor, "cursor-a");

  // Typing filter B re-renders immediately; the debounced refetch has
  // not fired, so there is no valid next page for B yet.
  // `staleLoadMore` is the handler captured before the change: it must
  // not page B from A's position (review #868 B1).
  const staleLoadMore = harness.latest.state?.loadMore;
  if (!staleLoadMore) {
    throw new Error("the pre-change loadMore handler was not captured");
  }
  harness.update("filter-b");
  assert.equal(harness.latest.state?.cursor, null);

  // Neither the current handler (no cursor for B) nor the stale one
  // (A's cursor, B's filter set) may send a request.
  harness.latest.state?.loadMore();
  staleLoadMore();
  assert.deepEqual(harness.calls, []);

  // When the debounced refetch lands it fetches the first page (null
  // cursor) and installs that page's own cursor.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
  assert.deepEqual(harness.calls, [null]);
  assert.equal(harness.latest.state?.cursor, "next");

  // The new cursor is now the one Load more uses.
  await act(async () => {
    harness.latest.state?.loadMore();
    await Promise.resolve();
  });
  assert.deepEqual(harness.calls, [null, "next"]);
});
