// Local usage totals.
//
// The production runner posts three telemetry groups in one batch:
// expert lenses, decision calls, and one synthetic orchestrator row that
// covers walkthrough, classification, narration, and reflection. The
// local final summary must sum the same three groups.

import type { LensTelemetry } from "../types.ts";

export type UsageTotals = {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
};

export function summarizeUsage(groups: {
  lens?: readonly LensTelemetry[];
  decisions?: readonly LensTelemetry[];
  orchestrator?: LensTelemetry | null;
}): UsageTotals {
  const rows = [
    ...(groups.lens || []),
    ...(groups.decisions || []),
    ...(groups.orchestrator ? [groups.orchestrator] : []),
  ];
  return rows.reduce<UsageTotals>(
    (totals, row) => ({
      costUsd: totals.costUsd + (row.costUsd || 0),
      inputTokens: totals.inputTokens + (row.inputTokens || 0),
      outputTokens: totals.outputTokens + (row.outputTokens || 0),
    }),
    { costUsd: 0, inputTokens: 0, outputTokens: 0 },
  );
}

// The run log's own view of spend: every "completion" line carries one
// model call's tokens and cost. The artifact compares this with the
// ledger so a call that no ledger row covers is named, not hidden.
export function sumRunLogUsage(
  lines: readonly string[],
): UsageTotals & { calls: number } {
  const totals = { calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 };
  for (const line of lines) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (row.msg !== "completion" || row.stage !== "opencode") continue;
    totals.calls += 1;
    totals.costUsd += Number(row.costUsd) || 0;
    totals.inputTokens += Number(row.inputTokens) || 0;
    totals.outputTokens += Number(row.outputTokens) || 0;
  }
  return totals;
}
