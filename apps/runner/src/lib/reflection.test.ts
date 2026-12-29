import { test } from "node:test";
import assert from "node:assert/strict";

import { buildLearningsToc, LEARNINGS_MAX_LINES } from "./learnings.ts";
import {
  REFLECTION_MAX_ROUNDS,
  REFLECTION_TIMEOUT_MS,
  buildReflectionPrompt,
  runReflection,
} from "./reflection.ts";
import type { CallResult, Ctx, Deps, FsLike } from "../types.ts";
import { compareCodeUnit } from "./strings.ts";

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
type ToolFn = {
  name: string;
  inputSchema: { shape: Record<string, unknown> };
  execute: (args: Record<string, unknown>) => Promise<unknown>;
};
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

test("the turn resolves the real SDK when the test seam is unset", async () => {
  // Regression: `deps.callOpenRouter` is a TEST SEAM — production
  // never assigns it. Resolving it only from that field made the
  // stage log "skipping" on every production run, so the feature
  // was inert outside tests while every test passed.
  //
  // With the seam unset and no API key in the environment the real
  // SDK must be REACHED (and fail on the missing key). Assert on the
  // error, not on the absence of a call: a short-circuit on the
  // absent seam would log "no LLM seam" and return without calling
  // anything, which is the bug.
  const errors: string[] = [];
  const { fs } = makeFs();
  const deps = makeDeps({ fs, errlog: (_s, m) => errors.push(m) });
  assert.equal(deps.callOpenRouter, undefined, "precondition: no seam injected");
  const result = await runReflection(
    baseInput("# Build\n"),
    { body: "# Build\n", revision: 0 },
    makeCtx({ openrouterModel: "test/model" }),
    deps,
  );
  assert.ok(
    errors.some((m) => m.includes("turn failed")),
    `expected the real SDK to be reached and fail; got ${JSON.stringify(errors)}`,
  );
  assert.ok(
    !errors.some((m) => m.includes("no LLM")),
    "must not short-circuit on an absent test seam",
  );
  assert.equal(result.ran, false);
});

test("runReflection skips without an fs seam", async () => {
  const body = "# Build\n";
  const errors: string[] = [];
  const result = await runReflection(
    baseInput(body),
    { body, revision: 0 },
    makeCtx(),
    makeDeps({
      fs: undefined as unknown as FsLike,
      callOpenRouter: makeCall({ prompts: [] }),
      errlog: (_s, m) => errors.push(m),
    }),
  );
  assert.equal(result.ran, false);
  assert.deepEqual(errors, ["no fs seam; skipping"]);
});

test("runReflection skips when the model is unset", async () => {
  const body = "# Build\n";
  const errors: string[] = [];
  const result = await runReflection(
    baseInput(body),
    { body, revision: 0 },
    makeCtx({ openrouterModel: null }),
    makeDeps({
      errlog: (_s, m) => errors.push(m),
      callOpenRouter: makeCall({ prompts: [] }),
    }),
  );
  assert.equal(result.ran, false);
  assert.deepEqual(errors, ["OPENROUTER_MODEL is unset or empty; skipping"]);
});

test("neither reflection tool takes a path (BOOP-299 security claim)", async () => {
  // Asserting the tool NAMES is not enough: add a path input to
  // either schema and a name check still passes, which would break
  // the "there is nothing to choose" property the whole surface
  // rests on. Pin the schema keys directly.
  const body = "# Build\n";
  const { fs } = makeFs();
  const record: { tools?: unknown[]; prompts: string[] } = { prompts: [] };
  await runReflection(
    baseInput(body),
    { body: body, revision: 0 },
    makeCtx(),
    makeDeps({ fs, callOpenRouter: makeCall(record) }),
  );
  const tools = toolsOf(record);
  const read = tools.find((t) => t.name === "read_learnings");
  const edit = tools.find((t) => t.name === "edit_learnings");
  assert.deepEqual(Object.keys(read.inputSchema.shape).sort(compareCodeUnit), ["from", "to"]);
  assert.deepEqual(Object.keys(edit.inputSchema.shape).sort(compareCodeUnit), ["content"]);
  for (const t of tools) {
    assert.equal(t.inputSchema.shape.path, undefined, `${t.name} must take no path`);
  }
});

