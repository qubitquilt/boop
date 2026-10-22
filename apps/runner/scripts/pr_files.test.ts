// The preview's `gh` file-list reader. These tests pin the half of
// the head-freshness rule whose behavior changed: an unreadable head
// is trusted (and the list is read), a moved head skips the list, and
// a matching head returns it.

import { test } from "node:test";
import assert from "node:assert/strict";

import { readPrFileListViaGh } from "./pr_files.ts";
import type { Ctx, ExecFileLike } from "../src/types.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";

function makeCtx(over: Record<string, unknown> = {}): Ctx {
  return {
    prOwner: "qubitquilt",
    prRepo: "boop",
    prNumber: 7,
    prHeadSha: HEAD,
    ...over,
  } as unknown as Ctx;
}

function execScript(script: Record<string, string>): {
  execFile: ExecFileLike;
  calls: string[][];
} {
  const calls: string[][] = [];
  const execFile = (async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    const key = `${cmd} ${args.join(" ")}`;
    const out = script[key];
    if (out === undefined) {
      return { stdout: "", stderr: "not mocked", exitCode: 1 };
    }
    return { stdout: out, stderr: "", exitCode: 0 };
  }) as ExecFileLike;
  return { execFile, calls };
}

const HEAD_KEY = `gh api repos/qubitquilt/boop/pulls/7 --jq .head.sha`;
const FILES_KEY =
  "gh api --paginate repos/qubitquilt/boop/pulls/7/files --jq .[].filename";

test("the preview reads the list when the head is the clone's", async () => {
  const { execFile, calls } = execScript({
    [HEAD_KEY]: `${HEAD}\n`,
    [FILES_KEY]: "src/a.ts\nsrc/b.ts\n",
  });
  const files = await readPrFileListViaGh(makeCtx(), execFile);
  assert.deepEqual(files, ["src/a.ts", "src/b.ts"]);
  assert.equal(calls.length, 2);
});

test("the preview skips the list when the head moved", async () => {
  const { execFile, calls } = execScript({
    [HEAD_KEY]: "ffffffffffffffffffffffffffffffffffffffff\n",
  });
  const files = await readPrFileListViaGh(makeCtx(), execFile);
  assert.equal(files, null);
  assert.equal(calls.length, 1, "a moved head must not read the list");
});

test("the preview trusts an unreadable head and reads the list", async () => {
  // This is the behavior the helper unification changed: an empty
  // `gh` answer used to read as a moved head. It is not one.
  const { execFile, calls } = execScript({
    [HEAD_KEY]: "\n",
    [FILES_KEY]: "src/a.ts\n",
  });
  const files = await readPrFileListViaGh(makeCtx(), execFile);
  assert.deepEqual(files, ["src/a.ts"]);
  assert.equal(calls.length, 2);
});

test("a throwing gh read propagates for the caller to skip", async () => {
  const execFile = (async () => {
    throw new Error("gh is not authenticated");
  }) as unknown as ExecFileLike;
  await assert.rejects(() => readPrFileListViaGh(makeCtx(), execFile), /not authenticated/);
});
