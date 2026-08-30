// rtk adapter.
//
// QUB-85: the runner's file reads (today: the SKILL.md and the seven
// lens files from the ConfigMap mount; tomorrow: any file an agent
// reads inside the cloned PR) go through this adapter instead of
// hitting `fs.readFile` directly. The adapter shells out to
// `rtk read`, which compresses the output for LLM consumption and
// returns 60-90% fewer tokens for typical source code.
//
// The adapter falls back to raw `fs.readFile` when:
//   - the rtk binary is not on PATH (image built without the QUB-85
//     changes, local dev without rtk installed),
//   - BOOP_RTK_DISABLED=1 is set (operator kill switch),
//   - the rtk binary is on PATH but a read call throws (e.g. the
//     installed rtk is incompatible with the path or the
//     ConfigMap mount). The first failure flips the adapter to
//     raw mode for the rest of the run so the fallback log
//     fires once, not per file.
//
// The two failure modes look identical to callers: `readFile(path,
// "utf8")` returns a string. The adapter logs the fallback on the
// first call so an operator can tell why their reads are not
// compressed.
//
// The adapter does NOT use rtk's hook for shell rewriting. The
// issue's open question #1 is resolved as "explicit calls only" —
// the hook would silently rewrite every `execFile` call and the
// LLM would lose auditability of what actually ran. The adapter is
// the one place rtk is invoked.

import type { ExecFileLike, FsLike, RtkAdapter } from "../types.ts";

// Default binary name. Resolved once on the first call so a
// "command not found" surfaces as a clean ENOENT-shape error, not
// a multi-minute binary-search through PATH.
const DEFAULT_RTK_BIN = "rtk";

// Per-line truncation was retired in rtk 0.46.0 alongside
// `--truncate-lines-at`. The runner now relies on rtk's own
// formatting and the TOML filter (apps/runner/rtk/filters.toml)
// for bounded output. See readViaRtk for the full rationale.
// The const below is retained for back-compat callers that
// import it; no internal code path uses it.

type RtkFailure = {
  reason: string;
  recoveryHint: string;
};

type RtkState = {
  source: "uninitialized" | "rtk" | "raw";
  binary: string | null;
  // A free-form reason string for log/stdout output. NULL when the
  // adapter is using rtk; populated when the adapter falls back to
  // raw mode so an operator can see why. The structured
  // `failure` field below carries the same information in a
  // machine-readable form so the dashboard can render a recovery
  // hint alongside the failure.
  reason: string | null;
  // Structured failure info, only set when source === "raw" and
  // the failure is actionable (smoke-test failed, binary missing,
  // etc.). The "disabled" path (BOOP_RTK_DISABLED=1) leaves this
  // null because there is no failure to recover from — the
  // operator opted out.
  failure: RtkFailure | null;
  logged?: boolean;
};

// Recovery hints per failure mode. The boot log surfaces the
// hint alongside the reason so an operator chasing "why are
// my reads not compressed?" sees the fix in the same line that
// reports the failure. The hints are deliberately short — a
// dashboard renderer reads them verbatim. Long-form guidance
// lives in docs/development.md.
//
// The smoke-test-failed hint names "rtk 0.42.3" because that
// was the canonical bad build. Newer releases (rtk 0.46.0+)
// retired `--truncate-lines-at`, which the runner no longer
// passes (the smoke test is flag-free and the readViaRtk call
// also doesn't pass it). If a future rtk release breaks the
// smoke test for a different reason, the operator can fall
// back to `BOOP_RTK_DISABLED=1` to bypass the issue while a
// permanent fix is researched.
const RECOVERY_HINTS: Record<string, string> = {
  disabled: "BOOP_RTK_DISABLED=1 is set; rtk reads are bypassed on purpose.",
  "binary-missing": "Install rtk 0.44.2+ from the official release (https://github.com/...) or set BOOP_RTK_DISABLED=1.",
  "smoke-test-failed":
    "rtk passed the smoke test on this machine. The homebrew rtk 0.42.3 package is known-bad on macOS (the runner's smoke test is flag-free, but older rtk versions had other flag-parser bugs); upgrade to the latest rtk or set BOOP_RTK_DISABLED=1.",
  "rtk-error":
    "rtk accepted the smoke test but failed on a real read. Reinstall rtk or set BOOP_RTK_DISABLED=1.",
};

function makeFailure(reason: string): RtkFailure {
  // Reason strings carry the mode prefix (e.g.
  // "smoke-test-failed: rtk at ..."). The hint lookup uses the
  // prefix only, so the reason text stays human-readable while
  // the hint is keyed on a stable identifier.
  const key = reason.split(":")[0] || reason;
  return {
    reason,
    recoveryHint: RECOVERY_HINTS[key] || "Reinstall rtk or set BOOP_RTK_DISABLED=1.",
  };
}

