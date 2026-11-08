import { test } from "bun:test";
import assert from "node:assert/strict";
import { act, StrictMode } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import {
  useCursorFeed,
  type CursorFeed,
  type CursorPage,
} from "@/lib/use-cursor-feed";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Query = { filter: string };
type Page = CursorPage<string>;
type FetchPage = (query: Query, cursor: string | null) => Promise<Page>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function waitForDebounce() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 175));
  });
}

function renderFeed(fetchPage: FetchPage, strict = false) {
  const latest: { state: CursorFeed<string, Query> | null } = { state: null };
  function View({ identity }: { identity: string }) {
    latest.state = useCursorFeed({
      initialItems: [`${identity}:initial`],
      initialCursor: `${identity}:cursor`,
      initialError: "server error",
      initialQuery: { filter: "a" },
      identity,
      queryToKey: (query) => query.filter,
      fetchPage,
      errorFor: (error) => String(error),
    });
    return null;
  }
  const view = (identity: string) =>
    strict ? (
      <StrictMode>
        <View identity={identity} />
      </StrictMode>
    ) : (
      <View identity={identity} />
    );
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(view("tenant-a"));
  });
  return {
    get state() {
      if (!latest.state) throw new Error("feed not rendered");
      return latest.state;
    },
    changeIdentity: (identity: string) =>
      act(() => renderer.update(view(identity))),
    unmount: () => act(() => renderer.unmount()),
  };
}

test("server data and error survive mount and StrictMode effect replay", async () => {
  let calls = 0;
  const feed = renderFeed(async () => {
    calls++;
    return { items: [], nextCursor: null };
  }, true);
  await waitForDebounce();
  assert.equal(calls, 0);
  assert.deepEqual(feed.state.items, ["tenant-a:initial"]);
  assert.equal(feed.state.cursor, "tenant-a:cursor");
  assert.equal(feed.state.error, "server error");
  assert.equal(feed.state.loading, false);
  act(() => feed.state.setQuery({ filter: "b" }));
  await waitForDebounce();
  assert.equal(calls, 1);
  feed.unmount();
});

test("filter changes invalidate the cursor and debounce the first page", async () => {
  const calls: Array<[string, string | null]> = [];
  const feed = renderFeed(async (query, cursor) => {
    calls.push([query.filter, cursor]);
    return {
      items: [`${query.filter}:${cursor ?? "first"}`],
      nextCursor: cursor ? null : "next",
    };
  });
  const staleLoadMore = feed.state.loadMore;
  act(() => feed.state.setQuery({ filter: "b" }));
  assert.equal(feed.state.cursor, null);
  act(() => {
    feed.state.loadMore();
    staleLoadMore();
  });
  assert.deepEqual(calls, []);
  act(() => feed.state.setQuery((query) => ({ filter: query.filter + "c" })));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  assert.deepEqual(calls, []);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 75));
  });
  assert.deepEqual(calls, [["bc", null]]);
  assert.equal(feed.state.cursor, "next");
  await act(async () => {
    feed.state.loadMore();
    await Promise.resolve();
  });
  assert.deepEqual(calls, [
    ["bc", null],
    ["bc", "next"],
  ]);
  assert.deepEqual(feed.state.items, ["bc:first", "bc:next"]);
  act(() => feed.state.clear());
  assert.deepEqual(feed.state.query, { filter: "a" });
  assert.equal(feed.state.cursor, null);
  await waitForDebounce();
  assert.deepEqual(calls.at(-1), ["a", null]);
  feed.unmount();
});

test("late success and failure cannot affect a new query, including A to B to A", async () => {
  const pending = [deferred<Page>(), deferred<Page>(), deferred<Page>()];
  let count = 0;
  const feed = renderFeed(() => pending[count++]!.promise);
  act(() => feed.state.reload());
  assert.equal(feed.state.loading, true);
  act(() => feed.state.setQuery({ filter: "b" }));
  assert.equal(feed.state.loading, false);
  await waitForDebounce();
  act(() => feed.state.setQuery({ filter: "a" }));
  await waitForDebounce();
  assert.equal(count, 3);
  assert.equal(feed.state.loading, true);
  await act(async () => {
    pending[0]!.resolve({ items: ["stale-a"], nextCursor: "old" });
    pending[1]!.reject(new Error("stale-b"));
    await Promise.resolve();
  });
  assert.deepEqual(feed.state.items, ["tenant-a:initial"]);
  assert.equal(feed.state.error, null);
  assert.equal(feed.state.cursor, null);
  assert.equal(feed.state.loading, true);
  await act(async () => {
    pending[2]!.resolve({ items: ["current-a"], nextCursor: "new" });
    await Promise.resolve();
  });
  assert.deepEqual(feed.state.items, ["current-a"]);
  assert.equal(feed.state.cursor, "new");
  assert.equal(feed.state.loading, false);
  feed.unmount();
});

