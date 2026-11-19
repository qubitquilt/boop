// BOOP-8: setup manifest reader.
//
// The runner reads `<repoDir>/.boop/setup.yaml` at Job start and
// runs the declared setup steps before the review. Cached output
// lives at `<repoDir>/.boop-cache/` (BOOP-14 onward, the PVC
// caches across Job restarts; pre-BOOP-14 the cache lives on the
// throwaway clone and is rebuilt on every run). Re-runs hit the
// cache when the listed `cache_key_files` are unchanged.
//
// Schema (version: 1):
//
//   version: 1
//   env:
//     NODE_ENV: production
//   setup:
//     - name: install
//       run: pnpm install --frozen-lockfile
//       cache_key_files:
//         - pnpm-lock.yaml
//       timeout: 300000
//   test:
//     - name: unit
//       run: pnpm test
//       cache_key_files:
//         - pnpm-lock.yaml
//
// `setup[]` runs at clone time, before the review starts. `test[]`
// is surfaced to the LLM tool surface (the narrator sees a
// `<available-tests>` block listing each test's name + command) so
// the model picks which to run via `run_command`.
//
// Retry contract (applies to every `setup[]` step; BOOP-8).
// Only a **spawn-layer** failure — the `execFile` call rejects
// before the child runs (EAGAIN / ECONNRESET / EPIPE, e.g. a
// registry blip during `pnpm install`) — is retried, up to
// SETUP_STEP_RETRY_ATTEMPTS (default 3) times with exponential
// backoff: SETUP_STEP_RETRY_BACKOFF_MIN_MS (500ms) doubling each
// attempt, capped at SETUP_STEP_RETRY_BACKOFF_MAX_MS (8s). Three
// attempts means two inter-attempt sleeps (500ms → 1s); the
// ladder continues 2s, 4s … if the budget grows. **Never
// retried:** a non-zero exit code, a killed child (the step
// timeout fired), or a stdout overrun
// (ERR_CHILD_PROCESS_STDIO_MAXBUFFER) — the step ran and produced
// an answer the operator must see. The budget is small so a real
// failure surfaces quickly. A manifest step's own `timeout`
// (clamped to SETUP_STEP_MAX_TIMEOUT_MS) bounds each attempt, so
// a large declared timeout multiplies across the retries and can
// approach the runner's Job ceiling — keep declared timeouts
// modest. This is the public `.boop/setup.yaml` contract;
// setupStepRetryBackoffMs below is the one formula.
//
// Security: the manifest itself is on the read_file denylist (see
// tools.ts `READ_FILE_DENYLIST`) — a prompt-injected PR must not
// be able to edit the manifest mid-review.

import path from "node:path";
import { AFFECTED_FILES_CAP } from "./tokenade_affected_tests.ts";
import { INDEX_STATE_DIRS } from "./tokenade_index.ts";
import type { Ctx, ExecFileLike, FsLike } from "../types.ts";

// parseSetupYaml is a small YAML subset parser scoped to the
// `.boop/setup.yaml` schema. It is deliberately separate from the
// `agents.yaml` parser in agents_config.ts because the manifest
// shape (lists of objects with nested key/value mappings) is
// broader than what agents.yaml's parser supports. The parser
// handles:
//
//   - top-level scalars (version: 1)
//   - top-level mappings (env: { key: value })
//   - lists of scalars (- item)
//   - lists of objects (- key: value with arbitrary nesting)
//
// It does NOT handle:
//   - anchors / references
//   - multi-line scalars (block scalars with | / >)
//   - flow-style collections ({a, b} or [a, b])
//   - mixed indentation or tabs
//
// Returns null on any parse failure so the caller can fall back
// to EMPTY_MANIFEST.
function parseSetupYaml(raw: string): unknown {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => {
      // Strip trailing comments (preserve `#` inside quoted
      // strings — but the manifest contract avoids those).
      const hashIdx = l.indexOf("#");
      return hashIdx >= 0 ? l.slice(0, hashIdx) : l;
    });
  // Tokenise into (indent, content) pairs, skipping blanks.
  const tokens: Array<{ indent: number; content: string }> = [];
  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    const indentMatch = rawLine.match(/^(\s*)/);
    const indent = indentMatch?.[1]?.length ?? 0;
    if (indent % 2 !== 0) return null;
    const content = rawLine.slice(indent);
    tokens.push({ indent, content });
  }
  if (tokens.length === 0) return null;
  // Parse starting at the root level. Each call returns the
  // parsed value plus the index of the next unconsumed token;
  // the manifest only needs the value, so unwrap here.
  const block = parseBlock(tokens, 0, -1);
  if (block === null) return null;
  return block.value;
}

