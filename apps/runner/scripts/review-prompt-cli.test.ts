import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { reviewRunDirs } from "./paths.ts";

const script = fileURLToPath(new URL("./review.ts", import.meta.url));

test("prompt CLI handles filters, artifacts, and errors without credentials", async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "boop-prompt-cli-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = { ...process.env, BOOP_HOME: home, OPENROUTER_API_KEY: "", PATH: "" };
  const pr = { owner: "org", repo: "repo", number: 1, headSha: "abc" };
  const out = reviewRunDirs(pr, env).output;
  await fs.mkdir(out, { recursive: true });
  await fs.writeFile(path.join(out, "artifact.manifest.json"), JSON.stringify({
    pr, run: { reviewId: "run", finishedAt: "2026-01-01T00:00:00Z" },
  }));
  await fs.writeFile(path.join(out, "findings.json"), JSON.stringify({
    posted: [{ id: "kept", title: "Keep" }],
    rejected: [{ id: "dropped", title: "Drop", rejected_reason: "rejected" }],
  }));
  const run = (...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", script, ...args], { env, encoding: "utf8" });
  const all = run("prompt", "org/repo#1", "--all");
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /Coverage: 2 of 2 findings/);
  assert.match(all.stdout, /ID: dropped/);
  assert.equal(all.stdout, run("prompt", "--out", out, "--include", "all").stdout);
  assert.match(run("prompt", "org/repo#1").stdout, /Coverage: 1 of 2 findings/);
  const missingInput = run("prompt");
  assert.equal(missingInput.status, 2);
  assert.match(missingInput.stderr, /usage: boop-local prompt/);
  for (const args of [["prompt", "bad"], ["prompt", "org/repo#1", "--include", "posted"], ["prompt", "org/repo#1", "--include"], ["review", "org/repo#1", "--all"], ["prompt", "org/repo#1", "--unknown"]]) {
    assert.equal(run(...args).status, 2, args.join(" "));
  }
  for (const [flag, ...values] of [
    ["--model", "model"], ["--mode", "local"], ["--workdir", "/tmp/work"],
    ["--rerun-full"], ["--rerun-partial"], ["--preview"], ["--no-tui"], ["--verbose"],
  ] as const) {
    const result = run("prompt", "org/repo#1", flag, ...values);
    assert.equal(result.status, 2, flag);
    assert.equal(result.stdout, "", flag);
    assert.ok(result.stderr.includes(`${flag} is only valid for review`), result.stderr);
  }
  assert.equal(run("prompt", "org/repo#2").status, 1);
  const mismatch = run("prompt", "org/repo#2", "--out", out);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /artifact is for org\/repo#1, not org\/repo#2/);
  await fs.mkdir(path.join(out, "summary.md"));
  const unreadable = run("prompt", "--out", out);
  assert.equal(unreadable.status, 1);
  assert.equal(unreadable.stdout, "");
  assert.match(unreadable.stderr, /EISDIR/);
  await fs.rmdir(path.join(out, "summary.md"));
  await fs.writeFile(path.join(out, "artifact.manifest.json"), "{bad");
  const corrupt = run("prompt", "org/repo#1");
  assert.equal(corrupt.status, 1);
  assert.match(corrupt.stderr, /invalid JSON.*artifact\.manifest\.json/);
  assert.doesNotMatch(corrupt.stderr, /run .* first/);
});