test("a stale failure during the debounce cannot restore an error or loading state", async () => {
  const pending = deferred<Page>();
  const feed = renderFeed(() => pending.promise);
  act(() => feed.state.reload());
  act(() => feed.state.setQuery({ filter: "b" }));
  await act(async () => {
    pending.reject(new Error("old error"));
    await Promise.resolve();
  });
  assert.equal(feed.state.error, null);
  assert.equal(feed.state.loading, false);
  assert.equal(feed.state.cursor, null);
  feed.unmount();
});

test("duplicate append is blocked, failure is retryable, and reload supersedes append", async () => {
  const pending = [deferred<Page>(), deferred<Page>(), deferred<Page>()];
  const calls: Array<string | null> = [];
  const feed = renderFeed((_query, cursor) => {
    calls.push(cursor);
    return pending[calls.length - 1]!.promise;
  });
  const staleLoadMore = feed.state.loadMore;
  act(() => {
    staleLoadMore();
    staleLoadMore();
  });
  assert.deepEqual(calls, ["tenant-a:cursor"]);
  await act(async () => {
    pending[0]!.reject(new Error("failed"));
    await Promise.resolve();
  });
  assert.equal(feed.state.error, "Error: failed");
  act(() => feed.state.loadMore());
  assert.deepEqual(calls, ["tenant-a:cursor", "tenant-a:cursor"]);
  act(() => {
    feed.state.reload();
    feed.state.loadMore();
  });
  assert.deepEqual(calls, ["tenant-a:cursor", "tenant-a:cursor", null]);
  await act(async () => {
    pending[1]!.resolve({ items: ["stale-append"], nextCursor: null });
    await Promise.resolve();
  });
  assert.equal(feed.state.loading, true);
  await act(async () => {
    pending[2]!.resolve({ items: ["fresh"], nextCursor: "new" });
    await Promise.resolve();
  });
  assert.deepEqual(feed.state.items, ["fresh"]);
  assert.equal(feed.state.cursor, "new");
  assert.equal(feed.state.error, null);
  feed.unmount();
});

test("successful append cannot repeat via a captured handler", async () => {
  const pending = deferred<Page>();
  let calls = 0;
  const feed = renderFeed(() => {
    calls++;
    return pending.promise;
  });
  const loadMore = feed.state.loadMore;
  act(() => loadMore());
  await act(async () => {
    pending.resolve({ items: ["second"], nextCursor: "next" });
    await Promise.resolve();
  });
  act(() => loadMore());
  assert.equal(calls, 1);
  assert.deepEqual(feed.state.items, ["tenant-a:initial", "second"]);
  feed.unmount();
});

test("reload cancels a pending debounce", async () => {
  const calls: Array<[string, string | null]> = [];
  const feed = renderFeed(async (query, cursor) => {
    calls.push([query.filter, cursor]);
    return { items: [query.filter], nextCursor: null };
  });
  act(() => feed.state.setQuery({ filter: "b" }));
  await act(async () => {
    feed.state.reload();
    await Promise.resolve();
  });
  await waitForDebounce();
  assert.deepEqual(calls, [["b", null]]);
  feed.unmount();
});

test("tenant changes replace server state and reject old tenant responses", async () => {
  const pending = deferred<Page>();
  const feed = renderFeed(() => pending.promise);
  const staleLoadMore = feed.state.loadMore;
  act(() => feed.state.reload());
  feed.changeIdentity("tenant-b");
  assert.deepEqual(feed.state.items, ["tenant-b:initial"]);
  assert.equal(feed.state.cursor, "tenant-b:cursor");
  assert.equal(feed.state.error, "server error");
  assert.equal(feed.state.loading, false);
  act(() => staleLoadMore());
  await act(async () => {
    pending.resolve({ items: ["tenant-a:late"], nextCursor: "leak" });
    await Promise.resolve();
  });
  assert.deepEqual(feed.state.items, ["tenant-b:initial"]);
  assert.equal(feed.state.cursor, "tenant-b:cursor");
  feed.unmount();
});

test("unmount cancels debounce and ignores pending responses", async () => {
  const pending = deferred<Page>();
  let calls = 0;
  const feed = renderFeed(() => {
    calls++;
    return pending.promise;
  });
  act(() => feed.state.reload());
  act(() => feed.state.setQuery({ filter: "b" }));
  feed.unmount();
  await act(async () => {
    pending.reject(new Error("late"));
    await Promise.resolve();
  });
  await waitForDebounce();
  assert.equal(calls, 1);
});