// parseBlock parses tokens from `start` until a token at indent
// <= `minIndent` is encountered (or tokens are exhausted). The
// first token must be at indent `minIndent + 2` (the indent step
// is always 2). The first token decides whether the block is a
// mapping or a list.
function parseBlock(
  tokens: Array<{ indent: number; content: string }>,
  start: number,
  minIndent: number,
): { value: unknown; next: number } | null {
  if (start >= tokens.length) return null;
  const first = tokens[start]!;
  if (first.indent <= minIndent) return null;
  const blockIndent = first.indent;
  if (first.content.startsWith("- ")) {
    return parseList(tokens, start, blockIndent);
  }
  return parseMapping(tokens, start, blockIndent);
}

function parseMapping(
  tokens: Array<{ indent: number; content: string }>,
  start: number,
  blockIndent: number,
): { value: Record<string, unknown>; next: number } | null {
  const map: Record<string, unknown> = {};
  let i = start;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.indent < blockIndent) break;
    if (tok.indent > blockIndent) {
      // Stray deeper indent — the caller expected blockIndent;
      // a deeper token here is malformed.
      return null;
    }
    const colonIdx = tok.content.indexOf(":");
    if (colonIdx < 0) return null;
    const key = tok.content.slice(0, colonIdx).trim();
    if (!key) return null;
    const valuePart = tok.content.slice(colonIdx + 1).trim();
    i++;
    if (!valuePart) {
      // Nested mapping or list at indent + 2.
      if (i >= tokens.length || tokens[i]!.indent !== blockIndent + 2) {
        map[key] = null;
        continue;
      }
      const child = parseBlock(tokens, i, blockIndent);
      if (child === null) return null;
      map[key] = child.value;
      i = child.next;
    } else {
      map[key] = parseScalar(valuePart);
    }
  }
  return { value: map, next: i };
}

function parseList(
  tokens: Array<{ indent: number; content: string }>,
  start: number,
  blockIndent: number,
): { value: unknown[]; next: number } | null {
  const arr: unknown[] = [];
  let i = start;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.indent < blockIndent) break;
    if (tok.indent > blockIndent) return null;
    if (!tok.content.startsWith("- ")) break;
    const item = tok.content.slice(2).trim();
    i++;
    if (item.includes(":")) {
      // Inline `key: value` on the same line as the dash, with
      // the rest of the object on subsequent lines at indent
      // blockIndent + 2 (the dash counts as 2 spaces of
      // visual indent).
      const obj: Record<string, unknown> = {};
      const colonIdx = item.indexOf(":");
      const k = item.slice(0, colonIdx).trim();
      const v = item.slice(colonIdx + 1).trim();
      if (v) {
        obj[k] = parseScalar(v);
      } else {
        obj[k] = null;
      }
      // The rest of the object lives at blockIndent + 2. If the
      // next token is at exactly that indent AND is a
      // mapping-key shape (no `- ` prefix), absorb it.
      while (
        i < tokens.length &&
        tokens[i]!.indent === blockIndent + 2 &&
        !tokens[i]!.content.startsWith("- ")
      ) {
        const childTok = tokens[i]!;
        const childColon = childTok.content.indexOf(":");
        if (childColon < 0) return null;
        const ck = childTok.content.slice(0, childColon).trim();
        const cv = childTok.content.slice(childColon + 1).trim();
        i++;
        if (cv) {
          obj[ck] = parseScalar(cv);
        } else {
          // Nested mapping/list — recurse at this deeper level.
          if (i < tokens.length && tokens[i]!.indent === blockIndent + 4) {
            const grand = parseBlock(tokens, i, blockIndent + 2);
            if (grand === null) return null;
            obj[ck] = grand.value;
            i = grand.next;
          } else {
            obj[ck] = null;
          }
        }
      }
      arr.push(obj);
    } else {
      arr.push(parseScalar(item));
    }
  }
  return { value: arr, next: i };
}

