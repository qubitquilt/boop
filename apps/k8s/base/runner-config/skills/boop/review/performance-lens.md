---
name: performance-lens
description: Flags algorithmic cost the PR sizes — per-item queries in loops over their own result (N+1), unbounded caches and buffers, blocking calls in async or request paths, and repeated work the diff could hoist.
effort: 2
bucket: correctness
question_kind: performance
version: "1.0"
---

# Performance Lens

Flag cost only when the diff makes it computable: the changed code
iterates over data whose size the PR itself determines, and the work per
item is a query, a remote call, or an allocation the run must hold. A
performance finding needs a mechanism and a growth curve — "this could
be slow" is not one.

## Checklist

- **Per-item lookups in a loop (N+1).** A query, fetch, or RPC inside a
  loop where the loop iterates the result set of the query it came from.
  Name the outer set and the per-item call: the cost is their product.
  The usual fix is one batched query keyed on the collected ids
  (`WHERE id = ANY(...)`, `IN (...)`), not a faster per-item call.
- **Per-item lookups in a loop generally.** Even when the loop bound
  comes from a request or a config list, a per-item backend call is
  `O(N)` round trips. Flag it when the diff makes `N` user- or
  data-sized.
- **Unbounded growth.** Caches, maps, buffers, queues, or result sets
  that accumulate with every run or request and are never evicted,
  capped, or closed. A cache without a bound is a leak with a nice name.
- **Blocking work in async or request contexts.** Synchronous file or
  network I/O, a blocking-client call, or a CPU-heavy loop inside an
  async function or a request handler where the async form could be
  awaited. This stalls the event loop or the handler, not one task.
- **Repeated work the diff could hoist.** A lookup, parse, or
  serialization inside a loop that is invariant across iterations.
  Compute it once before the loop.

## Scope discipline

- Only flag cost on data the PR sizes. A loop over a fixed three-element
  enum is not a finding; a loop over the rows a query returned is.
- Require a mechanism: name the outer set, the per-item operation, and
  why the product is large. If the diff shows a constant bound, it is
  not a finding.
- Do not flag micro-optimizations (string concatenation, `map` vs
  `forEach`) without algorithmic evidence. Complexity for its own sake
  is `complexity-hotspots`'s job; this lens is about cost that grows.
- Missing batching in a new path is Blocking when the size is
  user-driven and the round-trip count is the defect. It is Follow-up
  when the path is rare or the set is small today but can grow.

## Non-issues

- "Checked the loop over `<constant>` in `<file>` — fixed three-element
  enum, no per-item call. Not flagging."
- "The new cache in `<file>` sets a max size and an eviction callback.
  Bounded, not flagging."
