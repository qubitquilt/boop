"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

export type CursorPage<T> = {
  items: T[];
  nextCursor: string | null;
};

export type CursorFeed<T, Q> = {
  query: Q;
  setQuery: Dispatch<SetStateAction<Q>>;
  clear: () => void;
  items: T[];
  cursor: string | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
  loadMore: () => void;
};

type FeedState<T, Q> = {
  identity: string;
  query: Q;
  queryKey: string;
  generation: number;
  needsFetch: boolean;
  items: T[];
  cursor: string | null;
  error: string | null;
  loading: boolean;
};

/** Server data supplies the first page. Subsequent query changes debounce. */
export function useCursorFeed<T, Q>({
  initialItems,
  initialCursor,
  initialError,
  initialQuery,
  identity,
  queryToKey,
  fetchPage,
  errorFor,
}: {
  initialItems: T[];
  initialCursor: string | null;
  initialError: string | null;
  initialQuery: Q;
  identity: string;
  queryToKey: (query: Q) => string;
  fetchPage: (query: Q, cursor: string | null) => Promise<CursorPage<T>>;
  errorFor: (error: unknown) => string;
}): CursorFeed<T, Q> {
  const [state, setState] = useState<FeedState<T, Q>>(() => ({
    identity,
    query: initialQuery,
    queryKey: queryToKey(initialQuery),
    generation: 0,
    needsFetch: false,
    items: initialItems,
    cursor: initialCursor,
    error: initialError,
    loading: false,
  }));

  // A tenant change installs its server page before the old tenant can render.
  if (state.identity !== identity) {
    setState({
      identity,
      query: initialQuery,
      queryKey: queryToKey(initialQuery),
      generation: state.generation + 1,
      needsFetch: false,
      items: initialItems,
      cursor: initialCursor,
      error: initialError,
      loading: false,
    });
  }

  const current = useRef(state);
  current.current = state;
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const errorRef = useRef(errorFor);
  errorRef.current = errorFor;
  const keyRef = useRef(queryToKey);
  keyRef.current = queryToKey;
  const initialQueryRef = useRef(initialQuery);
  initialQueryRef.current = initialQuery;
  const requestId = useRef(0);
  const activeRequest = useRef<{ id: number; generation: number } | null>(null);
  const mounted = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reloadedGeneration = useRef<number | null>(null);
  const appended = useRef<{ generation: number; cursor: string } | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestId.current++;
    };
  }, []);

  const setQuery = useCallback<Dispatch<SetStateAction<Q>>>((value) => {
    setState((previous) => {
      const query =
        typeof value === "function"
          ? (value as (previous: Q) => Q)(previous.query)
          : value;
      const queryKey = keyRef.current(query);
      if (queryKey === previous.queryKey) return { ...previous, query };
      return {
        ...previous,
        query,
        queryKey,
        generation: previous.generation + 1,
        needsFetch: true,
        cursor: null,
        error: null,
        loading: false,
      };
    });
  }, []);

  const clear = useCallback(
    () => setQuery(initialQueryRef.current),
    [setQuery],
  );

  const load = useCallback(
    async (snapshot: FeedState<T, Q>, fromCursor: string | null) => {
      const id = ++requestId.current;
      activeRequest.current = { id, generation: snapshot.generation };
      const isCurrent = () =>
        mounted.current &&
        requestId.current === id &&
        current.current.generation === snapshot.generation &&
        current.current.identity === snapshot.identity;
      const update = (
        change: (previous: FeedState<T, Q>) => FeedState<T, Q>,
      ) => {
        setState((previous) =>
          previous.generation === snapshot.generation &&
          previous.identity === snapshot.identity
            ? change(previous)
            : previous,
        );
      };

      update((previous) => ({ ...previous, loading: true, error: null }));
      try {
        const page = await fetchRef.current(snapshot.query, fromCursor);
        if (!isCurrent()) return;
        update((previous) => ({
          ...previous,
          items:
            fromCursor === null
              ? page.items
              : [...previous.items, ...page.items],
          cursor: page.nextCursor,
        }));
      } catch (error) {
        if (!isCurrent()) return;
        if (fromCursor !== null) appended.current = null;
        update((previous) => ({ ...previous, error: errorRef.current(error) }));
      } finally {
        if (isCurrent())
          update((previous) => ({ ...previous, loading: false }));
        if (activeRequest.current?.id === id) activeRequest.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    if (!state.needsFetch || reloadedGeneration.current === state.generation)
      return;
    const { generation, identity: scheduledIdentity } = state;
    timer.current = setTimeout(() => {
      timer.current = null;
      const snapshot = current.current;
      if (
        snapshot.generation !== generation ||
        snapshot.identity !== scheduledIdentity
      )
        return;
      void load(snapshot, null);
    }, 150);
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [state.generation, state.needsFetch, load]);

  const reload = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    reloadedGeneration.current = current.current.generation;
    appended.current = null;
    void load(current.current, null);
  }, [load]);

  const { generation, cursor } = state;
  const loadMore = useCallback(() => {
    const snapshot = current.current;
    if (
      snapshot.generation !== generation ||
      snapshot.cursor !== cursor ||
      cursor === null
    )
      return;
    if (snapshot.loading || activeRequest.current?.generation === generation)
      return;
    if (
      appended.current?.generation === generation &&
      appended.current.cursor === cursor
    )
      return;
    appended.current = { generation, cursor };
    void load(snapshot, cursor);
  }, [cursor, generation, load]);

  return {
    query: state.query,
    setQuery,
    clear,
    items: state.items,
    cursor: state.cursor,
    error: state.error,
    loading: state.loading,
    reload,
    loadMore,
  };
}
