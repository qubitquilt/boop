// BOOP-358: the authoritative review scope.
//
// The resolver has one job: establish the range and the changed-file
// set, or refuse the run. These tests pin the four shapes that job
// takes — the git path, the merge-base recovery, the GitHub API
// cross-check, and the refusal — plus the memoization that keeps a
// pod to one resolution.

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  fileListDescribesHead,
  resolveDiffScope,
  scopeForRun,
  scopeRange,
  ScopeError,
  type DiffScopeDeps,
} from "./diff_scope.ts";
import type { Ctx, ExecFileLike, OctokitLike } from "../types.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const RANGE = `main...${HEAD}`;

function makeCtx(over: Record<string, unknown> = {}): Ctx {
  return {
    prOwner: "qubitquilt",
    prRepo: "boop",
    prNumber: 7,
    prBaseRef: "main",
    prHeadSha: HEAD,
    reviewNumber: 1,
    ...over,
  } as unknown as Ctx;
}

/** An execFile that answers the scope's one call and nothing else. */
function execListing(files: string[]): ExecFileLike {
  return (async (_bin: string, args: string[]) => {
    if (args.includes("--name-only")) {
      return { stdout: files.map((f) => `${f}\n`).join(""), stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  }) as ExecFileLike;
}

/** An execFile whose first `--name-only` call fails, then succeeds. */
function execRecovering(files: string[]): {
  execFile: ExecFileLike;
  calls: string[][];
} {
  const calls: string[][] = [];
  let nameOnlyCalls = 0;
  const execFile = (async (_bin: string, args: string[]) => {
    calls.push(args);
    if (args.includes("--name-only")) {
      nameOnlyCalls += 1;
      if (nameOnlyCalls === 1) {
        throw new Error(`fatal: ambiguous argument '${RANGE}': unknown revision`);
      }
      return { stdout: files.map((f) => `${f}\n`).join(""), stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  }) as ExecFileLike;
  return { execFile, calls };
}

/** An execFile whose every call fails. */
function execFailing(message: string): ExecFileLike {
  return (async () => {
    throw new Error(message);
  }) as ExecFileLike;
}

function deps(over: Partial<DiffScopeDeps> = {}): DiffScopeDeps {
  return {
    execFile: execListing(["src/app.ts"]),
    repoDir: "/work/repo",
    log: () => {},
    errlog: () => {},
    ...over,
  };
}

/** A scope over the given range and file set. */
function scopeOf(range: string, changedFiles: string[]) {
  return { range, changedFiles, crossChecked: false };
}

/** A fake Octokit whose PR lists the given files. */
function octokitWith(files: string[], headSha = HEAD): OctokitLike {
  return {
    rest: {
      issues: {} as never,
      reactions: {} as never,
      pulls: {
        get: async () => ({ data: { head: { ref: "feature", sha: headSha } } }),
        listFiles: async () => ({ data: files.map((filename) => ({ filename })) }),
      },
    },
  } as unknown as OctokitLike;
}

// --- the git path ---------------------------------------------------------

test("resolveDiffScope returns the range and the changed-file set", async () => {
  const scope = await resolveDiffScope(
    makeCtx(),
    deps({ execFile: execListing(["src/app.ts", "src/lib/x.ts"]) }),
  );
  assert.equal(scope.range, RANGE);
  assert.deepEqual(scope.changedFiles, ["src/app.ts", "src/lib/x.ts"]);
  // No API client, so the cross-check did not run. That is a skipped
  // check, not a failed one.
  assert.equal(scope.crossChecked, false);
});

test("the range is the three-dot form; the two-dot snapshot is never produced", async () => {
  // The two-dot form is a tree compare, not a diff against the common
  // ancestor. On a clone that cannot find the merge base it turned a
  // one-file PR into 8,900 changed files, and the review that
  // followed reviewed all of them.
  const scope = await resolveDiffScope(makeCtx(), deps());
  assert.equal(scope.range, RANGE);
  // Exactly one three-dot separator, and no two-dot one hiding in
  // either side of it.
  const sides = scope.range.split("...");
  assert.equal(sides.length, 2, `the range must have one three-dot separator: ${scope.range}`);
  for (const side of sides) {
    assert.ok(!side.includes(".."), `the range must not be two-dot: ${scope.range}`);
  }
});

test("a re-review the checkpoint gate narrowed is scoped to the delta", async () => {
  const prev = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const scope = await resolveDiffScope(
    makeCtx({ reviewNumber: 2, previousHeadSha: prev, checkpointAllowsNarrowing: true }),
    deps(),
  );
  assert.equal(scope.range, `${prev}...${HEAD}`);
});

// --- the merge-base recovery ----------------------------------------------

test("a shallow clone is recovered by deepening both refs, then the diff is read", async () => {
  const { execFile, calls } = execRecovering(["src/app.ts"]);
  const scope = await resolveDiffScope(makeCtx(), deps({ execFile }));
  assert.deepEqual(scope.changedFiles, ["src/app.ts"]);
  // The recovery fetch runs between the failing diff and the retry.
  const fetchCall = calls.find((c) => c[0] === "fetch");
  assert.ok(fetchCall, "expected a git fetch call to deepen the refs");
  assert.ok(fetchCall.includes("main"), "the fetch must target the PR base ref");
  assert.ok(
    fetchCall.includes(HEAD),
    "the fetch must also target the PR head SHA; deepening the base alone leaves the head half-clipped",
  );
  assert.equal(calls.filter((c) => c.includes("--name-only")).length, 2);
});

test("a missing full-SHA head is recovered from the 'Invalid symmetric difference' wording", async () => {
  // A checkout that never fetched the PR head has no object for the
  // full-length head SHA, and git dies on the three-dot range with
  // `fatal: Invalid symmetric difference expression main...<sha>`
  // instead of the ambiguous-argument shape above. That wording
  // must trigger the same merge-base fetch recovery, not a refusal.
  const calls: string[][] = [];
  let nameOnlyCalls = 0;
  const execFile = (async (_bin: string, args: string[]) => {
    calls.push(args);
    if (args.includes("--name-only")) {
      nameOnlyCalls += 1;
      if (nameOnlyCalls === 1) {
        throw new Error(`fatal: Invalid symmetric difference expression ${RANGE}`);
      }
      return { stdout: "src/app.ts\n", stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  }) as ExecFileLike;
  const scope = await resolveDiffScope(makeCtx(), deps({ execFile }));
  assert.deepEqual(scope.changedFiles, ["src/app.ts"]);
  const fetchCall = calls.find((c) => c[0] === "fetch");
  assert.ok(fetchCall, "expected a git fetch call to deepen the refs");
  assert.ok(fetchCall.includes("main"), "the fetch must target the PR base ref");
  assert.ok(fetchCall.includes(HEAD), "the fetch must target the PR head SHA");
  assert.equal(calls.filter((c) => c.includes("--name-only")).length, 2);
});

test("a diff failure the recovery cannot fix refuses the run", async () => {
  await assert.rejects(
    () => resolveDiffScope(makeCtx(), deps({ execFile: execFailing("fatal: not a git repository") })),
    (err: unknown) => {
      assert.ok(err instanceof ScopeError, "the refusal must be a ScopeError");
      assert.match((err as Error).message, /cannot scope diff/);
      // The refusal is not retryable: an unscopable base is a wrong
      // clone, and retrying it would ship a review of the wrong file
      // set.
      assert.equal((err as { nonRetryable?: unknown }).nonRetryable, true);
      return true;
    },
  );
});

test("a diff that still fails after the recovery refuses the run", async () => {
  let nameOnlyCalls = 0;
  const execFile = (async (_bin: string, args: string[]) => {
    if (args.includes("--name-only")) {
      nameOnlyCalls += 1;
      throw new Error("fatal: no merge base");
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  }) as ExecFileLike;
  await assert.rejects(
    () => resolveDiffScope(makeCtx(), deps({ execFile })),
    /cannot scope diff/,
  );
  assert.equal(nameOnlyCalls, 2, "one attempt and one retry, then the refusal");
});

test("no coordinates means no range, so no scope", async () => {
  await assert.rejects(
    () => resolveDiffScope(makeCtx({ prBaseRef: "", prHeadSha: "" }), deps()),
    /cannot scope diff/,
  );
});

// --- the GitHub API cross-check -------------------------------------------

test("the API confirms the changed-file set", async () => {
  const scope = await resolveDiffScope(
    makeCtx(),
    deps({
      execFile: execListing(["src/app.ts", "src/lib/x.ts"]),
      octokit: octokitWith(["src/app.ts", "src/lib/x.ts", "src/other.ts"]),
    }),
  );
  assert.equal(scope.crossChecked, true);
});

test("a path the PR never changed refuses the run", async () => {
  // The clone disagrees with the PR about what changed. That is the
  // retro's failure exactly: a review over a file set the PR never
  // produced. The run is refused, not degraded.
  await assert.rejects(
    () =>
      resolveDiffScope(
        makeCtx(),
        deps({
          execFile: execListing(["src/app.ts", "src/not-in-the-pr.ts"]),
          octokit: octokitWith(["src/app.ts"]),
        }),
      ),
    /cannot scope diff/,
  );
});

test("a PR whose head moved under the clone skips the cross-check", async () => {
  // The API's list describes the PR's current head. When the head has
  // moved past the clone's, the two answer different questions.
  const scope = await resolveDiffScope(
    makeCtx(),
    deps({
      execFile: execListing(["src/app.ts"]),
      octokit: octokitWith(["src/app.ts"], "ffffffffffffffffffffffffffffffffffffffff"),
    }),
  );
  assert.equal(scope.crossChecked, false);
  assert.deepEqual(scope.changedFiles, ["src/app.ts"]);
});

test("the head-freshness rule trusts an unreadable head", () => {
  // The rule, not its call sites: a matching sha trusts the list, a
  // differing sha refuses, and an unreadable head is not a moved one.
  // The Octokit call site is covered below; the `gh` preview reader
  // is covered in scripts/pr_files.test.ts.
  const ctx = makeCtx();
  assert.equal(fileListDescribesHead(ctx, HEAD), true);
  assert.equal(fileListDescribesHead(ctx, "ffffffffffffffffffffffffffffffffffffffff"), false);
  assert.equal(fileListDescribesHead(ctx, undefined), true);
  assert.equal(fileListDescribesHead(ctx, ""), true);
});

test("an unreadable API head does not skip the cross-check", async () => {
  // The production call site routes through the same rule: a head the
  // API did not answer is not proof that the PR moved, so the list is
  // read and the cross-check runs.
  const scope = await resolveDiffScope(
    makeCtx(),
    deps({
      execFile: execListing(["src/app.ts"]),
      octokit: octokitWith(["src/app.ts"], ""),
    }),
  );
  assert.equal(scope.crossChecked, true);
});

test("a truncated API file list skips the cross-check", async () => {
  // GitHub caps a PR's file list at 3000 files. A truncated list
  // would look like a disagreement, so the check is skipped rather
  // than believed.
  const many = Array.from({ length: 3000 }, (_, i) => `src/f${i}.ts`);
  const scope = await resolveDiffScope(
    makeCtx(),
    deps({ execFile: execListing(["src/app.ts"]), octokit: octokitWith(many) }),
  );
  assert.equal(scope.crossChecked, false);
});

test("a failed API call skips the cross-check rather than refusing the run", async () => {
  const octokit = {
    rest: {
      issues: {} as never,
      reactions: {} as never,
      pulls: {
        get: async () => ({ data: { head: { sha: HEAD } } }),
        listFiles: async () => {
          throw new Error("502 Bad Gateway");
        },
      },
    },
  } as unknown as OctokitLike;
  const scope = await resolveDiffScope(
    makeCtx(),
    deps({ execFile: execListing(["src/app.ts"]), octokit }),
  );
  assert.equal(scope.crossChecked, false);
  assert.deepEqual(scope.changedFiles, ["src/app.ts"]);
});

// --- the `gh` seam -------------------------------------------------------

test("the cross-check runs through the listPrFiles seam", async () => {
  // The local `bun run review` path holds no Octokit client, so it
  // provides the PR's file list through `gh`. The check is the same
  // one the production path runs.
  const scope = await resolveDiffScope(
    makeCtx(),
    deps({
      execFile: execListing(["src/app.ts"]),
      listPrFiles: async () => ["src/app.ts", "src/other.ts"],
    }),
  );
  assert.equal(scope.crossChecked, true);
});

test("a path the PR never changed refuses the run through the seam too", async () => {
  await assert.rejects(
    () =>
      resolveDiffScope(
        makeCtx(),
        deps({
          execFile: execListing(["src/app.ts", "src/not-in-the-pr.ts"]),
          listPrFiles: async () => ["src/app.ts"],
        }),
      ),
    /cannot scope diff/,
  );
});

test("a seam that cannot describe this clone's head skips the check", async () => {
  const scope = await resolveDiffScope(
    makeCtx(),
    deps({
      execFile: execListing(["src/app.ts"]),
      listPrFiles: async () => null,
    }),
  );
  assert.equal(scope.crossChecked, false);
  assert.deepEqual(scope.changedFiles, ["src/app.ts"]);
});

test("a seam that throws skips the check rather than failing the run", async () => {
  const scope = await resolveDiffScope(
    makeCtx(),
    deps({
      execFile: execListing(["src/app.ts"]),
      listPrFiles: async () => {
        throw new Error("gh: not authenticated");
      },
    }),
  );
  assert.equal(scope.crossChecked, false);
});

// --- the range helper -----------------------------------------------------

test("scopeRange answers the scope's range, then the caller's pin", () => {
  // One field carries one coordinate. `ctx.diffRange` is the CALLER's
  // pin; `ctx.scope` is the resolved scope. The scope's range already
  // accounts for a pin, because the resolver derives its range from
  // the same helper.
  const pinned = { prBaseRef: "main", prHeadSha: HEAD, diffRange: "pinned..range" };
  assert.equal(scopeRange(pinned), "pinned..range");
  const scoped = { ...pinned, scope: scopeOf(RANGE, ["src/app.ts"]) };
  assert.equal(scopeRange(scoped), RANGE);
  // A scope that was resolved without a pin answers the coordinate
  // range when there is no scope.
  assert.equal(scopeRange({ prBaseRef: "main", prHeadSha: HEAD }), RANGE);
  // A caller-level pin sits between the context's pin and the
  // coordinate range.
  assert.equal(scopeRange({ prBaseRef: "main", prHeadSha: HEAD }, "deps..pin"), "deps..pin");
});

// --- the memoized entry point ---------------------------------------------

test("scopeForRun resolves once and memoizes on the context", async () => {
  const ctx = makeCtx();
  let reads = 0;
  const execFile = (async (_bin: string, args: string[]) => {
    if (args.includes("--name-only")) {
      reads += 1;
      return { stdout: "src/app.ts\n", stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  }) as ExecFileLike;
  const first = await scopeForRun(ctx, deps({ execFile }));
  const second = await scopeForRun(ctx, deps({ execFile }));
  assert.ok(first);
  assert.equal(second, first, "the second read must return the same scope");
  assert.equal(reads, 1, "the scope is read once per pod");
  // The scope reaches the context, so the consumers that quote it
  // read the scope's range.
  assert.equal(ctx.scope, first);
  assert.equal(scopeRange(ctx), RANGE);
  // The caller's pin is a different field, and the scope never writes
  // it: the checkpoint gate reads that field to decide whether a
  // caller pinned the range, and the scope's own answer must not
  // look like a pin.
  assert.equal(ctx.diffRange, undefined);
});

test("scopeForRun answers null when the scope cannot be established", async () => {
  const scope = await scopeForRun(
    makeCtx(),
    deps({ execFile: execFailing("fatal: not a git repository") }),
  );
  assert.equal(scope, null);
});