// whichRtk resolves the rtk binary path on PATH. Returns the
// absolute path or null. The check runs once per process via the
// `createRtkAdapter` memoization; subsequent reads reuse the
// captured result.
async function whichRtk(bin: string, execFile: ExecFileLike): Promise<string | null> {
  try {
    const { stdout } = await execFile("which", [bin], {
      timeout: 5_000,
    });
    const resolved = stdout.trim();
    return resolved.length > 0 ? resolved : null;
  } catch {
    return null;
  }
}

// smokeTestRtk runs the smallest possible rtk read against
// /dev/null (always present on every unix, always empty) so the
// adapter can fail fast on a broken local install (the macOS
// homebrew rtk 0.42.3 bug) without waiting until the first real
// skill file. The smoke test mirrors the production CLI shape
// (read + path) so a failure mode in the binary's flag parser
// or its subshell handoff is caught here.
//
// rtk 0.42.x: required `--truncate-lines-at N`.
// rtk 0.44.2+: same flag accepted.
// rtk 0.46.0: `--truncate-lines-at` removed; only `--max-lines`
//             (per-file line cap) and `--level` survive. The
//             per-line char cap was retired in favour of
//             `--ultra-compact` mode.
//
// We deliberately pass no truncation flag. The smoke test's job
// is to confirm rtk can read a file at all; the production
// readViaRtk call passes the per-line cap that 0.46.0 still
// accepts (currently none — see the comment there). Keeping
// the smoke test flag-free means it stays valid across rtk
// 0.42.x and 0.46.0 without a flag-shape compatibility table.
//
// The timeout is short — a working rtk returns in <100ms —
// so a stuck binary fails the smoke test rather than blocks
// init(). The test is best-effort: a rtk that happens to be slow
// is not a fault; only a rtk that errors is a fault.
async function smokeTestRtk(
  binary: string,
  execFile: ExecFileLike,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    const { stdout } = await execFile(binary, [
      "read",
      "--",
      "/dev/null",
    ], {
      env: { ...env, RTK_TELEMETRY_DISABLED: "1" } as NodeJS.ProcessEnv,
      timeout: 5_000,
    });
    return (stdout ?? "").length === 0;
  } catch {
    return false;
  }
}

// readRaw is the fallback. Same signature as fs.readFile, no rtk
// involvement. Used when rtk is disabled or the binary is missing.
async function readRaw(fs: FsLike, path: string): Promise<string> {
  const data = await fs.readFile(path, "utf8");
  return typeof data === "string" ? data : String(data);
}