function parseScalar(value: string): unknown {
  if (value === "null" || value === "~" || value === "") return null;
  if (value === "true") return true;
  if (value === "false") return false;
  if ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  // Flow-style empty collections. The manifest contract allows
  // `setup: []` / `test: []` as a shorthand for "no entries";
  // anything else in flow style is rejected (the manifest
  // schema uses block style for everything else).
  if (value === "[]") return [];
  if (value === "{}") return {};
  if (/^-?\d+$/.test(value)) return Number.parseInt(value, 10);
  if (/^-?\d+\.\d+$/.test(value)) return Number.parseFloat(value);
  return value;
}

export const SETUP_MANIFEST_PATH = ".boop/setup.yaml";
export const SETUP_CACHE_DIR = ".boop-cache";
export const SETUP_MANIFEST_VERSION = 1;

// Step shape — same for `setup[]` and `test[]`. `depends_on` is
// accepted but the runner does not currently honour a topological
// sort (steps run in declared order, the first failure aborts).
// Future ticket can wire topological ordering without a schema
// change.
export type SetupStep = {
  name: string;
  run: string;
  depends_on?: string[];
  cache_key_files?: string[];
  timeout?: number;
};

export type SetupManifest = {
  version: number;
  env: Record<string, string>;
  setup: SetupStep[];
  test: SetupStep[];
};

// Empty manifest returned when the file is absent or fails to
// parse. The runner treats the empty manifest as "no setup steps,
// no tests, no env" — the standard behaviour before this ticket.
export const EMPTY_MANIFEST: SetupManifest = {
  version: SETUP_MANIFEST_VERSION,
  env: {},
  setup: [],
  test: [],
};

// loadSetupManifest reads `<repoDir>/.boop/setup.yaml` and
// returns the parsed manifest. Missing file = `EMPTY_MANIFEST`.
// Parse failure or shape mismatch logs an error and returns
// `EMPTY_MANIFEST` so a misconfigured manifest does not block
// reviews (the runner still runs, just without setup steps).
export async function loadSetupManifest(
  repoDir: string,
  fs: FsLike,
  errlog?: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): Promise<SetupManifest> {
  const manifestPath = path.join(repoDir, SETUP_MANIFEST_PATH);
  let raw: string | Buffer;
  try {
    raw = await fs.readFile(manifestPath, "utf8");
  } catch (err) {
    const code = (err as { code?: string })?.code;
    // F-3 fix: ENOENT is the deliberate "no manifest" boot state
    // and returns EMPTY_MANIFEST silently. Every other read error
    // (EACCES, EIO, EISDIR, ENOTDIR, ...) is a real failure that
    // the operator must see — a permissions error on the manifest
    // is not the same as "the manifest does not exist", and the
    // pre-fix fallback masked the difference. Re-throw after
    // logging so the fetchStage gate can mark the run as failed
    // (the runner still proceeds to clone-only review when the
    // clone + setup-manifest load happens at clone time; the
    // fetchStage caller decides whether to abort or continue).
    if (code === "ENOENT") {
      return { ...EMPTY_MANIFEST };
    }
    errlog?.("setup", "manifest read failed (not ENOENT)", {
      path: manifestPath,
      code,
      err: String(err instanceof Error ? err.message : err),
    });
    throw err;
  }
  const text = typeof raw === "string" ? raw : raw.toString("utf8");
  const parsed = parseSetupYaml(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    errlog?.("setup", "manifest parse failed (not a mapping)", {
      path: manifestPath,
    });
    return { ...EMPTY_MANIFEST };
  }
  const obj = parsed as Record<string, unknown>;
  const version = typeof obj.version === "number" ? obj.version : 0;
  if (version !== SETUP_MANIFEST_VERSION) {
    errlog?.("setup", "manifest version mismatch", {
      path: manifestPath,
      expected: SETUP_MANIFEST_VERSION,
      actual: version,
    });
    return { ...EMPTY_MANIFEST };
  }
  return {
    version,
    env: parseEnv(obj.env, manifestPath, errlog),
    setup: parseSteps(obj.setup, manifestPath, "setup", errlog),
    test: parseSteps(obj.test, manifestPath, "test", errlog),
  };
}

