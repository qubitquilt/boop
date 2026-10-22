// Tests for the diff range measurement (scripts/diff-range.ts).
//
// Uses real git against a small fixture repo, because the thing
// being measured — does the range resolve, and how many files does
// it touch — is a git behavior, and a mocked git would only prove
// the mock agrees with itself.
//
// The failure this guards against is the one from 2026-10-21: a
// range that does not resolve makes the runner fall back to a
// two-dot range, which compares trees and widens the scope from 14
// files to 10,801.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { readRange } from "./diff-range.ts";
import type { ExecFileLike } from "../src/types.ts";

const execFile = promisify(execFileCb);
const run = (cwd: string, ...args: string[]) => execFile("git", args, { cwd });
const asExecFile = execFile as unknown as ExecFileLike;

async function tmp(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `boop-range-${prefix}-`));
}

// A repo with a base branch and a feature branch. `main` holds c1;
// `feature` branches off it and adds c2, c3, so the PR under review
// is feature@c3 against main and touches exactly two files.
async function makeRepo(): Promise<{ dir: string; baseSha: string; headSha: string }> {
  const dir = await tmp("repo");
  await run(dir, "init", "--initial-branch=main");
  await run(dir, "config", "user.email", "t@t");
  await run(dir, "config", "user.name", "t");
  await fs.writeFile(path.join(dir, "a.txt"), "hello\n");
  await run(dir, "add", ".");
  await run(dir, "commit", "-m", "c1");
  const baseSha = (await run(dir, "rev-parse", "HEAD")).stdout.trim();
  await run(dir, "checkout", "-b", "feature");
  await fs.writeFile(path.join(dir, "b.txt"), "world\n");
  await run(dir, "add", ".");
  await run(dir, "commit", "-m", "c2");
  await fs.writeFile(path.join(dir, "c.txt"), "more\n");
  await run(dir, "add", ".");
  await run(dir, "commit", "-m", "c3");
  const headSha = (await run(dir, "rev-parse", "HEAD")).stdout.trim();
  return { dir, baseSha, headSha };
}

test("readRange: a resolvable range reports its merge base and file count", async () => {
  const repo = await makeRepo();
  const measured = await readRange(asExecFile, repo.dir, "main", repo.headSha);
  assert.equal(measured.mergeBase, repo.baseSha);
  assert.equal(measured.changedFiles, 2, "the PR touches b.txt and c.txt");
  await fs.rm(repo.dir, { recursive: true, force: true });
});

test("readRange: an unresolvable range reports no merge base, not a success", async () => {
  // The base the clone never fetched. `git merge-base` fails and
  // `git diff` fails; the measurement must say so rather than
  // reporting zero files as "this PR changes nothing".
  const repo = await makeRepo();
  const measured = await readRange(asExecFile, repo.dir, "no-such-branch", repo.headSha);
  assert.equal(measured.mergeBase, "");
  assert.equal(measured.changedFiles, 0);
  await fs.rm(repo.dir, { recursive: true, force: true });
});

test("readRange: a renamed file counts twice, like the selector sees it", async () => {
  // The count is taken with --no-renames, so a renamed file is a
  // delete plus an add. GitHub counts it once, which is why the
  // scope gate's tolerance is 2x.
  const repo = await makeRepo();
  // Rename a file that exists at the BASE commit, so the rename is
  // visible in the net diff. (Renaming a file the branch added
  // nets out to nothing — the path never existed at the base.)
  await run(repo.dir, "checkout", "main");
  await run(repo.dir, "checkout", "-b", "renamed");
  await run(repo.dir, "mv", "a.txt", "a-renamed.txt");
  await run(repo.dir, "commit", "-m", "rename");
  const headSha = (await run(repo.dir, "rev-parse", "HEAD")).stdout.trim();
  const measured = await readRange(asExecFile, repo.dir, "main", headSha);
  assert.equal(measured.changedFiles, 2, "a.txt deleted, a-renamed.txt added");
  await fs.rm(repo.dir, { recursive: true, force: true });
});
