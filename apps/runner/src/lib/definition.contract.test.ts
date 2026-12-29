// The definition contract test (BOOP-535).
//
// A workflow definition is a YAML document two programs read. This
// test is the contract: it validates every definition in the
// repository against the schema, so a malformed definition fails here
// rather than in a Job.
//
// It also pins what the two sides agree on, and proves the split: the
// receiver reads the workflow-level fields, the runner reads the
// stage-level ones, and each side ignores the other's.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import {
  criterionThreshold,
  definitionDigest,
  digestMatches,
  readStageFields,
} from "./definition.ts";
import { validateDefinition } from "./definition.schema.ts";
import {
  CRITERION_THRESHOLD_CEILING,
  CRITERION_THRESHOLD_FLOOR,
  DEFAULT_CRITERION_THRESHOLD,
} from "./decisions/policy.ts";
import { compareCodeUnit } from "./strings.ts";

/**
 * The repository root.
 *
 * The path is resolved from this file rather than from the working
 * directory, so the test reads the same definitions whether it runs
 * from `apps/runner` (the Makefile) or from the repository root (the
 * CI's runner command).
 */
const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** Where the definitions live. */
const WORKFLOWS_DIR = path.join(REPO_ROOT, "workflows");

/**
 * The readers' shared corpus.
 *
 * The receiver's reader and the runner's schema are two readers of one
 * document, and this file is the corpus both are held to. The
 * receiver's reader test reads it too, so a rule one side reads
 * differently fails the other side's test.
 */
const READERS_CORPUS = path.join(
  WORKFLOWS_DIR,
  "fixtures",
  "readers.yaml",
);

/** One case of the shared corpus. */
type CorpusCase = {
  name: string;
  expect: "accept" | "reject";
  document: string;
};

/** The shared corpus, as the file holds it. */
type Corpus = {
  workflow_fields: CorpusCase[];
  runner_fields: CorpusCase[];
};

/** The corpus, read. */
function readCorpus(): Corpus {
  return parseYaml(readFileSync(READERS_CORPUS, "utf8")) as Corpus;
}

/**
 * The digest of the reference definition.
 *
 * It is pinned so an accidental edit to the file shows up in review as
 * a changed line in this test. A deliberate edit changes the pin in
 * the same commit, which is the point: the edit is visible, not
 * silent.
 */
const REFERENCE_DIGEST =
  "92b79b9d0c017eddfa38e1538ebfa8b2d7d96baa83ca87ab61e56ee5c1d4849c";

/**
 * The digest both sides pin.
 *
 * The receiver computes the digest in Go and the runner verifies it
 * here, so the two implementations are pinned to the same expected
 * value for the same bytes. A change to either one that moves the
 * digest breaks a test on the other side.
 */
const SHARED_DIGEST =
  "f5c8c16248d27f5c20ffe42213208e7f35d35541e1c35e6bb0f785f5ae7ee2df";

/** Every YAML document under a directory, sorted. */
function definitionFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // The fixtures directory holds the readers' shared corpus, not
      // definitions: its documents are deliberately malformed.
      if (entry.name === "fixtures") continue;
      found.push(...definitionFiles(full));
    } else if (/\.ya?ml$/.test(entry.name)) {
      found.push(full);
    }
  }
  return found.sort(compareCodeUnit);
}

test("every definition in the repository passes the contract", () => {
  const files = definitionFiles(WORKFLOWS_DIR);
  // A contract test that validates nothing is not a contract. The
  // reference definition is the floor.
  assert.ok(
    files.length > 0,
    `no definition found under ${WORKFLOWS_DIR}: the schema would ship untested`,
  );
  for (const file of files) {
    const problems = validateDefinition(
      parseYaml(readFileSync(file, "utf8")),
      path.basename(file),
    );
    assert.deepEqual(
      problems,
      [],
      `${path.relative(REPO_ROOT, file)} does not satisfy the schema: ${problems
        .map((problem) => `${problem.path}: ${problem.message}`)
        .join("; ")}`,
    );
  }
});

