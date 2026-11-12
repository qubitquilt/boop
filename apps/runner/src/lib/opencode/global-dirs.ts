// Writable roots for the embedded OpenCode host's global directories.
//
// OpenCode roots its global state at the XDG base directories and
// falls back to $HOME when they are unset (@opencode/util's
// global-roots: XDG_CONFIG_HOME || ~/.config, and so on for data,
// cache, and state). The host bootstrap mkdirs every one of those
// directories when its Global layer is acquired, and it reads the
// XDG variables at @opencode/util's module load.
//
// The review Job runs with a read-only root filesystem and
// $HOME=/home/runner on that read-only layer, so the bootstrap mkdir
// of ~/.config/opencode fails and every expert call dies before a
// model is reached (PR #973's reviews: "ENOENT ... mkdir
// '/home/runner/.config/opencode'", all experts, zero findings). The
// database path is already redirected to scratch (llm/host.ts build);
// the globals were not.
//
// This module redirects the globals to writable scratch. It must be
// imported before any module that pulls @opencode/*, because ESM
// evaluates imports in order and @opencode/util snapshots the XDG
// variables at ITS module load. lib/opencode/host.ts imports it as
// its first statement for that reason; do not reorder that file's
// imports.
//
// Preset variables win. A local dev loop or a bench container that
// already points XDG somewhere writable keeps its target. The root
// follows BOOP_OPENCODE_LOCATION when set (the same scratch the
// database lands in) and falls back to a tmp-rooted directory, which
// the Job mounts as an emptyDir.

import os from "node:os";
import path from "node:path";

/** The four XDG variables OpenCode's global roots are derived from. */
const XDG_VARS = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"] as const;

/**
 * opencodeGlobalRoot resolves the scratch root the globals move to.
 * BOOP_OPENCODE_LOCATION (the host's own scratch, set by the runner
 * or mkdtemp'd in llm/host.ts) wins; the fallback is tmp-rooted so
 * the redirect never depends on $HOME being writable.
 */
export function opencodeGlobalRoot(
  env: Record<string, string | undefined>,
): string {
  const configured = (env.BOOP_OPENCODE_LOCATION ?? "").trim();
  if (configured) return configured;
  return path.join(os.tmpdir(), "boop-opencode-globals");
}

/**
 * applyOpencodeGlobalDirs sets the four XDG variables when their
 * target is not already chosen. Pure over the env object it is
 * handed, so the import-time side effect on process.env and the
 * tests share one implementation.
 */
export function applyOpencodeGlobalDirs(
  env: Record<string, string | undefined>,
): { root: string; dirs: Record<(typeof XDG_VARS)[number], string> } {
  const root = opencodeGlobalRoot(env);
  const dirs = {
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_STATE_HOME: path.join(root, "state"),
  } satisfies Record<(typeof XDG_VARS)[number], string>;
  for (const name of XDG_VARS) {
    if (!env[name]) env[name] = dirs[name];
  }
  return { root, dirs };
}

// Import-time side effect: the redirect has to be in place before
// @opencode/util's module body reads the XDG variables, which is the
// moment any module importing @opencode/* evaluates. host.ts imports
// this module first; every other path to the SDK goes through it.
applyOpencodeGlobalDirs(process.env);
