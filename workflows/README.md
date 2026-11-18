# Workflow definitions

A workflow definition is a YAML document that two programs read: the
receiver reads the workflow-level fields, the runner reads the
stage-level fields. This directory holds them, one document per
workflow, named after the workflow's id.

The point of the directory is that adding a workflow is adding data.
The engine is not a new code path: a workflow is a file, and the
schema is what the file has to satisfy.

The decisions behind the shape are in
[ADR-WORKFLOW-B-04](../docs/adrs/ADR-WORKFLOW-B-04-workflow-definitions-routing.2026-11-16.md).
This file is the schema's own README: what a document may contain,
which side reads which field, and what the contract test enforces.

## The layout

```
workflows/
  README.md                  this file
  <id>.yaml                  a workflow definition, named after its id
  examples/                  the schema's reference documents
  fixtures/                  the readers' shared corpus
```

A definition is filed as `workflows/<id>.yaml`, and the `workflow`
field inside it is the same id. The contract test checks the two
agree, so a document cannot be filed under a name that is not its id.

The `examples/` directory holds reference documents: they exercise
every field the schema has, so the schema is held to something real.
They are not workflows the platform runs. The receiver reads a
definition by id out of the mounted directory, and the examples are
not mounted.

The `fixtures/` directory holds the readers' shared corpus
(`fixtures/readers.yaml`): the cases both readers are held to. Its
documents are deliberately malformed, so it is not a definition and
the contract test skips the directory when it walks the definitions.
See [The readers' shared corpus](#the-readers-shared-corpus) below.

## The field split

One file, two readers. Each field belongs to exactly one side, so a
field the other side does not read is a silent no-op rather than a
second engine.

| Field                                | Read by  | What it decides                                        |
| ------------------------------------ | -------- | ------------------------------------------------------ |
| `workflow`                           | receiver | the definition's id                                    |
| `version`                            | receiver | which version of the definition this instance froze on |
| `runner_profile`                     | receiver | the profile the workflow runs under                    |
| `entry`                              | receiver | the stage the run starts at                            |
| `deadline`                           | receiver | how long the workflow may run before it halts          |
| `goal.deliverable`                   | receiver | what the workflow produces                             |
| `dispatch` (the workflow's own list) | receiver | the child workflows this workflow may start            |
| `goal.criteria`                      | runner   | the criteria the run is judged on                      |
| `goal.threshold`                     | runner   | the workflow's default criterion threshold             |
| `stages`                             | runner   | the stage list the runner walks                        |
| `stages[].id`                        | runner   | the stage's name                                       |
| `stages[].mode`                      | runner   | whether the stage is model-driven or deterministic     |
| `stages[].deliverable`               | runner   | what the stage leaves behind                           |
| `stages[].outcome`                   | runner   | the stage's exit criteria                              |
| `stages[].retry`                     | runner   | the stage's retry budget                               |
| `stages[].rewind_to`                 | runner   | the checkpoint a failure rewinds to                    |
| `stages[].dispatch`                  | runner   | the child workflow this stage starts                   |
| `stages[].signal`                    | runner   | what this stage emits to a waiting parent              |

The split is not tidiness. The runner has the decisions client and
judges the work it did, so the runner judges the criteria. The
receiver holds the workflow's position in time: which definition an
instance runs, when it started, how long it may run, and which child
workflows it may start.

The price of the split is that each side ignores the other's fields.
A definition carrying a malformed stage still reads on the receiver's
side, and a definition carrying a malformed workflow-level field still
runs on the runner's side. That is deliberate, and each side has a
test that says so.

The two `dispatch` keys are the one place where the same name appears
at two levels with two readers. The workflow's `dispatch` list is the
receiver's: the set of children the workflow may start. A stage's
`dispatch` is the runner's: which stage starts which child.

## The fields

### Workflow level

| Field            | Type     | Required | Meaning                                     |
| ---------------- | -------- | -------- | ------------------------------------------- |
| `workflow`       | token    | yes      | the definition's id                         |
| `version`        | integer  | yes      | the definition's version (at least 1)       |
| `runner_profile` | token    | yes      | the profile the workflow runs under         |
| `entry`          | token    | yes      | the stage the run starts at                 |
| `deadline`       | duration | yes      | how long the workflow may run               |
| `goal`           | map      | yes      | the deliverable and the criteria            |
| `checkpoints`    | list     | no       | the checkpoints a stage may rewind to       |
| `stages`         | list     | yes      | the stages, in order                        |
| `dispatch`       | list     | no       | the child workflows this workflow may start |

A token is lower-case letters, digits and hyphens, starting with a
letter or a digit. A duration is the shape Go's `time.ParseDuration`
reads: `72h`, `90m`, `1h30m`. A compound duration is one duration
with several components, and the receiver's parser reads it. A
deadline is a budget, so it has to be more than zero.

### The goal

| Field         | Type   | Required | Meaning                                    |
| ------------- | ------ | -------- | ------------------------------------------ |
| `deliverable` | token  | yes      | what the workflow produces                 |
| `threshold`   | number | no       | the workflow's default criterion threshold |
| `criteria`    | list   | yes      | the criteria the run is judged on          |

### A criterion

| Field       | Type   | Required     | Meaning                         |
| ----------- | ------ | ------------ | ------------------------------- |
| `dimension` | token  | yes          | the axis the criterion judges   |
| `primitive` | enum   | yes          | `noul`, `choice` or `score`     |
| `question`  | string | yes          | the question the primitive asks |
| `threshold` | number | no           | this criterion's own threshold  |
| `options`   | map    | for `choice` | the set the answer chooses from |
| `scale`     | list   | for `score`  | the ordered scale, low to high  |

The three primitives are the Decisions API's three question shapes.
They decide what the threshold is compared against: a `noul` answer
carries no confidence field, so its threshold applies to the noul
value itself, while `choice` and `score` gate on their confidence.

### A stage

| Field         | Type  | Required | Meaning                                   |
| ------------- | ----- | -------- | ----------------------------------------- |
| `id`          | token | yes      | the stage's name                          |
| `mode`        | enum  | no       | `agent` (the default) or `mechanical`     |
| `deliverable` | token | yes      | what the stage leaves behind              |
| `outcome`     | list  | no       | the stage's exit criteria                 |
| `retry`       | map   | no       | the stage's retry budget                  |
| `rewind_to`   | token | no       | the checkpoint a failure rewinds to       |
| `dispatch`    | map   | no       | the child workflow this stage starts      |
| `signal`      | map   | no       | what this stage emits to a waiting parent |

A `mechanical` stage runs deterministically, with no model call: the
static-analysis pass and the lint gates are mechanical stages
([ADR-RETRO-C-02](../docs/adrs/ADR-RETRO-C-02-static-stage-mechanical.2026-10-16.md)).
A stage with no `outcome` has no criteria gate, and its own
deterministic check is the gate.

A stage's `retry` carries `attempts` (how many attempts it may spend)
and `backoff` (`none` or `exponential`). Both have runner defaults,
and the schema does not restate them: the defaults belong to the
runner, and a definition that restates them drifts.

A failure rewinds to the checkpoint, not to the stage's start. The
work before the checkpoint is sound, and repeating it is the cost the
checkpoint exists to avoid.

## Thresholds

A criterion's threshold is its own, or the workflow's, or the
runner's default of 0.8, in that order.

The 0.8 lives in the runner's threshold table
(`apps/runner/src/lib/decisions/policy.ts`), not in this schema. A
threshold is a calibration knob, and calibration belongs where an
operator can read it and later tune it against the recorded decision
rows, next to the per-decision bars it sits beside.

## The digest

A definition's digest is the sha256 of its bytes, in hex. It is a
digest of the bytes and not of the parsed document, so it is stable
against anything that does not change the file.

The receiver computes it and passes it to the Job; the runner verifies
the bytes it received against it and refuses to start on a mismatch.
One copy in flight, one digest, both sides verified. The two
implementations (Go in the receiver, TypeScript in the runner) are
pinned to the same expected digest by their tests.

## What the contract test enforces

The contract test
(`apps/runner/src/lib/definition.contract.test.ts`) validates every
document in this directory, so a malformed definition fails the build
rather than a Job. It checks:

- the file is named after the workflow's id;
- the required fields are present and well typed;
- no key the schema does not know is present, so a typo is a failure
  and not a silently inherited threshold;
- the entry names a stage of this workflow;
- every stage's `rewind_to` names a checkpoint this workflow declares;
- the stage ids are unique, and so are the checkpoint ids;
- a stage's `dispatch` names a child the workflow's own dispatch
  entries declare;
- the thresholds are in range.

The test also pins the digest of the reference document, so an
accidental edit to it shows up in review as a changed line in the
test.

## The readers' shared corpus

Two programs read a definition: the receiver's reader reads the
workflow-level fields, and the runner's schema reads the whole
document. The corpus in `fixtures/readers.yaml` is what both are held
to, and both sides' tests read it:

- the cases in `workflow_fields` are the fields both readers read. One
  verdict covers both, so a case the receiver's reader accepts and the
  runner's schema refuses fails the other side's test;
- the cases in `runner_fields` are the fields only the runner reads.
  The receiver's reader does not read them, so it accepts every one
  of them, and the runner's schema refuses them.

The corpus is what keeps the two readers from drifting. It does not
remove the duplication: the contract is still implemented twice, in
two languages. What closes that is one implementation of the contract
(a generated reader, or one side that serves the other's parse), and
the corpus is the test that would prove it.

## Adding a workflow

1. Write `workflows/<id>.yaml`. The `examples/` document is the
   starting point; copy it and change the fields.
2. Run the contract test: `cd apps/runner && node --test
src/lib/definition.contract.test.ts` (the whole suite is `make
test`). A malformed document fails there.
3. Update the pinned digest in the contract test if you changed the
   reference document itself.
4. The workflow runs when something routes to it. Routing is the
   routing table's job, not the definition's.