function parseEnv(
  v: unknown,
  manifestPath: string,
  errlog?: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): Record<string, string> {
  if (v == null) return {};
  if (typeof v !== "object" || Array.isArray(v)) {
    errlog?.("setup", "manifest env must be a mapping", { path: manifestPath });
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "string") {
      out[k] = val;
    } else if (typeof val === "number" || typeof val === "boolean") {
      out[k] = String(val);
    } else {
      errlog?.("setup", "manifest env value must be scalar", {
        path: manifestPath,
        key: k,
      });
    }
  }
  return out;
}

function parseSteps(
  v: unknown,
  manifestPath: string,
  field: "setup" | "test",
  errlog?: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): SetupStep[] {
  if (v == null) return [];
  if (!Array.isArray(v)) {
    errlog?.("setup", `manifest ${field} must be an array`, { path: manifestPath });
    return [];
  }
  const out: SetupStep[] = [];
  for (let i = 0; i < v.length; i++) {
    const entry = v[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errlog?.("setup", `manifest ${field}[${i}] must be a mapping`, { path: manifestPath });
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name : "";
    const run = typeof obj.run === "string" ? obj.run : "";
    if (!name || !run) {
      errlog?.("setup", `manifest ${field}[${i}] missing name or run`, {
        path: manifestPath,
      });
      continue;
    }
    out.push({
      name,
      run,
      depends_on: Array.isArray(obj.depends_on)
        ? obj.depends_on.filter((s): s is string => typeof s === "string")
        : undefined,
      cache_key_files: Array.isArray(obj.cache_key_files)
        ? obj.cache_key_files.filter((s): s is string => typeof s === "string")
        : undefined,
      timeout: typeof obj.timeout === "number" && obj.timeout > 0 ? obj.timeout : undefined,
    });
  }
  return out;
}

// runSetup runs each declared setup step in declaration order.
// Cache invalidation: a step is skipped when
// `<repoDir>/.boop-cache/<name>/<key>/.done` exists and is newer
// than every file in `cache_key_files`. The cache key is a hex
// SHA-256 of (mtime + size) for each key file, joined with `\n`.
// The hash is computed by the cheap `crypto`-module's createHash
// (no extra deps). Missing key files are skipped (a step whose
// only key file was renamed away still uses the previous key
// until something else invalidates).
//
// `stat` is the FS stat helper (mtimeMs + size). Production wires
// `fs.promises.stat`; tests inject a fake.
//
// `execFile` runs the step's `run` command via `/bin/sh -lc` so
// shell features (pipes, globs, env expansion) work the same way
// they do in CI. cwd is locked to repoDir, the manifest's `env`
// is merged into the spawned env, and the configured timeout (or
// SETUP_STEP_DEFAULT_TIMEOUT_MS) bounds the wall time.
//
// `cleanup` registers a cleanup hook that rm -rf's the cache dir
// on Job shutdown. pre-BOOP-14 the cache lives on the throwaway
// clone so this is redundant; BOOP-14 onward the cache survives
// across Jobs and the cleanup becomes a no-op (the next Job sees
// the same files and reuses them).
export const SETUP_STEP_DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
export const SETUP_STEP_MAX_TIMEOUT_MS = 30 * 60 * 1000;
// F-4 fix: retry budget for transient external failures inside a
// setup step (e.g. `pnpm install` hitting a registry 503). The
// stage-level `withRetry` in workflow.ts re-runs the entire
// fetchStage (including the slow `git clone` + `git fetch`) on a
// transient failure, which is wasteful when the failure was just a
// one-step registry hiccup. We keep the retry budget small (3
// attempts, exponential backoff) so a real setup failure still
// surfaces quickly. Backoff bounds mirror the OpenRouter retry
// loop's shape (min=500ms, max=8s) — large enough to ride out a
// brief registry blip, small enough that a hard failure doesn't
// eat the runner's 25-min Job ceiling.
export const SETUP_STEP_RETRY_ATTEMPTS = 3;
export const SETUP_STEP_RETRY_BACKOFF_MIN_MS = 500;
export const SETUP_STEP_RETRY_BACKOFF_MAX_MS = 8_000;

export type StatFn = (p: string) => Promise<{ mtimeMs: number; size: number }>;

export type HashLike = {
  update(s: string): HashLike;
  digest(enc: string): string;
};

export type RunSetupDeps = {
  fs: FsLike;
  execFile: ExecFileLike;
  stat: StatFn;
  repoDir: string;
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  errlog?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  // crypto.createHash — production wires the Node built-in.
  // Tests inject a fake to pin the hash inputs deterministically.
  createHash?: (alg: string) => HashLike;
  // Optional sleep override used by the F-4 retry path. Tests
  // inject a no-op (or a counter) to keep the retry wall time
  // deterministic; production falls through to setTimeout.
  sleep?: (ms: number) => Promise<void>;
};

export async function runSetup(
  manifest: SetupManifest,
  deps: RunSetupDeps,
): Promise<void> {
  if (manifest.setup.length === 0) {
    return;
  }
  deps.log?.("setup", "running setup steps", { count: manifest.setup.length });
  for (const step of manifest.setup) {
    await runSetupStep(step, manifest.env, deps);
  }
}

async function runSetupStep(
  step: SetupStep,
  manifestEnv: Record<string, string>,
  deps: RunSetupDeps,
): Promise<void> {
  const { repoDir, log, errlog } = deps;
  const keyFiles = step.cache_key_files ?? [];
  const key = await computeCacheKey(repoDir, keyFiles, deps);
  const cacheDir = path.join(repoDir, SETUP_CACHE_DIR, step.name, key);
  const doneMarker = path.join(cacheDir, ".done");

  if (await isCacheValid(doneMarker, keyFiles, deps)) {
    log?.("setup", "cache hit, skipping step", { name: step.name, key });
    return;
  }
  log?.("setup", "running step", {
    name: step.name,
    key,
    timeoutMs: clampTimeout(step.timeout),
  });
  await deps.fs.mkdir(cacheDir, { recursive: true });
  const timeoutMs = clampTimeout(step.timeout);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...manifestEnv,
    // Pin HOME so the spawned shell doesn't see the secret mounts.
    HOME: process.env.HOME,
  };
  // F-4 fix: retry transient execFile failures (process-layer
  // failures like ENOENT / spawn EAGAIN / EPIPE) up to
  // SETUP_STEP_RETRY_ATTEMPTS with exponential backoff. A
  // non-zero exit code is treated as a real setup failure (no
  // retry) because the stage ran and produced an answer; only
  // failures at the spawn / process layer are retryable. The
  // small retry budget keeps the total wall time well below the
  // runner's 25-min Job ceiling even with the default 5-min step
  // timeout — the worst case is `5min + 500ms + 5min + 1s +
  // 5min` = ~15min, which fits.
  const { stdout, stderr, exitCode } = await runStepWithRetry(
    step,
    { cwd: repoDir, env, timeout: timeoutMs, maxBuffer: 200_000 },
    deps,
  );
  if (exitCode !== 0) {
    errlog?.("setup", "step exited non-zero", {
      name: step.name,
      exitCode,
      stderrTail: stderr.slice(-2000),
    });
    throw new Error(`setup step '${step.name}' exited ${exitCode}`);
  }
  // Mark the cache as fresh. The .done file's mtime is the
  // signal isCacheValid checks against; we write the current
  // time so any newer key file invalidates the cache on the
  // next run.
  await deps.fs.writeFile(doneMarker, new Date().toISOString(), { mode: 0o644 });
  log?.("setup", "step finished", { name: step.name });
  // stdout / stderr are unused outside the exit-code check, but
  // keep them named to make the call site read clearly and to
  // surface them in future logging.
  void stdout;
  void stderr;
}

