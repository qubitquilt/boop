# BOOP-230: k8s — PriorityClass definitions ✓ landed

## Status

Landed as `b46a4cf` (squashed into PR #231, BOOP-220..231).
File: `apps/k8s/base/priority-class.yaml`. The receiver-side
jobbuilder wiring lives in `apps/receiver/internal/webhook/
jobbuilder.go` and reads `tenant.priority_class` with the
`boop-low` default-on-NULL fallback the ticket called for.

## Goal

Three `PriorityClass` resources: `boop-low` (value -10),
`boop-medium` (value 0), `boop-high` (value 100). The
receiver reads the tenant's `priority_class` column
(BOOP-210) and sets the Job's `spec.priorityClassName`
accordingly.

## Sub-tickets

- 230a: add `apps/k8s/base/priority-class.yaml` with the
  three classes. Set `globalDefault: false` on all three
  so non-Boop pods keep the default priority. Document the
  numeric values in the file's header comment so future
  contributors understand the trade-off (lower = evicted
  first under node pressure).
- 230b: wire `priorityClassName` into the Job template in
  `apps/receiver/internal/webhook/jobbuilder.go`. Read from
  `tenant.priority_class` (defaulted to `boop-low` if the
  column is NULL — the schema default already covers it but
  the Job builder should not assume the value is present).

## Files

- `apps/k8s/base/priority-class.yaml` (new)
- `apps/k8s/base/kustomization.yaml` (add the new file)
- `apps/receiver/internal/webhook/jobbuilder.go`

## Exit criterion

`kubectl get priorityclass` lists the three new classes
with `globalDefault: false`. A Solo tenant's Job template
has `priorityClassName: boop-low`. A Power Solo tenant's
Job template has `priorityClassName: boop-medium`. Under
simulated node pressure (cordon a node, force pod
eviction), the Solo Job is evicted first; the Power Solo
Job continues.

## Depends on

- BOOP-216

## Stack slot

15.

## Note

PriorityClass `globalDefault: true` is intentionally NOT
set on any of the three Boop classes. The cluster's
default PriorityClass (if any) remains the global default,
so unrelated workloads are unaffected.

The numeric values (-10 / 0 / 100) leave headroom for both
lower-priority workloads (system pods, which usually have
higher numbers) and for future Boop tiers (Enterprise may
need a higher band). A future ticket can add
`boop-enterprise` (value 1000) when the BOOP-260 pricing
ladder adds an enterprise tier.

This ticket owns the PriorityClass resource AND the
Job-template wiring. BOOP-231 (tier enforcement) consumes
the result — it reads `tenant.priority_class` and applies
the daily-cap logic. Sequencing note: BOOP-230 must land
before BOOP-231 because the Job template's
`priorityClassName` reference resolves at the API server;
if the referenced PriorityClass does not exist, the
K8s API server rejects the Job with
`InvalidPriorityClass`. BOOP-231 does not need BOOP-222
(it has no artifact dep); the only real dep is BOOP-216
(tenant foundation) plus the PriorityClass resource
itself.