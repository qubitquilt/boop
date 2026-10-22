// Serialized read-modify-write for the status comment.
//
// The checklist, the hidden workflow-state marker, and the failure
// block all edit the SAME comment body with getComment →
// updateComment. They used to fire independently, so two writers
// could read the same body and the later PATCH overwrote the
// earlier one. That is how a finished run showed "Post inline
// findings" unchecked beside a checked summary (PR #678).
//
// Every writer goes through this one promise chain, keyed by the
// comment id. A failed write never blocks the next one; the chain
// is a sequencing tool, not an error surface.

const queues = new Map<string, Promise<void>>();

export function withCommentWrite<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = queues.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, tail);
  void tail.finally(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

export function statusCommentKey(commentId: number | null | undefined): string {
  return `status:${commentId ?? "none"}`;
}