// runStepWithRetry invokes deps.execFile for the step's `run`
// command and retries transient process-layer failures
// (execFile-throws). Each attempt is bounded by `opts.timeoutMs`
// so the total wall time stays predictable.
//
// Exits are returned as-is (no retry on non-zero exit codes) —
// the stage ran and produced an answer; the operator chasing
// "why did the step fail?" sees the exit code + stderr tail in
// the run log. A transient process-layer failure is the only
// case the F-4 finding calls out: `pnpm install` against a
// registry 503 returns 503 in the spawn layer (the agent SDK
// sees EAI_AGAIN / ECONNRESET before the child exits), so the
// execFile call throws rather than returning exitCode != 0.
async function runStepWithRetry(
  step: SetupStep,
  execOpts: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number },
  deps: RunSetupDeps,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const { log, errlog } = deps;
  const max = SETUP_STEP_RETRY_ATTEMPTS;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= max; attempt++) {
    try {
      const out = await deps.execFile(
        "/bin/sh",
        ["-lc", step.run],
        execOpts,
      );
      return {
        stdout: String(out?.stdout || ""),
        stderr: String(out?.stderr || ""),
        exitCode: typeof out?.exitCode === "number" ? out.exitCode : 0,
      };
    } catch (err) {
      lastErr = err;
      const e = (err ?? {}) as {
        code?: unknown;
        killed?: unknown;
        signal?: unknown;
        stdout?: unknown;
        stderr?: unknown;
        nonRetryable?: unknown;
      };
      // Node's promisified execFile rejects on a non-zero child
      // exit with a NUMERIC `err.code` (and no `exitCode` on a
      // resolved value). The child ran and produced an answer the
      // operator must see: surface it as an exit-code result so
      // runSetup's "step exited non-zero" branch reports it, and
      // never retry — the contract's "no retry on non-zero exit".
      if (typeof e.code === "number") {
        return {
          stdout: String(e.stdout ?? ""),
          stderr: String(e.stderr ?? ""),
          exitCode: e.code,
        };
      }
      // A killed child (the step `timeout` fired / SIGTERM) or a
      // stdout overrun (ERR_CHILD_PROCESS_STDIO_MAXBUFFER) also
      // ran; neither is a spawn-layer blip. Retrying them wastes
      // the budget and misreports the cause — fail immediately.
      if (
        e.killed === true ||
        Boolean(e.signal) ||
        e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
      ) {
        throw err;
      }
      // Honour the nonRetryable contract used by the stage-level
      // retry wrapper: an error with `nonRetryable: true` should
      // throw immediately so a hostile / misconfigured PR can't
      // pin a step in a retry loop.
      if (e.nonRetryable === true) throw err;
      if (attempt < max) {
        const backoffMs = setupStepRetryBackoffMs(attempt);
        log?.("setup", "step exec threw, retrying", {
          name: step.name,
          attempt,
          max,
          backoffMs,
          err: String(err instanceof Error ? err.message : err),
        });
        await (deps.sleep ?? sleepMs)(backoffMs);
        continue;
      }
      errlog?.("setup", "step failed", {
        name: step.name,
        attempts: attempt,
        err: String(err instanceof Error ? err.message : err),
      });
      throw err;
    }
  }
  // Unreachable; the loop either returns or throws.
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

