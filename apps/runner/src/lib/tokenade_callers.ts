// The caller-visibility rule shared by the structural briefing and the
// `code_search` tool.
//
// The CLI answers callers by NAME. When several definitions share the
// name, the caller list may belong to any of them, so it is withheld.
// A withheld list also means the total is unknown, not zero: a consumer
// that ignores the status must not read "no callers found".

import type { TokenadeCaller, TokenadeRelation } from "./tokenade_index.ts";

export type CallersStatus = "reported" | "ambiguous" | "not-reported" | "no-lookup";

export interface CallerView {
  callers: TokenadeCaller[];
  /** Null when the list is withheld: unknown, not zero. */
  callersTotal: number | null;
  callersStatus: CallersStatus;
}

/**
 * callerView applies the one rule both surfaces use.
 *
 * - `no-lookup`: the symbol lookup did not produce a relation.
 * - `ambiguous`: the name has several definitions; paths are withheld.
 * - `not-reported`: the index returned no caller data.
 * - `reported`: the list and total are safe to show.
 */
export function callerView(rel: TokenadeRelation | null): CallerView {
  if (rel === null) return { callers: [], callersTotal: null, callersStatus: "no-lookup" };
  if (rel.targets.length > 1) return { callers: [], callersTotal: null, callersStatus: "ambiguous" };
  if (!rel.callersKnown) return { callers: [], callersTotal: null, callersStatus: "not-reported" };
  return { callers: rel.callers, callersTotal: rel.callersTotal, callersStatus: "reported" };
}