// BOOP-573 (#1083): unit and orchestration tests for the coding runner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../index.ts";
import {
  CodingValidationError,
  codingPushRefspec,
  detectRepoTestCommand,
  loadCodingInputFromEnv,
  runCodingWorkflow,
  validateCodingBranch,
  type CodingDeps,
  type CodingInput,
} from "./coding.ts";
import type { CallResult, FetchLike } from "../types.ts";

const CTX = {
  dashboardUrl: "http://receiver.local",
  dashboardToken: "tok-coding",
  jobName: "boop-coding-acme-boop-1",
};

function baseInput(overrides: Partial<CodingInput> = {}): CodingInput {
  return {
    planItem: {
      id: "item-1",
      plan_id: "plan-1",
      ticket_id: "tkt-1",
      title: "Add callback state check",
      branch: "boop/plan-callback",
      scope: "Verify the state parameter in the OAuth callback.",
      definition_of_done: "Unit tests cover valid and mismatched state.",
    },
    owner: "acme",
    repo: "boop",
    defaultBranch: "main",
    protectedBranches: ["release"],
    repoDir: "/work/repo",
    testCommand: "make test",
    ...overrides,
  };
}

function makeDeps(
  responder: (url: string, body?: string) => { status: number; body?: string } = () => ({
    status: 200,
    body: "{}",
  }),
) {
  const calls: Array<{ url: string; body?: string }> = [];
  const logs: Array<{ stage: string; msg: string }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url: String(url), body });
    const res = responder(String(url), body);
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      text: async () => res.body ?? "",
      json: async () => (res.body ? JSON.parse(res.body) : {}),
    };
  };
  const deps: CodingDeps = {
    fetchImpl,
    log: (stage, msg) => logs.push({ stage, msg }),
    errlog: (stage, msg) => logs.push({ stage, msg }),
  };
  const codingResult = () =>
    calls.filter((c) => c.url.includes("/coding-result")).map((c) => JSON.parse(c.body ?? "{}"));
  return { calls, logs, deps, codingResult };
}

test("validateCodingBranch refuses default, protected, empty, and unsafe branches", () => {
  const opts = { defaultBranch: "main", protectedBranches: ["release"] };
  assert.deepEqual(validateCodingBranch("boop/plan-callback", opts), { ok: true });
  assert.equal(validateCodingBranch("main", opts).ok, false);
  assert.equal(validateCodingBranch("release", opts).ok, false);
  assert.equal(validateCodingBranch("", opts).ok, false);
  assert.equal(validateCodingBranch("-evil", opts).ok, false);
  assert.equal(validateCodingBranch("../escape", opts).ok, false);
  assert.equal(validateCodingBranch("has space", opts).ok, false);
  assert.equal(codingPushRefspec("boop/plan-callback", opts), "HEAD:refs/heads/boop/plan-callback");
  assert.throws(() => codingPushRefspec("main", opts), CodingValidationError);
});

test("coding workflow writes, gates on repo tests, pushes only the declared branch, and opens the PR on the default branch", async () => {
  const { deps, codingResult } = makeDeps();
  const pushed: string[] = [];
  const prRequests: Array<Record<string, string>> = [];
  const result = await runCodingWorkflow(baseInput(), CTX, deps, {
    writeChange: async () => ({ costUsd: 1.5 }),
    runRepoTests: async (_repoDir, command) => {
      assert.equal(command, "make test");
      return { exitCode: 0, output: "ok" };
    },
    pushBranch: async (_repoDir, branch) => {
      pushed.push(branch);
    },
    createPullRequest: async (req) => {
      prRequests.push(req);
      return { number: 9, url: "https://github.com/acme/boop/pull/9" };
    },
  });
  assert.equal(result.testsPassed, true);
  assert.equal(result.pushed, true);
  assert.equal(result.prNumber, 9);
  assert.equal(result.costUsd, 1.5);
  assert.equal(result.resultPosted, true);
  assert.deepEqual(pushed, ["boop/plan-callback"]);
  assert.equal(prRequests.length, 1);
  assert.equal(prRequests[0]!.head, "boop/plan-callback");
  assert.equal(prRequests[0]!.base, "main");
  assert.deepEqual(
    result.stages.map((s) => s.id),
    ["freeze-plan-item", "write-change", "run-tests", "ship-pr"],
  );
  assert.ok(result.stages.every((s) => s.status === "passed"));
  const posted = codingResult();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].plan_id, "plan-1");
  assert.equal(posted[0].plan_item_id, "item-1");
  assert.equal(posted[0].pr_number, 9);
  assert.equal(posted[0].cost_usd, 1.5);
});

