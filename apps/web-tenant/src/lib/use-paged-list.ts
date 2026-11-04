"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The list views' shared paging state (BOOP-479 review F4): the first
 * page arrives server-rendered, a filter change refetches it through
 * one 150ms debounce, and Load more appends the next cursor page.
 * `queryKey` is the filter set's identity; `fetchPage` and `errorFor`
 * are read through refs, so callers need not memoise them.
 *
 * A response is applied only when it belongs to the query that is
 * current when it lands (review #6 F1): a filter change invalidates the
 * old cursor before the debounce fires, and a late append from the old
 * filter set is dropped rather than mixed into the new rows.
 */

export type PagedList<T> = {
  items: T[];
  /**
   * The next page position for the current filter set, or null when
   * there is none. Two situations produce null: the server reported no
   * further pages, and a filter change invalidated the previous cursor
   * while the debounced refetch is pending. Load more is unavailable in
   * both; the value becomes non-null again once the refetch lands with
   * another page.
   */
  cursor: string | null;
  error: string | null;
  loading: boolean;
  /** Refetch the first page now: the retry button and a successful write. */
  reload: () => void;
  /**
   * Append the next page. A no-op while `cursor` is null, which
   * includes the window after a filter change and before its refetch
   * lands.
   */
  loadMore: () => void;
};

export type ListPage<T> = {
  items: T[];
  nextCursor: string | null;
};

type LoadOptions = {
  /** The cursor to fetch from: null for a first page. */
  fromCursor: string | null;
  /** Replace the rows (a first page) or append to them (Load more). */
  mode: "replace" | "append";
  /** The filter key this request belongs to; defaults to the live one. */
  requestKey?: string;
};

export function usePagedList<T>({
  initialItems,
  initialCursor,
  initialError,
  queryKey,
  fetchPage,
  errorFor,
}: {
  initialItems: T[];
  initialCursor: string | null;
  initialError: string | null;
  queryKey: string;
  fetchPage: (cursor: string | null) => Promise<ListPage<T>>;
  errorFor: (error: unknown) => string;
}): PagedList<T> {
  const [items, setItems] = useState(initialItems);
  const [cursor, setCursor] = useState(initialCursor);
  // The filter key the cursor belongs to. A change invalidates the
  // cursor immediately, before the debounced refetch lands, so Load
  // more cannot page the new filter set with the old position.
  const [cursorKey, setCursorKey] = useState(queryKey);
  const [error, setError] = useState(initialError);
  const [loading, setLoading] = useState(false);

  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const errorRef = useRef(errorFor);
  errorRef.current = errorFor;
  const queryKeyRef = useRef(queryKey);
  queryKeyRef.current = queryKey;
  const requestIdRef = useRef(0);
  // The filter key the last refetch was scheduled for. Comparing keys
  // instead of a one-shot mounted flag keeps the mount skip correct
  // under React's dev-mode effect replay (review #868 TRAP-1).
  const lastQueryKeyRef = useRef(queryKey);

  const load = useCallback(
    async ({ fromCursor, mode, requestKey = queryKeyRef.current }: LoadOptions) => {
      const requestId = ++requestIdRef.current;
      setLoading(true);
      setError(null);
      try {
        const page = await fetchRef.current(fromCursor);
        // A superseded request, or one issued under a filter set that
        // has since changed, must not touch the list (review #6 F1).
        if (requestId !== requestIdRef.current) return;
        if (requestKey !== queryKeyRef.current) return;
        setItems((prev) =>
          mode === "append" ? [...prev, ...page.items] : page.items,
        );
        setCursor(page.nextCursor);
        setCursorKey(requestKey);
      } catch (err) {
        if (requestId === requestIdRef.current) {
          setError(errorRef.current(err));
        }
      } finally {
        if (requestId === requestIdRef.current) setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    // The server page already rendered the default-filter first page,
    // so the first effect run is skipped. Comparing the key (rather
    // than a one-shot mounted flag) also skips React's dev-mode effect
    // replay; every later filter change still refetches through the
    // same 150ms debounce the all-client pages used.
    if (lastQueryKeyRef.current === queryKey) return;
    lastQueryKeyRef.current = queryKey;
    const t = setTimeout(
      () => void load({ fromCursor: null, mode: "replace" }),
      150,
    );
    return () => clearTimeout(t);
  }, [queryKey, load]);

  const reload = useCallback(
    () => void load({ fromCursor: null, mode: "replace" }),
    [load],
  );
  // While the debounced refetch for a new filter set is in flight, the
  // old cursor is not a valid position in that set.
  const validCursor = cursorKey === queryKey ? cursor : null;
  const loadMore = useCallback(() => {
    // The cursor belongs to `cursorKey`. A stale handler (one captured
    // before a filter change re-rendered) must not page the new filter
    // set with it, and the response is tagged with that key anyway.
    if (!validCursor || cursorKey !== queryKeyRef.current) return;
    void load({
      fromCursor: validCursor,
      mode: "append",
      requestKey: cursorKey,
    });
  }, [validCursor, cursorKey, load]);

  return { items, cursor: validCursor, error, loading, reload, loadMore };
}
