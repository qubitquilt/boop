// BOOP-327: verified context handoff.
//
// Pins the exit criterion:
//   - valid file references survive,
//   - invalid references are dropped with a log line,
//   - the stage is fail-open.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  extractReferenceCandidates,
  verifyWalkthroughReferences,
} from "./walkthrough_verify.ts";

function fakeFs(existing: string[]) {
  const set = new Set(existing);
  return {
    stat: async (p: string) => {
      if (!set.has(p)) {
        const e = new Error(`ENOENT: ${p}`) as Error & { code?: string };
        e.code = "ENOENT";
        throw e;
      }
      return { mtimeMs: 0, size: 1 };
    },
    readFile: async (p: string) => {
      if (!set.has(p)) {
        const e = new Error(`ENOENT: ${p}`) as Error & { code?: string };
        e.code = "ENOENT";
        throw e;
      }
      return "x";
    },
  };
}

test("extracts file-shaped tokens, not functions or prose", () => {
  const text = [
    "- `runStages()` lives in `apps/runner/src/lib/workflow.ts`.",
    "- `AGENTS.md` is at the root.",
    "- prose mentions the /api/review endpoint and onClick.",
    "- bare src/lib/security.ts also counts.",
  ].join("\n");
  assert.deepEqual(extractReferenceCandidates(text), [
    "apps/runner/src/lib/workflow.ts",
    "AGENTS.md",
    "src/lib/security.ts",
  ]);
});

test("invalid references drop their line; valid lines survive", async () => {
  const logs: Array<{ msg: string; extra?: Record<string, unknown> }> = [];
  const text = [
    "# Walkthrough",
    "- `src/lib/real.ts` adds the guard.",
    "- `src/lib/hallucinated.ts` renames the parser.",
    "Closing sentence.",
  ].join("\n");
  const out = await verifyWalkthroughReferences(
    text,
    "/work/repo",
    fakeFs(["/work/repo/src/lib/real.ts"]),
    (_stage, msg, extra) => logs.push({ msg, extra }),
  );
  assert.match(out.walkthrough, /real\.ts/);
  assert.doesNotMatch(out.walkthrough, /hallucinated/);
  assert.deepEqual(out.invalid, ["src/lib/hallucinated.ts"]);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!.msg, /dropped unresolved walkthrough reference/);
});

test("a traversal-shaped reference is rejected before any stat", async () => {
  let statCalls = 0;
  const out = await verifyWalkthroughReferences(
    "- `../secrets/key.ts` is read.",
    "/work/repo",
    {
      stat: async () => {
        statCalls += 1;
        return { mtimeMs: 0, size: 1 };
      },
    },
  );
  assert.deepEqual(out.invalid, ["../secrets/key.ts"]);
  assert.equal(out.walkthrough, "");
  assert.equal(statCalls, 0);
});

test("a non-ENOENT stat failure keeps the reference (fail-open)", async () => {
  const text = "- `src/a.ts` changed.";
  const out = await verifyWalkthroughReferences(
    text,
    "/work/repo",
    {
      stat: async () => {
        throw new Error("EACCES");
      },
    },
  );
  assert.deepEqual(out.invalid, []);
  assert.equal(out.walkthrough, text);
  const untouched = await verifyWalkthroughReferences(text, null, null);
  assert.equal(untouched.walkthrough, text);
});

test("one invalid bare name does not drop a line citing a valid path", async () => {
  const text = [
    "- `docs/README.md` is the map.",
    "- `README.md` is the root note.",
  ].join("\n");
  const out = await verifyWalkthroughReferences(
    text,
    "/work/repo",
    fakeFs(["/work/repo/docs/README.md"]),
  );
  assert.match(out.walkthrough, /docs\/README\.md/);
  assert.doesNotMatch(out.walkthrough, /- `README\.md`/);
  assert.deepEqual(out.invalid, ["README.md"]);
});

test("a relative repo root still resolves real files", async () => {
  const out = await verifyWalkthroughReferences(
    "- `src/a.ts` changed.",
    "repo",
    {
      stat: async () => ({ mtimeMs: 0, size: 1 }),
    },
  );
  assert.equal(out.walkthrough, "- `src/a.ts` changed.");
  assert.deepEqual(out.invalid, []);
});
