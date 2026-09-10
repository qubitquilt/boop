// Tests for the BOOP_HOME path convention (scripts/paths.ts).
//
// Contract:
//   - default home is ~/.boop
//   - $BOOP_HOME overrides it (tilde-expanded)
//   - run dirs resolve to
//     <home>/reviews/<org>-<repo>/<pr#>/<sha>/{workdir,output}
//   - ensureReviewDirs creates both dirs and is idempotent

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  expandTilde,
  boopHome,
  reviewRunDirs,
  ensureReviewDirs,
} from "./paths.ts";

const fakeHome = () => fs.mkdtemp(path.join(os.tmpdir(), "boop-paths-home-"));

test("boopHome: defaults to ~/.boop", async () => {
  const home = await fakeHome();
  assert.equal(boopHome({}, home), path.join(home, ".boop"));
  // Empty-string env values fall back to the default too.
  assert.equal(boopHome({ BOOP_HOME: "" }, home), path.join(home, ".boop"));
  assert.equal(boopHome({ BOOP_HOME: "   " }, home), path.join(home, ".boop"));
  await fs.rm(home, { recursive: true, force: true });
});

test("boopHome: BOOP_HOME overrides and tilde-expands", async () => {
  const home = await fakeHome();
  const abs = path.join(home, "custom-root");
  assert.equal(boopHome({ BOOP_HOME: abs }, home), abs);
  assert.equal(
    boopHome({ BOOP_HOME: "~/.boop-alt" }, home),
    path.join(home, ".boop-alt"),
  );
  await fs.rm(home, { recursive: true, force: true });
});

test("expandTilde: ~, ~/x, and prefix-free passthrough", async () => {
  const home = "/users/operator";
  assert.equal(expandTilde("~", home), home);
  assert.equal(expandTilde("~/.boop", home), path.join(home, ".boop"));
  assert.equal(expandTilde("/abs/path", home), "/abs/path");
  // A relative path is not tilde-expanded (and a mid-string ~ is
  // not a home reference).
  assert.equal(expandTilde("rel/~weird", home), "rel/~weird");
});

test("reviewRunDirs: convention layout <home>/reviews/<org>-<repo>/<pr#>/<sha>/{workdir,output} + <pr#>/meta", async () => {
  const home = await fakeHome();
  const dirs = reviewRunDirs(
    { owner: "acme", repo: "test", number: 123, headSha: "abc123" },
    {},
    home,
  );
  const boopHomeDir = path.join(home, ".boop");
  assert.equal(dirs.home, boopHomeDir);
  assert.equal(
    dirs.runDir,
    path.join(boopHomeDir, "reviews", "acme-test", "123", "abc123"),
  );
  assert.equal(dirs.workdir, path.join(dirs.runDir, "workdir"));
  assert.equal(dirs.output, path.join(dirs.runDir, "output"));
  // meta is shared across all runs of the PR: it lives above the
  // SHA dir, so a different head SHA keeps the same meta dir.
  assert.equal(dirs.metaDir, path.join(boopHomeDir, "reviews", "acme-test", "123", "meta"));
  const other = reviewRunDirs(
    { owner: "acme", repo: "test", number: 123, headSha: "def456" },
    {},
    home,
  );
  assert.equal(other.metaDir, dirs.metaDir);
  await fs.rm(home, { recursive: true, force: true });
});

test("reviewRunDirs: same inputs resolve the same dirs (idempotency contract)", async () => {
  const home = await fakeHome();
  const ref = { owner: "acme", repo: "test", number: 123, headSha: "abc123" };
  const a = reviewRunDirs(ref, {}, home);
  const b = reviewRunDirs(ref, {}, home);
  assert.equal(a.workdir, b.workdir);
  assert.equal(a.output, b.output);
  assert.equal(a.metaDir, b.metaDir);
  // A different head SHA gets a different run dir.
  const c = reviewRunDirs({ ...ref, headSha: "def456" }, {}, home);
  assert.notEqual(a.runDir, c.runDir);
  await fs.rm(home, { recursive: true, force: true });
});

test("ensureReviewDirs: creates all dirs, idempotent on re-run", async () => {
  const home = await fakeHome();
  const dirs = reviewRunDirs(
    { owner: "acme", repo: "test", number: 123, headSha: "abc123" },
    {},
    home,
  );
  await ensureReviewDirs(dirs);
  const stat = async (p: string) => (await fs.stat(p)).isDirectory();
  assert.ok(await stat(dirs.workdir));
  assert.ok(await stat(dirs.output));
  assert.ok(await stat(dirs.metaDir));
  // Second call must not throw (no EEXIST) and must not wipe
  // pre-existing content — that content is what makes re-runs
  // resumable.
  const marker = path.join(dirs.workdir, "expert-progress.json");
  await fs.writeFile(marker, "{}");
  const narrative = path.join(dirs.metaDir, "pr-narrative.md");
  await fs.writeFile(narrative, "prior narrative");
  await ensureReviewDirs(dirs);
  assert.equal(await fs.readFile(marker, "utf8"), "{}");
  // The meta dir's existing content survives — it is shared
  // across runs and never wiped by dir setup.
  assert.equal(await fs.readFile(narrative, "utf8"), "prior narrative");
  await fs.rm(home, { recursive: true, force: true });
});
