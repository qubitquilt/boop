// Tests for scripts/gc.ts eligibility logic (the dir walk is
// imported via gc's exported helpers where practical; the walk
// itself is exercised end-to-end against a temp BOOP_HOME by
// spawning the script).

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { compareCodeUnit } from "../src/lib/strings.ts";

const execFile = promisify(execFileCb);

const RUNNER_DIR = path.resolve(import.meta.dirname, "..");

async function makeHome(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "boop-gc-home-"));
}

// Seed helper: old run (complete), recent run (complete),
// incomplete run (no output), and the shared meta dir.
async function seed(home: string): Promise<void> {
  const pr = path.join(home, "reviews", "acme-test", "123");
  const runs = [
    ["oldsha", true],
    ["newsha", true],
    ["broken", false],
  ] as const;
  for (const [sha, complete] of runs) {
    const dir = path.join(pr, sha);
    await fs.mkdir(path.join(dir, "output"), { recursive: true });
    if (complete) {
      await fs.writeFile(path.join(dir, "output", "summary.md"), "x");
    } else {
      // output exists but empty → not a complete run
    }
  }
  await fs.mkdir(path.join(pr, "meta"), { recursive: true });
  await fs.writeFile(path.join(pr, "meta", "pr-narrative.md"), "---\n{}\n---\nx");
  // Age: oldsha far in the past, newsha now.
  const old = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
  const now = new Date();
  // touch via utimes (bash `touch -t` is not portable here)
  await fs.utimes(path.join(pr, "oldsha"), old, old);
  await fs.utimes(path.join(pr, "newsha"), now, now);
}

test("gc dry run: reports the old complete run, keeps meta + recent + incomplete", async () => {
  const home = await makeHome();
  await seed(home);
  const { stdout } = await execFile("bun", ["scripts/gc.ts", "--max-age-days", "30"], {
    cwd: RUNNER_DIR,
    env: { ...process.env, BOOP_HOME: home },
  });
  assert.match(stdout, /would delete .*oldsha/);
  assert.doesNotMatch(stdout, /newsha/);
  assert.doesNotMatch(stdout, /broken/);
  assert.doesNotMatch(stdout, /meta/);
  await fs.rm(home, { recursive: true, force: true });
});

test("gc --apply deletes the old complete run and preserves meta + recent + incomplete", async () => {
  const home = await makeHome();
  await seed(home);
  const { stdout } = await execFile(
    "bun",
    ["scripts/gc.ts", "--max-age-days", "30", "--apply"],
    { cwd: RUNNER_DIR, env: { ...process.env, BOOP_HOME: home } },
  );
  assert.match(stdout, /deleted .*oldsha/);
  assert.match(stdout, /done: 1 run dir/);
  const pr = path.join(home, "reviews", "acme-test", "123");
  const left = await fs.readdir(pr);
  assert.deepEqual(left.sort(compareCodeUnit), ["broken", "meta", "newsha"]);
  // meta content survives
  assert.ok(
    await fs.readFile(path.join(pr, "meta", "pr-narrative.md"), "utf8"),
  );
  await fs.rm(home, { recursive: true, force: true });
});

test("gc --prune-repos removes a store with no remaining run dirs", async () => {
  const home = await makeHome();
  await seed(home);
  // An orphan store: no reviews/<repo>/ tree at all (its PRs
  // were fully GC'd elsewhere).
  const orphan = path.join(home, "repos", "orphan-repo");
  await fs.mkdir(orphan, { recursive: true });
  await fs.writeFile(path.join(orphan, "HEAD"), "ref: refs/heads/main");
  // The live store (PR 123 still has run dirs) must survive.
  const live = path.join(home, "repos", "acme-test");
  await fs.mkdir(live, { recursive: true });

  await execFile(
    "bun",
    ["scripts/gc.ts", "--max-age-days", "30", "--apply", "--prune-repos"],
    { cwd: RUNNER_DIR, env: { ...process.env, BOOP_HOME: home } },
  );
  assert.equal(
    await fs.stat(orphan).then(() => true).catch(() => false),
    false,
    "orphan store deleted",
  );
  assert.ok(
    await fs.stat(live).then(() => true).catch(() => false),
    "live store kept",
  );
  await fs.rm(home, { recursive: true, force: true });
});
