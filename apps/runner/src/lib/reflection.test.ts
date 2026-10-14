import { test } from "node:test";
import assert from "node:assert/strict";

import { buildLearningsToc } from "./learnings.ts";
import {
  REFLECTION_MAX_INPUT_LINES,
  REFLECTION_MAX_ROUNDS,
  buildReflectionPrompt,
  runReflection,
} from "./reflection.ts";
import type { CallResult, Ctx, Deps, FsLike } from "../types.ts";

// BOOP-299: the reflection turn. The behavior under test is the
// one the exit criterion names — the turn edits the document in
// place, and a run that changes nothing is reported as unchanged so
// the stage can skip the write.

const FILE = "/tmp/boop299-test/learnings.md";

/** An in-memory fs seam. Enough for the seed, the read-back, and
 *  the tools the turn hands the model. */
function makeFs(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial));
  const fs: FsLike = {
    readFile: async (p: string) => {
      const v = files.get(p);
      if (v === undefined) throw new Error(`ENOENT: ${p}`);
      return v;
    },
    writeFile: async (p: string, body: string) => {
      files.set(p, body);
    },
    unlink: async (p: string) => {
      files.delete(p);
    },
    rm: async (p: string) => {
      files.delete(p);
    },
    mkdir: async () => {},
  };
  return { fs, files };
}

/**
 * The agent SDK wraps every tool in `{ type: "function", function:
 * { name, description, inputSchema, execute } }` — same shape
 * tools.test.ts unwraps. These reach inside `function` so a test
 * can call `.execute(...)` directly.
 */
type ToolFn = { name: string; execute: (args: Record<string, unknown>) => Promise<unknown> };
type ToolWrapper = { function?: ToolFn };

function toolsOf(deps: { tools?: unknown[] }): ToolFn[] {
  return ((deps.tools ?? []) as ToolWrapper[])
    .map((t) => t.function)
    .filter((t): t is ToolFn => Boolean(t));
}

function baseInput(body: string) {
  return {
    summary: "Adds a guard to the webhook handler.",
    findings: [
      {
        id: "f1",
        expert: "correctness",
        severity: "blocking" as const,
        title: "Missing nil check",
        body: "…",
        path: "handler.go",
      },
    ],
    toc: buildLearningsToc(body),
    filePath: FILE,
  };
}

function makeCtx(overrides: Partial<Ctx> = {}): Ctx {
  return { openrouterModel: "test/model", ...overrides } as Ctx;
}

/** Drives the turn: queues one tool call, captures the tools the
 *  turn handed the SDK, then returns a canned result. */
function makeCall(record: { tools?: unknown[]; prompts: string[] }, fn?: () => Promise<never>) {
  return async (prompt: string, deps: { tools?: unknown[] }): Promise<CallResult> => {
    record.prompts.push(prompt);
    record.tools = deps.tools;
    if (fn) await fn();
    return {
      text: "",
      model: "test/model",
      usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 },
    } as unknown as CallResult;
  };
}

function makeDeps(over: Partial<Deps> = {}): Deps {
  return {
    fs: makeFs().fs,
    env: { OPENROUTER_API_KEY: "" },
    log: () => {},
    errlog: () => {},
    ...over,
  } as unknown as Deps;
}

test("buildReflectionPrompt states the curation contract", () => {
  const prompt = buildReflectionPrompt(baseInput("# Build\n\n- x\n"));
  // Each rule answers a specific way a knowledge document rots.
  assert.match(prompt, /One fact per/);
  assert.match(prompt, /Evergreen only/);
  assert.match(prompt, /Never a commit SHA, branch name, date, or line number/);
  assert.match(prompt, /Prune anything this run contradicts/);
  assert.match(prompt, /Deduplicate/);
  assert.match(prompt, /No section over ~300 lines/);
  assert.match(prompt, /would a future run do its work better/);
  // An unchanged document is an outcome, not a failure.
  assert.match(prompt, /do not call any tool/);
});

test("buildReflectionPrompt carries the review, findings, and TOC", () => {
  const prompt = buildReflectionPrompt(baseInput("# Build & test\n\n- pnpm test\n"));
  assert.match(prompt, /Adds a guard to the webhook handler/);
  assert.match(prompt, /Missing nil check/);
  // The TOC, not the body: the turn is told where things are, and
  // reads the section itself.
  assert.match(prompt, /- Build & test \(L1-L4\)/);
  assert.doesNotMatch(prompt, /- pnpm test/);
  assert.ok(prompt.includes(FILE));
});

