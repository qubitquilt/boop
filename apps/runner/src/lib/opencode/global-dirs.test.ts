// Tests for the XDG redirect that keeps the embedded OpenCode host's
// global directories off the read-only $HOME of the review Job.
//
// The import-time side effect on process.env is not what these
// assert: the pure functions are, because the redirect's correctness
// lives in the values it computes and in never overriding a preset
// target. The ordering contract (this module before any @opencode
// import) is enforced by host.ts's import position and documented on
// both modules.

import { test } from "node:test";
import assert from "node:assert/strict";

import { applyOpencodeGlobalDirs, opencodeGlobalRoot } from "./global-dirs.ts";

test("opencodeGlobalRoot prefers BOOP_OPENCODE_LOCATION", () => {
  assert.equal(opencodeGlobalRoot({ BOOP_OPENCODE_LOCATION: "/scratch/opencode" }), "/scratch/opencode");
});

test("opencodeGlobalRoot falls back to a tmp-rooted directory", () => {
  const root = opencodeGlobalRoot({});
  assert.ok(root.startsWith("/tmp/") || root.startsWith("/var/folders/"), `root should be tmp-rooted, got ${root}`);
  assert.equal(opencodeGlobalRoot({ BOOP_OPENCODE_LOCATION: "  " }), root);
});

test("applyOpencodeGlobalDirs redirects all four XDG variables under the root", () => {
  const env: Record<string, string | undefined> = {};
  const { root, dirs } = applyOpencodeGlobalDirs(env);
  assert.equal(env.XDG_CONFIG_HOME, `${root}/config`);
  assert.equal(env.XDG_DATA_HOME, `${root}/data`);
  assert.equal(env.XDG_CACHE_HOME, `${root}/cache`);
  assert.equal(env.XDG_STATE_HOME, `${root}/state`);
  assert.equal(dirs.XDG_CONFIG_HOME, env.XDG_CONFIG_HOME);
  // No XDG variable may keep pointing at the read-only $HOME tree.
  for (const value of Object.values(env)) {
    assert.ok(!String(value).startsWith("/home/"), `redirected value must not live under $HOME: ${value}`);
  }
});

test("applyOpencodeGlobalDirs roots all four XDG paths at BOOP_OPENCODE_LOCATION", () => {
  const env: Record<string, string | undefined> = {
    BOOP_OPENCODE_LOCATION: "/scratch/opencode",
  };
  const expected = {
    XDG_CONFIG_HOME: "/scratch/opencode/config",
    XDG_DATA_HOME: "/scratch/opencode/data",
    XDG_CACHE_HOME: "/scratch/opencode/cache",
    XDG_STATE_HOME: "/scratch/opencode/state",
  } as const;
  const { root, dirs } = applyOpencodeGlobalDirs(env);
  assert.equal(root, "/scratch/opencode");
  // The configured root must reach the applied variables and the
  // returned dirs, not just the resolver: a propagation regression
  // falls back to the tmp root here and fails these assertions.
  for (const name of Object.keys(expected) as (keyof typeof expected)[]) {
    assert.equal(env[name], expected[name], `${name} sits under the configured root`);
  }
  assert.deepEqual(dirs, expected);
});

test("applyOpencodeGlobalDirs never overrides a preset XDG target", () => {
  // All four get a distinct non-empty preset, so overwriting any one
  // of them fails here rather than passing on an empty fixture.
  const presets = {
    XDG_CONFIG_HOME: "/existing/config",
    XDG_DATA_HOME: "/existing/data",
    XDG_CACHE_HOME: "/existing/cache",
    XDG_STATE_HOME: "/existing/state",
  } as const;
  const env: Record<string, string | undefined> = { ...presets };
  applyOpencodeGlobalDirs(env);
  for (const name of Object.keys(presets) as (keyof typeof presets)[]) {
    assert.equal(env[name], presets[name], `${name} kept its preset target`);
  }
});

test("applyOpencodeGlobalDirs fills a variable set to the empty string", () => {
  // An empty string reads as unset and is filled, like the others.
  const env: Record<string, string | undefined> = { XDG_DATA_HOME: "" };
  const { dirs } = applyOpencodeGlobalDirs(env);
  assert.equal(env.XDG_DATA_HOME, dirs.XDG_DATA_HOME);
  assert.equal(env.XDG_CONFIG_HOME, dirs.XDG_CONFIG_HOME);
  assert.equal(env.XDG_CACHE_HOME, dirs.XDG_CACHE_HOME);
  assert.equal(env.XDG_STATE_HOME, dirs.XDG_STATE_HOME);
});

test("applyOpencodeGlobalDirs is idempotent", () => {
  const env: Record<string, string | undefined> = {};
  const first = applyOpencodeGlobalDirs(env);
  const second = applyOpencodeGlobalDirs(env);
  assert.deepEqual(second, first);
  assert.equal(env.XDG_CONFIG_HOME, first.dirs.XDG_CONFIG_HOME);
});
