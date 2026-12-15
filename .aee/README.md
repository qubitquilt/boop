# The agent effectiveness artifacts

AEE measures how much of this repository an AI agent can correctly
understand, how fast, and where it trips. It scans the documentation, the
code and the configuration, and reports a readiness score, a gated readiness
level, and the specific lines of guidance that make an agent fail.

The artifacts in this directory are the measurements. They are committed so
that a change can be compared against the state the repository was in, and
so that a reader does not have to run the tool to know where the repository
stands.

| File                     | What it holds                                                                                                           |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `report.md`              | The scorecard as a person reads it: the verdict, the blocking list, the evidence.                                       |
| `scorecard.json`         | The same measurement in machine-readable form, schema `aee-report/v1`.                                                  |
| `baseline.json`          | The score this repository scored when the baseline was written, schema `aee-baseline/v1`. The CI gate diffs against it. |
| `claims.md`              | The documented defaults and what the code says beside them.                                                             |
| `decisions.json`         | Which configuration variables the code cannot run without, schema `aee-decisions/v1`.                                   |
| `decision-report.md`     | The same, as a table, with the files that read each variable.                                                           |
| `decision-evaluation.md` | The decision model against the deterministic baseline, and which one answered.                                          |

## The score is a statement about the documentation

The score says what an agent can understand from this repository as it is
documented. It does not say what an agent does with it: the comprehension
pillar is not measured here, and the report names it under "Not measured".

The numbers carry their provenance. The thresholds in the report come from
the measured distribution across eighteen repositories, the `Calibration`
section lists the calibration set and prior weights, and the `Decision tier`
section names the model that answered.

## Reading the current state

`report.md` is the file to read. It opens with the score and the level, then
names what blocks the next level, then shows the evidence.

At the time of writing, the repository is at **Level 3 (Actionable)**, with a
static score of 87 and a score of 82 once the decision tier is merged in.
The difference is one check: the decision tier names the configuration
variables the code cannot run without and that no document covers, and the
report says which ones they are.

Four load-bearing documents are unreachable from the entry documents, and
that is what stands between the repository and Level 4.

## Regenerating the artifacts

The tool is `qubitquilt/agent-effectiveness-evaluator`. The static tier and
the claims tier need nothing but the repository path:

```sh
git clone https://github.com/qubitquilt/agent-effectiveness-evaluator
cd agent-effectiveness-evaluator
pnpm install --frozen-lockfile --ignore-scripts
pnpm build

BOOP=../boop
node packages/cli/dist/index.js scan "$BOOP" \
  --json "$BOOP/.aee/scorecard.json" --md "$BOOP/.aee/report.md"
node packages/cli/dist/index.js claims "$BOOP" --out "$BOOP/.aee/claims.md"
node packages/cli/dist/index.js baseline "$BOOP" --out "$BOOP/.aee/baseline.json"
```

The decision tier needs an OpenRouter credential and answers with a model.
The credential comes from `OPENROUTER_API_KEY`, or from the OpenCode auth
store when that variable is not set:

```sh
AEE_DECISIONS_OUT="$BOOP/.aee/decisions.json" \
  AEE_DECISIONS_MD="$BOOP/.aee/decision-report.md" \
  evals/decisions/decide.sh "$BOOP"
```

Then merge it into the scorecard:

```sh
node packages/cli/dist/index.js scan "$BOOP" \
  --decisions "$BOOP/.aee/decisions.json" \
  --json "$BOOP/.aee/scorecard.json" --md "$BOOP/.aee/report.md"
```

Refresh the baseline in the same commit as the artifacts, because the CI
gate compares against it and a stale baseline fails every pull request.

## The gate

`.github/workflows/aee-gate.yaml` runs the tool and delegates the comparison
to `.github/scripts/aee-gate-check.sh` (contract-tested by
`.github/scripts/test-aee-gate-check.sh`). On pull requests it compares
against the base branch's `.aee/baseline.json` unless the pinned tool commit
changed, so a pull request cannot lower its own baseline to hide a regression.

`aee diff` emits JSON with `{ repo, previousScore, score, delta, level: { previous, current }, pillarDeltas, newBlockers }`, where `newBlockers` is a
string array of check IDs blocking readiness that were not present in the
baseline. The gate fails when `delta < 0`, when `newBlockers` is non-empty,
or when `aee diff` fails to emit a valid report. Failing runs still upload
the fresh scorecard and diff as the `aee-report` workflow artifact.

The gate is static on purpose. `aee diff` compares a static scan against a
static baseline, so the two sides of the comparison are the same
measurement. The decision tier is written by hand and read by the scorecard,
because it needs a credential and a model, and a gate that needs a model is
a gate that does not run on every pull request.

## The artifacts are not measured

The scanner skips this directory. A repository that commits its own
scorecard must not be measured against that scorecard, or the tool measures
its own output and the score never settles.