test("the shared corpus is the contract both readers are held to", () => {
  const corpus = readCorpus();
  // The corpus is a contract: a test that reads nothing proves
  // nothing.
  assert.ok(corpus.workflow_fields.length > 0, "the corpus has no case");
  for (const testCase of [
    ...corpus.workflow_fields,
    ...corpus.runner_fields,
  ]) {
    const problems = validateDefinition(parseYaml(testCase.document));
    const accepted = problems.length === 0;
    assert.equal(
      accepted,
      testCase.expect === "accept",
      `${testCase.name}: the schema ${
        accepted ? "accepted" : "refused"
      } a definition the corpus says it ${testCase.expect}s`,
    );
  }
});

test("the reference definition's digest is pinned", () => {
  const file = path.join(WORKFLOWS_DIR, "examples", "reference-review.yaml");
  const bytes = readFileSync(file);
  assert.equal(definitionDigest(bytes), REFERENCE_DIGEST);
  // The digest is of the bytes, so it is stable across a re-read and
  // it does not depend on how the YAML was parsed.
  assert.equal(definitionDigest(bytes), definitionDigest(bytes));
});

test("the digest both sides pin is the sha256 of the bytes", () => {
  assert.equal(definitionDigest("workflow: pin\n"), SHARED_DIGEST);
  assert.ok(digestMatches("workflow: pin\n", SHARED_DIGEST));
  assert.ok(!digestMatches("workflow: pin\n", `${SHARED_DIGEST}00`));
  // A missing expectation is not a match: a Job that carries no
  // digest has nothing to verify against.
  assert.ok(!digestMatches("workflow: pin\n", undefined));
  assert.ok(!digestMatches("workflow: pin\n", ""));
});