test("buildReflectionPrompt says so when the document is empty", () => {
  const prompt = buildReflectionPrompt(baseInput(""));
  assert.match(prompt, /the document is empty/);
});

test("runReflection seeds the document before the turn", async () => {
  const { fs, files } = makeFs();
  const deps = makeDeps({ fs });
  const input = baseInput("# Build\n\n- go build ./...\n");
  const body = "# Build\n\n- go build ./...\n";
  const record: { tools?: unknown[]; prompts: string[] } = { prompts: [] };
  await runReflection(input, { body: body, revision: 3 }, makeCtx(), {
    ...deps,
    callOpenRouter: makeCall(record),
  });
  assert.equal(files.get(FILE), body);
});

test("runReflection reports changed when the turn edits the file", async () => {
  const input = baseInput("# Build\n\n- go build ./...\n");
  const body = "# Build\n\n- go build ./...\n";
  const { fs } = makeFs();
  const edited = "# Build\n\n- go build ./...\n- go vet ./...\n";
  const deps = makeDeps({ fs });
  const record: { tools?: unknown[]; prompts: string[] } = { prompts: [] };

  const result = await runReflection(
    input,
    { body: body, revision: 2 },
    makeCtx(),
    {
      ...deps,
      callOpenRouter: async (prompt, d) => {
        record.prompts.push(prompt);
        record.tools = d.tools;
        // Stand in for the model calling edit_learnings.
        const edit = toolsOf(d).find((t) => t.name === "edit_learnings");
        await edit?.execute({ content: edited });
        return { text: "", model: "m", usage: null } as unknown as CallResult;
      },
    },
  );

  assert.equal(result.ran, true);
  assert.equal(result.changed, true);
  assert.equal(result.body, edited);
});

test("runReflection reports unchanged when the turn makes no edit", async () => {
  // The common case: most PRs teach a repository nothing. Reporting
  // this correctly is what makes the stage skip the write.
  const input = baseInput("# Build\n\n- go build ./...\n");
  const body = "# Build\n\n- go build ./...\n";
  const { fs } = makeFs();
  const result = await runReflection(
    input,
    { body: body, revision: 9 },
    makeCtx(),
    makeDeps({ fs, callOpenRouter: makeCall({ prompts: [] }) }),
  );
  assert.equal(result.ran, true);
  assert.equal(result.changed, false);
});

test("runReflection skips the write when the turn rewrites the same bytes", async () => {
  // Byte-identical is unchanged, even though the model did call the
  // writer. Re-POSTing identical content would bump the revision and
  // make the next run's optimistic write fail for no reason.
  const input = baseInput("# Build\n\n- go build ./...\n");
  const body = "# Build\n\n- go build ./...\n";
  const { fs } = makeFs();
  const result = await runReflection(
    input,
    { body: body, revision: 1 },
    makeCtx(),
    makeDeps({
      fs,
      callOpenRouter: async (_p, d) => {
        const edit = toolsOf(d).find((t) => t.name === "edit_learnings");
        await edit?.execute({ content: body });
        return { text: "", model: "m", usage: null } as unknown as CallResult;
      },
    }),
  );
  assert.equal(result.changed, false);
});

test("runReflection survives a failed turn without changing the document", async () => {
  // A failed reflection must not fail a review that has already
  // posted its result.
  const errors: string[] = [];
  const input = baseInput("# Build\n\n- x\n");
  const body = "# Build\n\n- x\n";
  const { fs, files } = makeFs();
  const result = await runReflection(
    input,
    { body: body, revision: 1 },
    makeCtx(),
    makeDeps({
      fs,
      errlog: (_s, m) => errors.push(m),
      callOpenRouter: async () => {
        throw new Error("upstream 503");
      },
    }),
  );
  assert.equal(result.ran, false);
  assert.equal(result.changed, false);
  assert.equal(result.body, "");
  assert.deepEqual(errors, ["turn failed; the document is unchanged"]);
  // Whatever was seeded is left on disk; the stage does not write.
  assert.equal(files.get(FILE), body);
});