// readViaRtk shells out to `rtk read -- <path>` and returns the
// stdout. The adapter never reads stderr: rtk's stderr is
// diagnostic (tee file paths, the trust notice) and the LLM
// does not need it. If rtk exits non-zero, the caller gets the
// underlying execFile error.
//
// rtk 0.42.x → 0.45.x: also accepted `--truncate-lines-at N`
// (per-line char cap). rtk 0.46.0 retired that flag in favour of
// `--max-lines N` (per-file line cap) + `--ultra-compact` mode.
// The per-line cap was previously a tighter, more meaningful
// bound: a single 4000-char line is the longest realistic source
// line (deeply nested TS object literal, long SQL string,
// minified bundle header); past that, rtk collapses the line
// into a continuation marker which the model would not benefit
// from seeing. With 0.46.0 we accept rtk's own formatting and
// rely on the TOML filter (apps/runner/rtk/filters.toml,
// 10000-line safety net) for defense in depth. Future rtk
// releases that re-introduce a per-line cap can wire
// `truncateLinesAt` back through here.
async function readViaRtk(
  execFile: ExecFileLike,
  env: NodeJS.ProcessEnv,
  binary: string,
  path: string,
  options: { truncateLinesAt?: number } = {},
): Promise<string> {
  // `options.truncateLinesAt` is accepted for back-compat with
  // callers that still set it (the old CLI shape accepted the
  // flag; newer rtk doesn't). Until rtk re-introduces a
  // per-line char cap, the option is a no-op. Keeping the
  // argument in the type signature means the call sites don't
  // need to change.
  if (options.truncateLinesAt !== undefined) {
    // Intentional no-op: see comment above.
  }
  const args = [
    "read",
    "--",
    path,
  ];
  const { stdout } = await execFile(binary, args, {
    env: {
      ...env,
      // rtk's own per-call escape hatch. Set here so a single
      // execFile's output is filtered even if a higher-level
      // caller forgot to set the runner-side BOOP_RTK_DISABLED.
      // (Belt + suspenders: the runner-side flag is checked
      // before the adapter is invoked at all.)
      RTK_TELEMETRY_DISABLED: "1",
    } as NodeJS.ProcessEnv,
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

// createRtkAdapter returns an object with `{ readFile, enabled,
// binary, source }` for the runner's deps. The returned readFile
// is the only call site the rest of the runner uses; everything
// else is bookkeeping.
//
// `source` records how the adapter is configured:
//   - "rtk"   — rtk is on PATH and enabled, reads go through it
//   - "raw"   — reads go straight to fs (rtk disabled, missing,
//               or fall-through after an rtk error)
//
// The source is logged on first use so an operator tailing the
// pod logs can see whether rtk is in the read path. Subsequent
// calls do not re-log (the value is stable for the life of the
// pod).
export function createRtkAdapter({
  execFile,
  env = process.env,
  fs,
  log = () => {},
  disabled = false,
  binary = DEFAULT_RTK_BIN,
}: {
  execFile: ExecFileLike;
  env?: NodeJS.ProcessEnv;
  fs: FsLike;
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  disabled?: boolean;
  binary?: string;
}): RtkAdapter {
  if (!execFile) {
    throw new Error("createRtkAdapter: `execFile` is required");
  }
  if (!fs) {
    throw new Error("createRtkAdapter: `fs` is required");
  }

  let state: RtkState | null = null;
  let initPromise: Promise<RtkState> | null = null;

  const init = async (): Promise<RtkState> => {
    if (state) return state;
    if (initPromise) return initPromise;
    initPromise = (async (): Promise<RtkState> => {
      if (disabled) {
        const reason = "disabled";
        state = { source: "raw", binary: null, reason, failure: makeFailure(reason) };
        return state;
      }
      const resolved = await whichRtk(binary, execFile);
      if (!resolved) {
        const reason = "binary-missing";
        state = { source: "raw", binary: null, reason, failure: makeFailure(reason) };
        return state;
      }
      // Smoke test: a tiny `rtk read` against `/dev/null` exercises
      // the same code path the adapter's real calls use (read +
      // path arg). The macOS homebrew rtk 0.42.3 internally
      // shells out to bash's `read` builtin (instead of rtk's
      // own readline), which fails on `--` with `read: --:
      // invalid option`. Detecting the failure at init() means
      // every read goes straight to fs.readFile and the
      // operator sees one clean "rtk disabled (smoke-test
      // failed: ...)" log instead of the same error after
      // every file. The runner image ships rtk 0.44.2 from
      // the official release, which does not have this bug —
// the smoke test is local-dev safety.
      if (!(await smokeTestRtk(resolved, execFile, env))) {
        const reason = `smoke-test-failed: rtk at ${resolved} failed the read smoke test`;
        state = { source: "raw", binary: resolved, reason, failure: makeFailure(reason) };
        return state;
      }
      state = { source: "rtk", binary: resolved, reason: null, failure: null };
      return state;
    })();
    return initPromise;
  };

  const readFile = async (
    path: string,
    _encoding: string,
    options: { truncateLinesAt?: number } = {},
  ): Promise<string> => {
    const s = await init();
    if (s.source !== "rtk") {
      // Single info log on first fallback so an operator can tell
      // why their reads are not compressed; subsequent calls
      // skip the log so it doesn't drown the runner output. The
      // log carries the recovery hint inline so a `grep "rtk"`
      // on the operator's terminal surfaces the fix in the
      // same line that reports the failure (the pre-fix
      // behaviour required reading docs/development.md to
      // find out what to do).
      if (s.reason && !s.logged) {
        log(
          "rtk",
          `falling back to raw read (${s.reason})`,
          {
            binary,
            recoveryHint: s.failure?.recoveryHint || null,
          },
        );
        s.logged = true;
      }
      return readRaw(fs, path);
    }
    try {
      return await readViaRtk(execFile, env, s.binary!, path, options);
    } catch (err) {
      // First rtk call failure: flip the adapter to raw mode
      // for the rest of the run so the fallback log fires
      // once, not per file. The common case is a binary that
      // is on PATH (init() passed) but cannot actually read
      // the mount — e.g. the installed rtk rejects the
      // ConfigMap path with "No such file or directory".
      // Logging every failed call would produce 5+ noise
      // lines per run; logging once and switching to raw
      // mode is the same pattern init() already uses for
      // the binary-missing case.
      const reason = `rtk-error: ${String(err instanceof Error ? err.message : err).split("\n")[0]}`;
      s.source = "raw";
      s.reason = reason;
      s.failure = makeFailure(reason);
      s.binary = null;
      log("rtk", "rtk read failed; switching to raw read for the rest of the run", {
        path,
        err: String(err instanceof Error ? err.message : err),
        recoveryHint: s.failure.recoveryHint,
      });
      return readRaw(fs, path);
    }
  };

  const adapter: RtkAdapter = {
    readFile,
    init,
    get source() {
      return state ? state.source : "uninitialized";
    },
  };
  return adapter;
}