test("a malformed definition fails the contract", () => {
  const cases: { name: string; document: string; fileName?: string }[] = [
    {
      name: "the entry names a stage that does not exist",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: nowhere
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
stages:
  - id: here
    deliverable: thing
`,
    },
    {
      name: "a stage rewinds to a checkpoint that does not exist",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
checkpoints:
  - frozen
stages:
  - id: here
    deliverable: thing
    rewind_to: missing
`,
    },
    {
      name: "two stages share an id",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
stages:
  - id: here
    deliverable: thing
  - id: here
    deliverable: other
`,
    },
    {
      name: "a criterion's threshold is out of range",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
      threshold: 1.4
stages:
  - id: here
    deliverable: thing
`,
    },
    {
      name: "a choice criterion carries no options",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: choice
      question: q?
stages:
  - id: here
    deliverable: thing
`,
    },
    {
      name: "a criterion's threshold is below the floor",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
      threshold: 0.1
stages:
  - id: here
    deliverable: thing
`,
    },
    {
      name: "a criterion's threshold is above the ceiling",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
      threshold: 0.99
stages:
  - id: here
    deliverable: thing
`,
    },
    {
      name: "the workflow's threshold is below the floor",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  threshold: 0.2
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
stages:
  - id: here
    deliverable: thing
`,
    },
    {
      name: "two criteria judge the same dimension",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
    - dimension: code-correctness
      primitive: noul
      question: q?
stages:
  - id: here
    deliverable: thing
`,
    },
    {
      name: "a criterion judges a dimension the platform does not own",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: not-a-platform-dimension
      primitive: noul
      question: q?
stages:
  - id: here
    deliverable: thing
`,
    },
    {
      name: "a stage dispatches a child the workflow does not declare",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
stages:
  - id: here
    deliverable: thing
    dispatch:
      workflow: triage
`,
    },
    {
      name: "the workflow's deadline is missing",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
stages:
  - id: here
    deliverable: thing
`,
    },
    {
      name: "the workflow's deadline is not a duration",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: seven days
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
stages:
  - id: here
    deliverable: thing
`,
    },
    {
      name: "a criterion carries a key the schema does not know",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
      threshhold: 0.9
stages:
  - id: here
    deliverable: thing
`,
    },
    {
      name: "the workflow carries a key the schema does not know",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
checkpionts:
  - frozen
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
stages:
  - id: here
    deliverable: thing
`,
    },
    {
      name: "the file is named after another workflow",
      fileName: "elsewhere.yaml",
      document: `
workflow: broken
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
stages:
  - id: here
    deliverable: thing
`,
    },
  ];

  for (const testCase of cases) {
    const problems = validateDefinition(
      parseYaml(testCase.document),
      testCase.fileName,
    );
    assert.ok(
      problems.length > 0,
      `${testCase.name}: the contract accepted a malformed definition`,
    );
  }
});

test("the runner ignores the workflow-level fields", () => {
  // The receiver's fields, one of them malformed. The runner does not
  // read them, so it reads its own fields and runs. The receiver's
  // reader is the one that refuses this document, and the contract
  // test is what catches it before either side sees the file.
  const document = `
workflow: tolerance
version: 1
runner_profile: review
entry: only-stage
deadline:
  unexpected: map
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
stages:
  - id: only-stage
    deliverable: thing
`;
  const fields = readStageFields(document);
  assert.equal(fields.stages.length, 1);
  assert.equal(fields.stages[0]?.id, "only-stage");
  assert.equal(fields.goal?.criteria.length, 1);
});

test("the runner refuses a malformed stage field", () => {
  const document = `
workflow: broken
version: 1
runner_profile: review
entry: only-stage
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
stages:
  - id: only-stage
    deliverable: thing
    retry: not-a-retry-policy
`;
  assert.throws(() => readStageFields(document), /stage fields are invalid/);
});

test("the threshold bounds hold at their edges", () => {
  // The documented tenant range is 0.5 to 0.95. The schema reads the
  // bounds from the runner's threshold table, and this test says the
  // edges are inside them and the next step out is not: a definition
  // with a threshold below the floor or above the ceiling does not
  // parse.
  const document = (threshold: number) => `
workflow: bounded
version: 1
runner_profile: review
entry: here
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
      threshold: ${threshold}
stages:
  - id: here
    deliverable: thing
`;
  assert.deepEqual(
    validateDefinition(parseYaml(document(CRITERION_THRESHOLD_FLOOR))),
    [],
  );
  assert.deepEqual(
    validateDefinition(parseYaml(document(CRITERION_THRESHOLD_CEILING))),
    [],
  );
  assert.ok(
    validateDefinition(parseYaml(document(CRITERION_THRESHOLD_FLOOR - 0.01)))
      .length > 0,
    "a threshold below the floor parsed",
  );
  assert.ok(
    validateDefinition(
      parseYaml(document(CRITERION_THRESHOLD_CEILING + 0.01)),
    ).length > 0,
    "a threshold above the ceiling parsed",
  );
});

test("the runner refuses a criteria list that judges a dimension twice", () => {
  // The dimension is the criterion's identity in the console, so a
  // list that carries one twice is refused at the input boundary and
  // not only in the console's rendering.
  const document = `
workflow: broken
version: 1
runner_profile: review
entry: only-stage
deadline: 72h
goal:
  deliverable: thing
  criteria:
    - dimension: code-correctness
      primitive: noul
      question: q?
    - dimension: code-correctness
      primitive: noul
      question: q?
stages:
  - id: only-stage
    deliverable: thing
`;
  assert.throws(() => readStageFields(document), /stage fields are invalid/);
});

test("a criterion inherits the threshold in order", () => {
  // The criterion's own threshold wins, then the workflow's, then the
  // runner's default of 0.8 — which lives in the threshold table, not
  // in the schema.
  assert.equal(criterionThreshold({ threshold: 0.5 }, 0.9), 0.5);
  assert.equal(criterionThreshold({}, 0.9), 0.9);
  assert.equal(criterionThreshold({}, undefined), 0.8);
  assert.equal(DEFAULT_CRITERION_THRESHOLD, 0.8);
});

test("the triage workflow definition declares its profile, entry, goal, checkpoints, and stages", () => {
  const file = path.join(WORKFLOWS_DIR, "triage.yaml");
  const doc = parseYaml(readFileSync(file, "utf8")) as {
    workflow: string;
    runner_profile: string;
    entry: string;
    deadline: string;
    checkpoints: string[];
    goal: { deliverable: string; criteria: Array<{ dimension: string }> };
    stages: Array<{ id: string }>;
  };
  assert.deepEqual(validateDefinition(doc, "triage.yaml"), []);
  assert.equal(doc.workflow, "triage");
  assert.equal(doc.runner_profile, "triage");
  assert.equal(doc.entry, "issue-intake");
  assert.equal(doc.deadline, "10m");
  assert.equal(doc.goal.deliverable, "triage-verdict");
  assert.ok(doc.goal.criteria.length >= 2);
  assert.ok(doc.checkpoints.includes("frozen-inputs"));
  assert.deepEqual(
    doc.stages.map((s) => s.id),
    ["issue-intake", "confirm-reproduction", "classify-issue", "triage-verdict"],
  );
});

test("the planning workflow definition declares its profile, theme criterion, checkpoints, and stages", () => {
  const file = path.join(WORKFLOWS_DIR, "planning.yaml");
  const doc = parseYaml(readFileSync(file, "utf8")) as {
    workflow: string;
    runner_profile: string;
    entry: string;
    deadline: string;
    checkpoints: string[];
    goal: {
      deliverable: string;
      criteria: Array<{ dimension: string; question: string }>;
    };
    stages: Array<{ id: string }>;
  };
  assert.deepEqual(validateDefinition(doc, "planning.yaml"), []);
  assert.equal(doc.workflow, "planning");
  assert.equal(doc.runner_profile, "planning");
  assert.equal(doc.entry, "freeze-inputs");
  assert.equal(doc.deadline, "15m");
  assert.equal(doc.goal.deliverable, "development-plan");
  assert.ok(doc.goal.criteria.length >= 2);
  assert.ok(
    doc.goal.criteria.some((c) => /every plan item.*theme/i.test(c.question)),
    "expected a goal criterion requiring every plan item to name a theme",
  );
  assert.ok(doc.checkpoints.includes("frozen-inputs"));
  assert.deepEqual(
    doc.stages.map((s) => s.id),
    ["freeze-inputs", "theme-match", "plan-items", "report-plan"],
  );
});
test("the coding-foreman workflow definition declares its profile, enough-context criterion, checkpoints, and stages", () => {
  const file = path.join(WORKFLOWS_DIR, "coding-foreman.yaml");
  const doc = parseYaml(readFileSync(file, "utf8")) as {
    workflow: string;
    runner_profile: string;
    entry: string;
    deadline: string;
    checkpoints: string[];
    dispatch?: Array<{ workflow: string; profile: string }>;
    goal: {
      deliverable: string;
      criteria: Array<{ dimension: string; question: string }>;
    };
    stages: Array<{ id: string }>;
  };
  assert.deepEqual(validateDefinition(doc, "coding-foreman.yaml"), []);
  assert.equal(doc.workflow, "coding-foreman");
  assert.equal(doc.runner_profile, "coding-foreman");
  assert.equal(doc.entry, "confirm-context");
  assert.equal(doc.deadline, "30m");
  assert.equal(doc.goal.deliverable, "merged-plan");
  assert.ok(doc.goal.criteria.length >= 2);
  assert.ok(
    doc.goal.criteria.some((c) =>
      /tenant-approved plan whose every item names a confirmed theme/i.test(
        c.question,
      ),
    ),
    "expected a machine-checkable enough-context goal criterion",
  );
  assert.ok(doc.checkpoints.includes("confirmed-context"));
  assert.deepEqual(doc.dispatch, [
    { workflow: "coding", profile: "coding" },
  ]);
  assert.deepEqual(
    doc.stages.map((s) => s.id),
    [
      "confirm-context",
      "group-and-dispatch",
      "assess-acceptance",
      "merge-or-iterate",
    ],
  );
});

test("the coding workflow definition declares its profile, goal, checkpoints, stage-level rewinds, and stages", () => {
  const file = path.join(WORKFLOWS_DIR, "coding.yaml");
  const doc = parseYaml(readFileSync(file, "utf8")) as {
    workflow: string;
    runner_profile: string;
    entry: string;
    deadline: string;
    checkpoints: string[];
    goal: {
      deliverable: string;
      criteria: Array<{ dimension: string; question: string }>;
    };
    stages: Array<{ id: string; rewind_to?: string }>;
  };
  assert.deepEqual(validateDefinition(doc, "coding.yaml"), []);
  assert.equal(doc.workflow, "coding");
  assert.equal(doc.runner_profile, "coding");
  assert.equal(doc.entry, "freeze-plan-item");
  assert.equal(doc.deadline, "30m");
  assert.equal(doc.goal.deliverable, "pull-request");
  assert.ok(doc.goal.criteria.length >= 2);
  assert.ok(
    doc.goal.criteria.some((c) =>
      /push only to the branch the plan item declares/i.test(c.question),
    ),
    "expected a machine-checkable criterion pinning pushes to the declared branch",
  );
  assert.ok(doc.checkpoints.includes("frozen-plan-item"));
  assert.deepEqual(
    doc.stages.map((s) => s.id),
    ["freeze-plan-item", "write-change", "run-tests", "ship-pr"],
  );
  // `rewind_to` is a stage-level field (#1541): nested inside
  // `retry` it would fail the strict retry schema above, and a
  // target naming no checkpoint fails the checkpoint rule. Pin the
  // four targets so neither regression ships silently.
  assert.deepEqual(
    doc.stages.map((s) => [s.id, s.rewind_to]),
    [
      ["freeze-plan-item", "frozen-plan-item"],
      ["write-change", "frozen-plan-item"],
      ["run-tests", "change-written"],
      ["ship-pr", "tests-passed"],
    ],
  );
});

test("the learning workflow definition declares its profile, entry, goal, checkpoints, and stages", () => {
  const file = path.join(WORKFLOWS_DIR, "learning.yaml");
  const bytes = readFileSync(file, "utf8");
  const doc = parseYaml(bytes) as {
    workflow: string;
    runner_profile: string;
    entry: string;
    deadline: string;
    checkpoints: string[];
    goal: {
      deliverable: string;
      criteria: Array<{ dimension: string; question: string }>;
    };
    stages: Array<{ id: string }>;
  };
  assert.deepEqual(validateDefinition(doc, "learning.yaml"), []);
  assert.equal(doc.workflow, "learning");
  assert.equal(doc.runner_profile, "learning");
  assert.equal(doc.entry, "freeze-commit");
  assert.equal(doc.deadline, "15m");
  assert.equal(doc.goal.deliverable, "knowledge-entry");
  assert.ok(doc.goal.criteria.length >= 2);
  assert.ok(
    doc.goal.criteria.some((c) => /confirmed theme/i.test(c.question)),
    "expected a goal criterion requiring provenance under a confirmed theme",
  );
  assert.ok(
    doc.goal.criteria.some((c) => /attributed/i.test(c.question)),
    "expected a goal criterion requiring attributed impact claims",
  );
  assert.ok(doc.checkpoints.includes("frozen-commit"));
  assert.deepEqual(
    doc.stages.map((s) => s.id),
    [
      "freeze-commit",
      "gather-context",
      "assess-impact",
      "goal-progress",
      "record-knowledge",
    ],
  );
  // The trigger is a push to the base branch. Definitions carry no
  // trigger field (routing is the routing table's job), so the
  // contract pins the trigger where the definition states it: its
  // header names the push trigger and the base-branch filter.
  assert.match(bytes, /push to the repository's base branch/i);
  assert.match(bytes, /learning run per push/i);
});
