// Affected tests: the changed files mapped to the test files that
// depend on them, from `tokenade impact`.
//
// The CLI is name-keyed and reports dependents, not tests, so this
// module owns the repo-level policy: which paths count as tests, which
// changed paths still exist, and when an answer is incomplete.

import path from "node:path";
import type { FsLike } from "../types.ts";
import { runTokenade, TOKENADE_QUERY_TIMEOUT_MS } from "./tokenade_cli.ts";
import { asRecord, parseJson, stringArrayStrict } from "./tokenade_json.ts";
import { flagSafePath, isTestPath, normalizeRepoPath } from "./tokenade_paths.ts";
import type { ExecFileLike } from "../types.ts";

/** Changed files passed to one `impact` call. Keeps argv well inside ARG_MAX. */
export const AFFECTED_FILES_CAP = 500;

/** Result of one affected-test lookup. */
export interface TokenadeAffectedTests {
  /** Test paths to run. Empty when the lookup failed. */
  tests: string[];
  /** The changed set exceeded the query cap; the tail was not analyzed. */
  inputCapped: boolean;
  /** Source paths the PR deleted. They cannot be queried, so their tests are absent. */
  deleted: string[];
  /** `ok` when the impact answer was complete; `failed` otherwise. */
  status: "ok" | "failed";
}

type Presence = "present" | "assumed" | "absent" | "error";

/**
 * Whether a changed path is still on disk. `error` is distinct from
 * `absent`: a permission or I/O failure must not turn into "the PR
 * deleted it", which would silently drop its tests from the answer.
 * A seam with no stat cannot tell, so it keeps the path.
 */
async function filePresence(fs: FsLike, p: string): Promise<Presence> {
  // No stat seam: the path is kept, but it was never observed.
  if (!fs.stat) return "assumed";
  try {
    await fs.stat(p);
    return "present";
  } catch (err) {
    const code = (err as { code?: string })?.code;
    return code === "ENOENT" ? "absent" : "error";
  }
}

/**
 * Presence for every path the lookup will consider. Returns null when
 * any stat failed: the affected-test answer is then incomplete, and the
 * caller reports a failure instead of the rest as complete.
 */
async function probePresence(
  fs: FsLike,
  repoDir: string,
  paths: string[],
): Promise<Map<string, Presence> | null> {
  const presence = new Map<string, Presence>();
  for (const f of paths) {
    presence.set(f, await filePresence(fs, path.join(repoDir, f)));
  }
  return [...presence.values()].includes("error") ? null : presence;
}

/**
 * impactDependents decodes the two `impact` payload shapes: one file
 * (`dependents` at the top level) and several files (`files`, each with
 * its own `dependents`). Returns null for anything else, so a malformed
 * answer is reported as a failed lookup rather than as "no dependents".
 *
 * `expectedFiles` is what the query named. Every one of them must have an
 * entry in a multi-file answer: a response that silently omits a file is
 * incomplete, not a complete answer with fewer dependents.
 */
function impactDependents(parsed: unknown, expectedFiles: string[]): string[] | null {
  const o = asRecord(parsed);
  if (!o) return null;
  if (Array.isArray(o.files)) {
    const byFile = new Map<string, string[]>();
    for (const entry of o.files) {
      const file = asRecord(entry);
      if (!file || typeof file.file !== "string") return null;
      const dependents = stringArrayStrict(file.dependents);
      if (dependents === null) return null;
      byFile.set(normalizeRepoPath(file.file), dependents);
    }
    const out: string[] = [];
    for (const expected of expectedFiles) {
      const dependents = byFile.get(normalizeRepoPath(expected));
      if (dependents === undefined) return null;
      // A loop, not `push(...dependents)`: a large valid array would
      // exceed the platform's argument limit and throw.
      for (const d of dependents) out.push(d);
    }
    return out;
  }
  // The top-level shape answers exactly one file.
  if (expectedFiles.length === 1 && Array.isArray(o.dependents)) {
    return stringArrayStrict(o.dependents);
  }
  return null;
}

/**
 * tokenadeAffectedTests maps changed files to the test files that depend
 * on them.
 *
 * Changed test files are included: a test that was edited is itself a
 * test to run. That holds even past the query cap, so a large PR never
 * drops a test file from its own answer.
 *
 * A failed impact call, or a stat error on a changed file, returns no
 * tests: a partial list presented as the answer would claim coverage the
 * lookup never produced.
 *
 * A file the PR deletes is in the changed set but not on disk. The CLI
 * exits 1 if any named file is missing, which would void the answer for
 * the whole PR, so only paths that exist in the checkout are queried. A
 * path the CLI would read as a flag is prefixed with `./`, not dropped.
 */
export async function tokenadeAffectedTests(
  execFile: ExecFileLike,
  repoDir: string,
  changedFiles: string[],
  fs: FsLike,
): Promise<TokenadeAffectedTests> {
  const candidates = changedFiles.filter((f) => f.length > 0);
  const inputCapped = candidates.length > AFFECTED_FILES_CAP;
  const queryFiles = candidates.slice(0, AFFECTED_FILES_CAP);
  const changedTestFiles = candidates.filter(isTestPath);
  // Changed test files get a presence check even when they sit past the
  // query cap, because they are part of the answer on their own.
  const toCheck = [...new Set([...queryFiles, ...changedTestFiles])];
  const presence = await probePresence(fs, repoDir, toCheck);
  if (presence === null) {
    // A changed file we could not stat is not a deleted file. Reporting
    // the rest as complete would hide its tests.
    return { tests: [], inputCapped, deleted: [], status: "failed" };
  }
  // "assumed" means the seam has no stat, so the path cannot be proven
  // gone; keep it. "absent" is the only value that drops a path.
  const notAbsent = (f: string) => {
    const p = presence.get(f);
    return p === "present" || p === "assumed";
  };
  const impactFiles = queryFiles.filter(notAbsent);
  const changedTests = changedTestFiles.filter(notAbsent);
  // A deleted source cannot be passed to `impact`: the CLI exits 1 on a
  // missing path. Say so rather than presenting the rest as complete.
  const deleted = queryFiles.filter((f) => presence.get(f) === "absent" && !isTestPath(f));
  if (impactFiles.length === 0) {
    return { tests: changedTests, inputCapped, deleted, status: "ok" };
  }
  const stdout = await runTokenade(
    execFile,
    repoDir,
    ["impact", ...impactFiles.map(flagSafePath), "--json"],
    TOKENADE_QUERY_TIMEOUT_MS,
  );
  if (stdout === null) return { tests: [], inputCapped, deleted, status: "failed" };
  const dependents = impactDependents(parseJson(stdout), impactFiles);
  if (dependents === null) return { tests: [], inputCapped, deleted, status: "failed" };
  const tests = [...changedTests, ...dependents.filter(isTestPath)];
  return { tests: [...new Set(tests)], inputCapped, deleted, status: "ok" };
}