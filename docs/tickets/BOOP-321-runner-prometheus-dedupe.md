# BOOP-321: runner — Prometheus export emits one series per label set

## Goal

Make `prometheus-snapshot.txt` valid Prometheus: aggregate
counters by their full label set before emitting. Duplicate
series with identical label sets are rejected/unspecified at
ingest, so today's export silently breaks every scraper that
reads it.

## Background

The 2026-09-17 retro of higharc/canon#5 found the artifact's
`prometheus-snapshot.txt` carrying the telemetry duplication
root-caused in BOOP-319:

```
boop_artifact_cost_usd_total{lens="scenario-walk"} 0.012115
boop_artifact_cost_usd_total{lens="cross-module-coupling"} 0.009000
boop_artifact_cost_usd_total{lens="scenario-walk"} 0.012115
...
```

`scenario-walk` and `cross-module-coupling` each appear twice.
Prometheus's text format defines one time series per metric name +
label set; the second occurrence overwrites or errors depending on
the scraper. Even after BOOP-319 removes the duplication's source,
the exporter must be defensive: telemetry comes from model output
shaping and snapshot merges, and any future dup must degrade to a
summed series, not a broken file.

## Scope

1. `scripts/artifact-writer.ts` prometheus emitter: aggregate
   rows by (metric name, ordered label set) before rendering —
   counters and gauges SUM (a duplicated cost row means the run
   genuinely saw the lens twice; summing matches the operator's
   mental model and the telemetry.json totals).
2. Emit a `boop_artifact_export_deduped_total` counter when a
   collision was collapsed, so the file itself reports the fix
   firing.
3. Test: seed the writer with duplicated lens telemetry (the exact
   canon#5 rows) → one series per lens, value = sum, dedupe
   counter = 2.

## Non-goals

- No change to telemetry.json (it stays a raw rows array;
  consumers that need per-row fidelity keep it).
- No Prometheus push/rendering changes beyond the snapshot file.

## Acceptance

- The canon#5 replay artifact renders
  `boop_artifact_cost_usd_total{lens="scenario-walk"} 0.024230`
  (one series, summed) instead of two 0.012115 rows.
- A clean telemetry array renders byte-identical to today.
