// BOOP-323: co-change context.
//
// Pins the exit criterion:
//   - co-change relationships are mined from commit history,
//   - only files that clear the threshold are surfaced,
//   - the signal is bounded and never includes the diff itself.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  COCHANGE_LIMIT,
  computeCoChangeEdges,
  collectCoChange,
  parseGitLogNameOnly,
  renderCoChangeBlock,
} from "./cochange.ts";

test("parseGitLogNameOnly splits one path set per commit", () => {
  const stdout = [
    "__BOOP_COMMIT__",
    "src/a.ts",
    "src/b.ts",
    "__BOOP_COMMIT__",
    "src/a.ts",
    "src/c.ts",
    "__BOOP_COMMIT__",
  ].join("\n");
  assert.deepEqual(parseGitLogNameOnly(stdout), [
    ["src/a.ts", "src/b.ts"],
    ["src/a.ts", "src/c.ts"],
  ]);
});

test("pairs must co-occur at least twice and never repeat a changed file", () => {
  const commits = [
    ["src/a.ts", "src/b.ts"],
    ["src/a.ts", "src/b.ts", "src/c.ts"],
    ["src/c.ts", "src/b.ts"],
  ];
  const edges = computeCoChangeEdges(["src/a.ts"], commits);
  assert.deepEqual(edges, [{ path: "src/b.ts", coOccurrences: 2 }]);
});

test("generated files and non-neighbours are excluded", () => {
  const commits = [
    ["src/a.ts", "src/types.gen.ts", "docs/x.md"],
    ["src/a.ts", "src/types.gen.ts", "docs/y.md"],
    ["src/other.ts", "src/unrelated.ts"],
  ];
  const edges = computeCoChangeEdges(["src/a.ts"], commits);
  assert.deepEqual(edges, []);
});

test("the surfaced signal is bounded", () => {
  const commits = Array.from({ length: 5 }, () =>
    Array.from({ length: COCHANGE_LIMIT + 4 }, (_, i) => `src/n${i}.ts`).concat("src/a.ts"),
  );
  const edges = computeCoChangeEdges(["src/a.ts"], commits);
  assert.equal(edges.length, COCHANGE_LIMIT);
});

test("collectCoChange is fail-soft", async () => {
  assert.deepEqual(
    await collectCoChange(
      async () => {
        throw new Error("git missing");
      },
      "/work/repo",
      ["src/a.ts"],
    ),
    [],
  );
  assert.deepEqual(await collectCoChange(async () => ({ stdout: "", exitCode: 0 }), "/work/repo", []), []);
});

test("renderCoChangeBlock is empty with no edges", () => {
  assert.equal(renderCoChangeBlock([]), "");
  assert.match(
    renderCoChangeBlock([{ path: "src/b.ts", coOccurrences: 3 }]),
    /src\/b\.ts` — changed together in 3 commits/,
  );
});

test("collectCoChange passes the bounded history argv", async () => {
  const calls: Array<{ bin: string; args: string[] }> = [];
  await collectCoChange(
    async (bin, args) => {
      calls.push({ bin, args });
      return { stdout: "", stderr: "", exitCode: 0 };
    },
    "/work/repo",
    ["src/a.ts"],
  );
  assert.equal(calls[0]!.bin, "git");
  assert.ok(calls[0]!.args.includes("-n"));
  assert.equal(calls[0]!.args[calls[0]!.args.indexOf("-n") + 1], "300");
  assert.ok(calls[0]!.args.includes("--name-only"));
  assert.ok(calls[0]!.args.includes("--no-merges"));
  assert.ok(calls[0]!.args.includes("--pretty=format:__BOOP_COMMIT__"));
  assert.ok(calls[0]!.args.includes("core.quotePath=false"));
});

test("a failed git read is logged, not silent", async () => {
  const logs: string[] = [];
  const edges = await collectCoChange(
    async () => ({ stdout: "", stderr: "boom", exitCode: 128 }),
    "/work/repo",
    ["src/a.ts"],
    { log: (_stage, msg) => logs.push(msg) },
  );
  assert.deepEqual(edges, []);
  assert.match(logs.join("\n"), /co-change history read failed/);
});