test("runReflection skips without an LLM seam, a model, or an fs seam", async () => {
  const input = baseInput("# Build\n");
  const body = "# Build\n";
  const doc = { body: body, revision: 0 };
  const errors: string[] = [];
  const errlog = (_s: string, m: string) => errors.push(m);

  assert.equal(
    (await runReflection(input, doc, makeCtx(), makeDeps({ errlog }))).ran,
    false,
  );
  assert.equal(
    (
      await runReflection(
        input,
        doc,
        makeCtx({ openrouterModel: null }),
        makeDeps({ callOpenRouter: makeCall({ prompts: [] }), errlog }),
      )
    ).ran,
    false,
  );
  assert.equal(
    (
      await runReflection(
        input,
        doc,
        makeCtx(),
        makeDeps({
          fs: undefined as unknown as FsLike,
          callOpenRouter: makeCall({ prompts: [] }),
          errlog,
        }),
      )
    ).ran,
    false,
  );
  assert.equal(errors.length, 3);
});

test("runReflection hands the model exactly two tools, both path-free", async () => {
  // The security argument is that there is nothing to choose: no
  // path parameter, no shell, no git, no repo tools. A third tool
  // here would be a hole in it.
  const input = baseInput("# Build\n");
  const body = "# Build\n";
  const { fs } = makeFs();
  const record: { tools?: unknown[]; prompts: string[] } = { prompts: [] };
  await runReflection(
    input,
    { body: body, revision: 0 },
    makeCtx(),
    makeDeps({ fs, callOpenRouter: makeCall(record) }),
  );
  const tools = toolsOf(record);
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ["edit_learnings", "read_learnings"],
  );
  for (const t of tools) {
    assert.doesNotMatch(t.name, /command|git|repo/);
  }
});

test("the turn's call is bounded in steps and time", async () => {
  // Each round is one tool call; the cap stops a model that keeps
  // reading from running the loop for the whole timeout.
  const input = baseInput("# Build\n");
  const body = "# Build\n";
  const { fs } = makeFs();
  let seen: { stepCap?: number; timeoutMs?: number; reasoning?: unknown } = {};
  await runReflection(
    input,
    { body: body, revision: 0 },
    makeCtx(),
    makeDeps({
      fs,
      callOpenRouter: async (_p, d) => {
        seen = d as never;
        return { text: "", model: "m", usage: null } as unknown as CallResult;
      },
    }),
  );
  assert.equal(seen.stepCap, REFLECTION_MAX_ROUNDS);
  assert.ok(seen.timeoutMs && seen.timeoutMs < 25 * 60 * 1000);
  // Prose curation, not analysis: a reasoning model would burn the
  // budget thinking about a document edit.
  assert.deepEqual(seen.reasoning, { effort: "low", exclude: true });
});

test("read_learnings refuses a read wider than the cap", async () => {
  const longDoc = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
  const { fs } = makeFs({ [FILE]: longDoc });
  let read: ToolFn | undefined;
  await runReflection(
    baseInput(longDoc),
    { body: longDoc, revision: 0 },
    makeCtx(),
    makeDeps({
      fs,
      callOpenRouter: async (_p, d) => {
        read = toolsOf(d).find((t) => t.name === "read_learnings");
        return { text: "", model: "m", usage: null } as unknown as CallResult;
      },
    }),
  );
  assert.ok(read);
  await assert.rejects(() => read!.execute({ from: 1, to: 500 }), /the cap is 300/);
  const ok = (await read!.execute({ from: 1, to: 10 })) as { lines: string };
  assert.equal(ok.lines.split("\n").length, 10);
});

test("edit_learnings refuses a document past the cap rather than truncating it", async () => {
  // Truncating silently would store a document the model never
  // agreed to and the next run would read as authoritative.
  const input = baseInput("# Build\n");
  const body = "# Build\n";
  const { fs } = makeFs();
  let edit: ToolFn | undefined;
  await runReflection(
    input,
    { body: body, revision: 0 },
    makeCtx(),
    makeDeps({
      fs,
      callOpenRouter: async (_p, d) => {
        edit = toolsOf(d).find((t) => t.name === "edit_learnings");
        return { text: "", model: "m", usage: null } as unknown as CallResult;
      },
    }),
  );
  assert.ok(edit);
  const tooBig = Array.from(
    { length: REFLECTION_MAX_INPUT_LINES + 1 },
    (_, i) => `line ${i}`,
  ).join("\n");
  await assert.rejects(
    () => edit!.execute({ content: tooBig }),
    /split the section instead/,
  );
});