// setupStepRetryBackoffMs is the public backoff formula for the
// `.boop/setup.yaml` retry contract (BOOP-8): BASE (500ms)
// doubled per attempt (`attempt` is 1-based), clamped to MAX
// (8s), so attempts 1..n sleep 500ms, 1s, 2s, 4s, 8s, 8s, ….
// Jitter is intentionally absent — the cap already bounds the
// wall time, and tests pin the sequence with a stub `deps.sleep`.
export function setupStepRetryBackoffMs(attempt: number): number {
  const base = SETUP_STEP_RETRY_BACKOFF_MIN_MS * Math.pow(2, attempt - 1);
  return Math.min(base, SETUP_STEP_RETRY_BACKOFF_MAX_MS);
}

async function sleepMs(ms: number): Promise<void> {
  // Tests that need a deterministic retry clock should inject
  // `deps.sleep` (a future enhancement); for now we use the
  // well-known setTimeout shape. The default runtime never calls
  // this with ms > 8_000 so the Job ceiling is safe.
  await new Promise((r) => setTimeout(r, ms));
}

// isCacheValid returns true when `doneMarker` exists and its
// mtimeMs is >= every entry in `keyFiles`'s mtimeMs. Missing
// doneMarker -> false (no cache). Missing key file -> skip it
// (the step can still cache against the present files).
async function isCacheValid(
  doneMarker: string,
  keyFiles: string[],
  deps: RunSetupDeps,
): Promise<boolean> {
  let doneStat: { mtimeMs: number };
  try {
    doneStat = await deps.stat(doneMarker);
  } catch {
    return false;
  }
  for (const rel of keyFiles) {
    const abs = path.join(deps.repoDir, rel);
    let s: { mtimeMs: number };
    try {
      s = await deps.stat(abs);
    } catch {
      continue;
    }
    if (s.mtimeMs > doneStat.mtimeMs) {
      return false;
    }
  }
  return true;
}

