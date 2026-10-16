<!-- enforcer-rescore -->

## Enforcer offline rescore (judge `claude-opus-5`)

Re-matched the stored findings from a prior run against the ledger with the current judge — no reviews re-run. `orig` is what that run recorded; `rescored` is the same findings matched by this judge. A gap is matcher drift, not a capability change.

| arm           | broken caught       | weighted recall | precision | trap-FPs |
| ------------- | ------------------- | --------------- | --------- | -------- |
| `boop-posted` | 0 of 0 → **0 of 8** | 100% → **0%**   | 100%      | 0 → 0    |
