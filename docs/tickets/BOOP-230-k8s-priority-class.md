# BOOP-230: k8s — PriorityClass definitions

## Goal

Three `PriorityClass` resources: `boop-low` (-10), `boop-medium`
(0), `boop-high` (100). The receiver reads the tenant's
`priority_class` column (BOOP-210) and sets the Job's
`spec.priorityClassName` accordingly.

## Sub-tickets

- 230a: add `apps/k8s/base/priority-class.yaml` with the three
  classes. Set `globalDefault: false` on all three so non-Boop
  pods keep the default priority. Document the numeric values
  in the file's header comment so future contributors
  understand the trade-off (lower = evicted first under node
  pressure).
- 230b: wire `priorityClassName` into the Job template in
  `apps/receiver/internal/webhook/jobbuilder.go`. Read from
  `tenant.priority_class`. Default to `boop-low` if the column
  is `NULL` (defense in depth — the schema default already
  covers it but the Job builder should not).

## Files

- `apps/k8s/base/priority-class.yaml` (new)
- `apps/k8s/base/kustomization.yaml` (add the new file)
- `apps/receiver/internal/webhook/jobbuilder.go`

## Exit criterion

`kubectl get priorityclass` lists the three new classes. A
Solo tenant's Job template has
`priorityClassName: boop-low`. A Power Solo tenant's Job
template has `priorityClassName: boop-medium`. Under simulated
node pressure (cordon a node, force pod eviction), the Solo
Job is evicted first; the Power Solo Job continues.

## Depends on

- BOOP-222

## Stack slot

15.