// computeCacheKey returns a hex SHA-256 of "size:mtimeMs\n" for
// each key file, joined with newlines. Stable across runs because
// the inputs (size + mtimeMs + path ordering) are stable. When
// `deps.createHash` is supplied the call sites can pin the input
// byte sequence for tests; the default uses node:crypto's
// createHash("sha256").
async function computeCacheKey(
  repoDir: string,
  keyFiles: string[],
  deps: RunSetupDeps,
): Promise<string> {
  const createHash =
    deps.createHash ?? (await import("node:crypto")).createHash;
  const h: HashLike = createHash("sha256");
  for (const rel of keyFiles) {
    const abs = path.join(repoDir, rel);
    try {
      const s = await deps.stat(abs);
      h.update(`${rel}\t${s.size}\t${s.mtimeMs}\n`);
    } catch {
      // Missing key file: contribute an empty entry so the key
      // shifts when the file disappears (the step is treated as
      // "no longer keyed against this file"). The empty marker
      // is distinct from "size:0 mtime:0" because the path is
      // present.
      h.update(`${rel}\tmissing\n`);
    }
  }
  return h.digest("hex").slice(0, 16);
}

function clampTimeout(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
    return SETUP_STEP_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(Math.floor(v), SETUP_STEP_MAX_TIMEOUT_MS);
}

// availableTestsMessage renders the `<available-tests>` block the
// narrator prompt consumes. The block is empty when the manifest
// declares no tests; the narrator's prompt builder can omit the
// section entirely in that case (a missing-tests setup is a
// valid configuration).
//
// The block is a fenced Markdown block so the model can read it
// unambiguously inside the larger prompt. The first line is the
// block opener; the last line is the closer.
export function availableTestsMessage(manifest: SetupManifest): string {
  if (manifest.test.length === 0) return "";
  const lines: string[] = ["<available-tests>"];
  for (const step of manifest.test) {
    lines.push(`- ${step.name}: \`${step.run}\``);
  }
  lines.push("</available-tests>");
  return lines.join("\n");
}

/**
 * BOOP-110: how many affected tests the block lists. Ten is
 * enough to steer a test run; nobody runs fifty, and the tail is
 * increasingly marginal.
 */
export const AFFECTED_TESTS_CAP = 10;

