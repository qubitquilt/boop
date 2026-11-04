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
  cursor: string | null;
  error: string | null;
  loading: boolean;
  /** Refetch the first page now: the retry button and a successful write. */
  reload: () => void;
  /** Append the next page, when the cursor exists. */
  loadMore: () => void;
};

export type ListPage<T> = {
  items: T[];
  nextCursor: string | null;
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
  const mountedRef = useRef(false);

  const load = useCallback(
    async (
      nextCursor: string | null,
      append: boolean,
      requestKey = queryKeyRef.current,
    ) => {
      const requestId = ++requestIdRef.current;
      setLoading(true);
      setError(null);
      try {
        const page = await fetchRef.current(nextCursor);
        // A superseded request, or one issued under a filter set that
        // has since changed, must not touch the list (review #6 F1).
        if (requestId !== requestIdRef.current) return;
        if (requestKey !== queryKeyRef.current) return;
        setItems((prev) => (append ? [...prev, ...page.items] : page.items));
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
    // so the mount run is skipped; every later filter change still
    // refetches through the same 150ms debounce the all-client pages
    // used, minus the redundant first fetch.
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    const t = setTimeout(() => void load(null, false), 150);
    return () => clearTimeout(t);
  }, [queryKey, load]);

  const reload = useCallback(() => void load(null, false), [load]);
  // While the debounced refetch for a new filter set is in flight, the
  // old cursor is not a valid position in that set.
  const pageCursor = cursorKey === queryKey ? cursor : null;
  const loadMore = useCallback(() => {
    // The cursor belongs to `cursorKey`. A stale handler (one captured
    // before a filter change re-rendered) must not page the new filter
    // set with it, and the response is tagged with that key anyway.
    if (!pageCursor || cursorKey !== queryKeyRef.current) return;
    void load(pageCursor, true, cursorKey);
  }, [pageCursor, cursorKey, load]);

  return { items, cursor: pageCursor, error, loading, reload, loadMore };
}
