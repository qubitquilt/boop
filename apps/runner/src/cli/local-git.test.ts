import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { parseGitHubRemote, prepareLocalGitReview } from "./local-git.ts";

test("parseGitHubRemote handles HTTPS, SSH, and non-GitHub URLs", () => {
  assert.deepEqual(parseGitHubRemote("https://github.com/qubitquilt/boop.git"), {
    owner: "qubitquilt",
    repo: "boop",
  });
  assert.deepEqual(parseGitHubRemote("git@github.com:qubitquilt/boop.git"), {
    owner: "qubitquilt",
    repo: "boop",
  });
  assert.equal(parseGitHubRemote("https://gitlab.example.com/a/b.git"), null);
});

test("prepareLocalGitReview snapshots uncommitted changes without mutating repo", async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "boop-git-"));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "boop-home-"));
  const prevHome = process.env.BOOP_HOME;
  process.env.BOOP_HOME = homeDir;
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "a.txt"), "hello\n");
    execFileSync("git", ["add", "a.txt"], { cwd: repoDir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "init"], { cwd: repoDir });

    // Create a branch modification + uncommitted file
    execFileSync("git", ["checkout", "-b", "feat/demo"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "a.txt"), "hello world\n");
    fs.writeFileSync(path.join(repoDir, "b.txt"), "new file\n");

    const beforeStatus = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoDir,
      encoding: "utf8",
    });

    const target = await prepareLocalGitReview({ cwd: repoDir, baseRef: "main" });
    assert.equal(target.dirty, true);
    assert.equal(target.baseRef, "main");
    assert.ok(target.changedFiles.includes("a.txt"));
    assert.ok(target.changedFiles.includes("b.txt"));
    assert.equal(fs.existsSync(path.join(target.worktreeDir, "b.txt")), true);

    // User working tree must remain untouched.
    const afterStatus = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoDir,
      encoding: "utf8",
    });
    assert.equal(afterStatus, beforeStatus);
  } finally {
    if (prevHome === undefined) delete process.env.BOOP_HOME;
    else process.env.BOOP_HOME = prevHome;
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});