/**
 * BOOP-110: structural-index affected tests, appended to the
 * manifest's `<available-tests>` block as a second, distinctly
 * labelled section.
 *
 * Both sections are kept by the caller. The manifest list is what
 * the repo *supports*; the index list is what this change
 * *needs*. Neither replaces the other — dropping the manifest list
 * would hide tests the repo can run, and dropping the index list
 * would put every declared test back on equal footing, which is
 * the status quo this ticket exists to fix.
 *
 * `truncated` says the changed set exceeded the lookup cap, so the
 * list is a partial answer. The block then says which part was not
 * analyzed; a partial answer must never read as the whole one.
 * `omitted` counts changed source files the PR deleted, which the
 * impact lookup cannot name; their dependents are absent from the list.
 *
 * This function owns the cap rather than trusting the caller to
 * slice, so the truncation notice can never disagree with the
 * list it is annotating.
 *
 * Returns "" when there is nothing to say: no results and no
 * truncation.
 */
export function affectedTestsMessage(
  affected: string[],
  opts: { truncated?: boolean; failed?: boolean; omitted?: number } = {},
): string {
  const truncated = opts.truncated === true;
  const failed = opts.failed === true;
  const omitted = Math.max(0, opts.omitted ?? 0);
  if (affected.length === 0 && !truncated && !failed && omitted === 0) return "";
  const shown = affected.slice(0, AFFECTED_TESTS_CAP);
  const lines: string[] = ["<affected-tests>"];
  if (failed) {
    lines.push(
      "The affected-test lookup failed for this run, so no test list derived from the changed files is available.",
      "Use the declared list above and the changed paths instead; do not read this as a complete answer.",
    );
    lines.push("</affected-tests>");
    return lines.join("\n");
  }
  lines.push(
    "Tests the structural index says this PR touches. Prefer these over the",
    "declared list above when choosing what to run: that list is what",
    "the repo supports, this one is what the analyzed part of the change reaches.",
  );
  if (truncated) {
    lines.push(
      `NOTE: the changed set exceeded the ${AFFECTED_FILES_CAP}-file lookup cap. ` +
        "Files past the cap were not analyzed, so tests that depend on them are absent from this list.",
    );
  }
  if (omitted > 0) {
    lines.push(
      `NOTE: ${omitted} changed source file(s) were deleted by this PR. ` +
        "A missing path cannot be passed to the impact lookup, so tests that depended on them are absent from this list.",
    );
  }
  for (const t of shown) {
    lines.push(`- ${t}`);
  }
  if (affected.length > shown.length) {
    lines.push(`- ... (${affected.length - shown.length} more, truncated at ${AFFECTED_TESTS_CAP})`);
  }
  lines.push("</affected-tests>");
  return lines.join("\n");
}

// isSetupManifestPath is the read_file denylist predicate. The
// tools.ts denylist uses this so the manifest itself cannot be
// edited by a prompt-injected PR (the runner reads it once at
// boot; subsequent reads via the LLM tool surface are blocked).
export function isSetupManifestPath(resolved: string, repoDir: string): boolean {
  // BOOP-109 (now Tokenade): the structural index state directories
  // are on the same denylist. `.tokenade/` is the CLI's scratch
  // directory and `.codegraph/` a legacy one a clone may still
  // carry. Any path under either is denied, not just a database:
  // the directories also hold lock files and SQLite sidecars.
  const relToIndexState = path.relative(repoDir, resolved);
  if (
    INDEX_STATE_DIRS.some((dir) => relToIndexState === dir || relToIndexState.startsWith(dir + path.sep))
  ) {
    return true;
  }
  // Compare the relative path with the manifest's expected
  // location. `.boop/setup.yaml` matches any nested variant of
  // the manifest (a hostile PR cannot smuggle it past by
  // symlinking .boop/setup.yaml to a different basename — the
  // resolveInsideRepo guard normalizes symlinks before we get
  // here).
  const rel = path.relative(repoDir, resolved);
  // Normalize the relative path; the manifest lives at exactly
  // `.boop/setup.yaml` (not `.boop/sub/setup.yaml`).
  const expected = SETUP_MANIFEST_PATH.split(path.sep);
  const actual = rel.split(path.sep);
  if (actual.length !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) return false;
  }
  return true;
}

// Re-export Ctx for callers that want to type a setup function
// argument without a separate import.
export type { Ctx };