test("failing repo tests are a hard gate: nothing pushes, no PR opens, cost still recorded", async () => {
  const { deps, codingResult } = makeDeps();
  let pushed = false;
  let prOpened = false;
  const result = await runCodingWorkflow(baseInput(), CTX, deps, {
    writeChange: async () => ({ costUsd: 0.75 }),
    runRepoTests: async () => ({ exitCode: 1, output: "FAIL" }),
    pushBranch: async () => {
      pushed = true;
    },
    createPullRequest: async () => {
      prOpened = true;
      return { number: 1, url: "https://example.invalid/pr/1" };
    },
  });
  assert.equal(result.testsPassed, false);
  assert.equal(result.pushed, false);
  assert.equal(pushed, false);
  assert.equal(prOpened, false);
  assert.equal(result.stages.at(-1)?.id, "run-tests");
  assert.equal(result.stages.at(-1)?.status, "failed");
  const posted = codingResult();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].cost_usd, 0.75);
  assert.equal(posted[0].pr_number, undefined);
});

test("freeze refuses the default branch before the writer spends anything", async () => {
  const { deps } = makeDeps();
  let written = false;
  await assert.rejects(
    runCodingWorkflow(
      baseInput({
        planItem: { ...baseInput().planItem, branch: "main" },
      }),
      CTX,
      deps,
      {
        writeChange: async () => {
          written = true;
          return {};
        },
      },
    ),
    (err: unknown) => err instanceof CodingValidationError && err.code === "branch_refused",
  );
  assert.equal(written, false);
});

test("no detectable test command fails the gate and ships nothing", async () => {
  const { deps } = makeDeps();
  deps.fs = {
    readFile: async () => {
      throw new Error("missing");
    },
  };
  let pushed = false;
  const result = await runCodingWorkflow(baseInput({ testCommand: undefined }), CTX, deps, {
    writeChange: async () => ({ costUsd: 0.25 }),
    pushBranch: async () => {
      pushed = true;
    },
  });
  assert.equal(result.testsPassed, false);
  assert.equal(result.testCommand, null);
  assert.equal(pushed, false);
  assert.match(result.stages.at(-1)?.detail ?? "", /hard gate/);
});

test("writer failure records the failed stage and ships nothing", async () => {
  const { deps } = makeDeps();
  let tested = false;
  const result = await runCodingWorkflow(baseInput(), CTX, deps, {
    writeChange: async () => {
      throw new Error("model unavailable");
    },
    runRepoTests: async () => {
      tested = true;
      return { exitCode: 0, output: "" };
    },
  });
  assert.equal(tested, false);
  assert.equal(result.pushed, false);
  assert.equal(result.stages.at(-1)?.id, "write-change");
  assert.equal(result.stages.at(-1)?.status, "failed");
});