test("the document is seeded before the turn runs, not only after it", async () => {
  // Regression: the prompt tells the turn to read ranges out of this
  // file, and the experts are told the same. If the seed happens
  // after the call, the first read is an ENOENT — and on a reused
  // workspace a stale copy instead. Asserted AT CALL TIME, not just
  // on the post-state, because a stub that never seeded at all would
  // otherwise pass every post-state check.
  const body = "# Build\n\n- go build ./...\n";
  const { fs, files } = makeFs();
  let atCallTime: string | undefined;
  await runReflection(
    baseInput(body),
    { body: body, revision: 0 },
    makeCtx(),
    makeDeps({
      fs,
      callOpenRouter: async () => {
        atCallTime = files.get(FILE);
        return { text: "", model: "m", usage: null } as unknown as CallResult;
      },
    }),
  );
  assert.equal(atCallTime, body, "the document must exist on disk when the turn starts");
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
  // Pin the documented magnitudes, not just the wiring — a drift in
  // either constant would otherwise pass through both tests untouched.
  assert.equal(REFLECTION_MAX_ROUNDS, 6);
  assert.equal(seen.timeoutMs, REFLECTION_TIMEOUT_MS);
  assert.equal(REFLECTION_TIMEOUT_MS, 120_000);
  // The turn budget stays well within the job's 25-minute timeout.
  assert.ok(seen.timeoutMs < 25 * 60 * 1000);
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

test("a curation edit keeps every line the store was holding", async () => {
  // Regression: the seed was once capped narrower than the stored
  // document, and the POST ships the seed-as-file back as the whole
  // replacement. Any edit past the narrower window silently dropped
  // everything beyond it. The stored cap is now the ONLY cap, so a
  // one-line edit at the top must return a document of the same
  // length with the same tail.
  const original = Array.from({ length: 1500 }, (_, i) => `- fact ${i}`).join("\n");
  const { fs, files } = makeFs();
  const result = await runReflection(
    baseInput(original),
    { body: original, revision: 0 },
    makeCtx(),
    makeDeps({
      fs,
      // Read the file off disk, prepend, write back what was READ
      // through the real `edit_learnings` tool. Building the edit
      // from this test's own fixture would write the full document
      // back regardless of what was seeded, so a seed cap narrower
      // than the stored cap could never fail this test — it would be
      // decorating the assertion rather than testing it.
      callOpenRouter: async (_p, d) => {
        const onDisk = String(files.get(FILE));
        const edit = toolsOf(d).find((t) => t.name === "edit_learnings");
        await edit!.execute({ content: `- new first line\n${onDisk}` });
        return { text: "", model: "m", usage: null } as unknown as CallResult;
      },
    }),
  );
  assert.equal(result.changed, true);
  // The tail survives — this is the assertion that catches a narrow
  // seed, because the edit is derived from whatever was seeded.
  assert.ok(result.body.includes("- fact 1499"), "the tail of the document must survive");
  assert.equal(result.lines, result.body.split("\n").length);
  assert.equal(files.get(FILE), result.body);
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
    { length: LEARNINGS_MAX_LINES + 1 },
    (_, i) => `line ${i}`,
  ).join("\n");
  await assert.rejects(
    () => edit!.execute({ content: tooBig }),
    /split the section instead/,
  );
});
test("every byte count the turn emits is bytes, not UTF-16 code units (BOOP-299)", async () => {
  // The model reads the edit_learnings result, and the receiver logs
  // real bytes for the same write, so a `.length` under-reports at
  // both. A four-byte character is 2 UTF-16 code units.
  //
  // BOTH surfaces are pinned here: the tool result the model sees and
  // the "turn finished" stage log. Asserting only the tool result
  // would leave reverting the log line to `.length` green, which is
  // what a test named for "the stage logs" must not do.
  const multibyte = "# 见出\n\n- 🐕 knows\n";
  const body = multibyte;
  const { fs } = makeFs();
  const logged: Array<{ msg: string; extra?: Record<string, unknown> }> = [];
  let reported: number | undefined;
  await runReflection(
    baseInput(body),
    { body, revision: 0 },
    makeCtx(),
    makeDeps({
      fs,
      log: (_s: string, msg: string, extra?: Record<string, unknown>) => {
        logged.push({ msg, extra });
      },
      callOpenRouter: async (_p, d) => {
        const edit = toolsOf(d).find((t) => t.name === "edit_learnings");
        const out = (await edit!.execute({ content: body })) as { bytes: number };
        reported = out.bytes;
        return { text: "", model: "m", usage: null } as unknown as CallResult;
      },
    }),
  );
  const expected = Buffer.byteLength(body);
  assert.equal(reported, expected, "the tool result must report wire bytes");
  assert.notEqual(reported, body.length, "the fixture must distinguish units from bytes");
  const finished = logged.find((l) => l.msg === "turn finished");
  assert.ok(finished, `expected the turn-finished log; got ${JSON.stringify(logged)}`);
  assert.equal(finished.extra?.bytes, expected, "the stage log must report wire bytes");
  assert.notEqual(
    finished.extra?.bytes,
    body.length,
    "the stage log must not report UTF-16 code units",
  );
});
