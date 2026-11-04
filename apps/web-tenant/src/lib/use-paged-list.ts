"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * The list views' shared paging state (BOOP-479 review F4): the first
 * page arrives server-rendered, a filter change refetches it through
 * one 150ms debounce, and Load more appends the next cursor page.
 * `queryKey` is the filter set's identity; `fetchPage` and `errorFor`
 * are read through refs, so callers need not memoise them.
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
  const [error, setError] = useState(initialError);
  const [loading, setLoading] = useState(false);

  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const errorRef = useRef(errorFor);
  errorRef.current = errorFor;
  const mountedRef = useRef(false);

  const load = useCallback(
    async (nextCursor: string | null, append: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const page = await fetchRef.current(nextCursor);
        setItems((prev) => (append ? [...prev, ...page.items] : page.items));
        setCursor(page.nextCursor);
      } catch (err) {
        setError(errorRef.current(err));
      } finally {
        setLoading(false);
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
  const loadMore = useCallback(() => {
    if (cursor) void load(cursor, true);
  }, [cursor, load]);

  return { items, cursor, error, loading, reload, loadMore };
}
