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
