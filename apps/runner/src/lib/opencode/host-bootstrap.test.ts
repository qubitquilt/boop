// Regression test for the 2026-11-12 expert-dispatch outage.
//
// The review Job runs with a read-only root filesystem and
// $HOME=/home/runner on that read-only layer. The embedded OpenCode
// host bootstraps its global directories (config, data, cache, state)
// from the XDG variables, falling back to $HOME, and mkdirs them when
// its Global layer is acquired. On the Job pod that bootstrap mkdir of
// ~/.config/opencode failed and every expert call died with ENOENT
// before a model was reached. global-dirs.ts redirects the XDG roots
// to writable scratch before the SDK's module graph evaluates.
//
// node --test runs each test file in its own process, so the HOME
// override below is isolated to this file. The host chain is
// dynamic-imported only after the override is in place, which is the
// ordering the guard relies on: the redirect must exist before
// @opencode/util snapshots the XDG variables at ITS module load.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { startUpstream } from "./loop_upstream_test_helpers.ts";
import type { Host } from "./host.ts";

test("the host builds its globals with an unreachable $HOME", async () => {
  const savedHome = process.env.HOME;
  const xdgNames = [
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
  ] as const;
  const savedXdg = xdgNames.map((name) => [name, process.env[name]] as const);

  // The pod condition: $HOME points at a directory that cannot be
  // created (the read-only rootfs), and no XDG variable is set.
  process.env.HOME = "/nonexistent-home-boophr";
  for (const name of xdgNames) delete process.env[name];

  const upstream = await startUpstream(() => ({
    kind: "text",
    text: "probe",
  }));

  let host: Host | null = null;
  try {
    const { createHost, SessionRegistry } = await import("./host.ts");
    const locationDirectory = await fs.mkdtemp(
      path.join(os.tmpdir(), "boop-host-bootstrap-"),
    );
    host = await createHost({
      providerID: "openrouter",
      apiKey: "probe-key",
      baseURL: upstream.baseURL,
      model: "openrouter/auto",
      protocol: "",
      databasePath: path.join(locationDirectory, "opencode.db"),
      locationDirectory,
      registry: new SessionRegistry(),
      onError: () => undefined,
    });
    // The assertion is the create itself: without the redirect, the
    // Global layer's bootstrap mkdir of $HOME/.config/opencode throws
    // ENOENT here and the test never reaches this line.
    assert.ok(host, "host built");
  } finally {
    await host?.close().catch(() => undefined);
    await upstream.close().catch(() => undefined);
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    for (const [name, value] of savedXdg) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