test("default writer sends the plan item scope and definition of done to the model and prices the call", async () => {
  const { deps } = makeDeps();
  const prompts: string[] = [];
  deps.paths = { repoDir: "/work/repo" };
  deps.execFile = async () => ({ stdout: "" });
  deps.fs = {
    readFile: async () => {
      throw new Error("missing");
    },
  };
  deps.env = { OPENROUTER_MODEL: "openrouter/test-model" };
  deps.callModel = async (prompt) => {
    prompts.push(prompt);
    return {
      text: "done",
      usage: { cost: 2.25 },
      model: "test-model",
      durationMs: 1,
      stepCount: 1,
    } as unknown as CallResult;
  };
  const result = await runCodingWorkflow(baseInput(), CTX, deps, {
    runRepoTests: async () => ({ exitCode: 0, output: "ok" }),
    pushBranch: async () => {},
    createPullRequest: async () => ({ number: 3, url: "https://example.invalid/pr/3" }),
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /Verify the state parameter/);
  assert.match(prompts[0]!, /Unit tests cover valid and mismatched state/);
  assert.equal(result.costUsd, 2.25);
  assert.equal(result.pushed, true);
});

test("detectRepoTestCommand prefers a Makefile test target, then npm, then go", async () => {
  const fsWith = (files: Record<string, string>) => ({
    readFile: async (path: string) => {
      const hit = files[path];
      if (hit === undefined) throw new Error("missing");
      return hit;
    },
  });
  assert.equal(
    await detectRepoTestCommand("/r", fsWith({ "/r/Makefile": "test:\n\tgo test ./...\n" })),
    "make test",
  );
  assert.equal(
    await detectRepoTestCommand(
      "/r",
      fsWith({ "/r/package.json": JSON.stringify({ scripts: { test: "vitest" } }) }),
    ),
    "npm test",
  );
  assert.equal(await detectRepoTestCommand("/r", fsWith({ "/r/go.mod": "module x\n" })), "go test ./...");
  assert.equal(await detectRepoTestCommand("/r", fsWith({})), null);
});

test("detectRepoTestCommand precedence holds when several candidates are present (#1083 review F3)", async () => {
  const fsWith = (files: Record<string, string>) => ({
    readFile: async (path: string) => {
      const hit = files[path];
      if (hit === undefined) throw new Error("missing");
      return hit;
    },
  });
  const pkg = JSON.stringify({ scripts: { test: "vitest" } });
  // All three present: the Makefile test target wins.
  assert.equal(
    await detectRepoTestCommand(
      "/r",
      fsWith({ "/r/Makefile": "test:\n\tmake unit\n", "/r/package.json": pkg, "/r/go.mod": "module x\n" }),
    ),
    "make test",
  );
  // Makefile without a test target + package.json + go.mod: npm wins.
  assert.equal(
    await detectRepoTestCommand(
      "/r",
      fsWith({ "/r/Makefile": "build:\n\ttrue\n", "/r/package.json": pkg, "/r/go.mod": "module x\n" }),
    ),
    "npm test",
  );
  // package.json without a test script + go.mod: go wins.
  assert.equal(
    await detectRepoTestCommand(
      "/r",
      fsWith({ "/r/package.json": JSON.stringify({ scripts: { build: "tsc" } }), "/r/go.mod": "module x\n" }),
    ),
    "go test ./...",
  );
});

test("detectRepoTestCommand matches only a line-start Makefile test target (#784)", async () => {
  const fsWithMakefile = (makefile: string) => ({
    readFile: async (path: string) => {
      if (path === "/r/Makefile") return makefile;
      throw new Error("missing");
    },
  });
  // Trailing slashes on repoDir are stripped before reading the Makefile.
  const dir = "/r///";
  assert.equal(
    await detectRepoTestCommand(dir, fsWithMakefile("build:\n\ttrue\ntest  :\n\tmake unit\n")),
    "make test",
  );
  assert.equal(
    await detectRepoTestCommand(dir, fsWithMakefile("test:\n\tmake unit\n")),
    "make test",
  );
  // Indented or prefixed lines are not Make targets.
  assert.equal(
    await detectRepoTestCommand(dir, fsWithMakefile("  test:\ncheck-test:\n\ttrue\n")),
    null,
  );
  // Variable assignments (test := ...) are not Make targets.
  assert.equal(
    await detectRepoTestCommand(dir, fsWithMakefile("test := $(or $(call 1),$(call 2))\n")),
    null,
  );
  assert.equal(
    await detectRepoTestCommand(dir, fsWithMakefile("test ::= value\n")),
    null,
  );
  assert.equal(
    await detectRepoTestCommand(dir, fsWithMakefile("test :::= value\n")),
    null,
  );
  assert.equal(
    await detectRepoTestCommand(dir, fsWithMakefile("test::\n\tgo test ./...\n")),
    "make test",
  );
  assert.equal(
    await detectRepoTestCommand(
      dir,
      fsWithMakefile("test  := something\ntest:\n\tgo test ./...\n"),
    ),
    "make test",
  );
});

test("loadCodingInputFromEnv parses the plan item JSON, default branch, and protected branches", () => {
  const input = loadCodingInputFromEnv({
    BOOP_CODING_PLAN_ITEM_JSON: JSON.stringify(baseInput().planItem),
    BOOP_REPO_OWNER: "acme",
    BOOP_REPO_NAME: "boop",
    BOOP_DEFAULT_BRANCH: "main",
    BOOP_PROTECTED_BRANCHES: "release, stable",
    BOOP_REPO_DIR: "/work/repo",
    BOOP_CODING_TEST_COMMAND: "make test",
  });
  assert.equal(input.planItem.id, "item-1");
  assert.equal(input.planItem.branch, "boop/plan-callback");
  assert.equal(input.defaultBranch, "main");
  assert.deepEqual(input.protectedBranches, ["release", "stable"]);
  assert.equal(input.testCommand, "make test");
});

test("runner entrypoint routes BOOP_PROFILE=coding and the freeze guard refuses the default branch", async () => {
  const fetchImpl: FetchLike = async () => ({
    ok: true,
    status: 200,
    text: async () => "{}",
    json: async () => ({}),
  });
  const item = { ...baseInput().planItem, branch: "main" };
  await assert.rejects(
    run(
      {
        BOOP_PROFILE: "coding",
        BOOP_CODING_PLAN_ITEM_JSON: JSON.stringify(item),
        BOOP_REPO_OWNER: "acme",
        BOOP_REPO_NAME: "boop",
        BOOP_DEFAULT_BRANCH: "main",
        BOOP_DASHBOARD_URL: "http://receiver.local",
        BOOP_DASHBOARD_TOKEN: "tok-coding-env",
        BOOP_JOB_NAME: "boop-coding-acme-boop-2",
      },
      { fetchImpl, logWriter: () => {} },
    ),
    /default branch/,
  );
});
