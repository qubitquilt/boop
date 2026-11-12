// `bun run review-all` — review every open PR that has requested
// your review.
//
// Usage:
//   bun run review-all [--dry-run] [--limit N] [--model <id>]
//                      [--rerun-full | --rerun-partial]
//
// What this does:
//   1. Fetches the queue: `gh search prs review-requested:@me`
//      (open PRs where you are the requested reviewer).
//   2. Reviews them ONE AT A TIME by spawning
//      `bun scripts/review.ts <owner/repo#N> [flags]`.
//      Sequential is deliberate: parallel expert dispatch is
//      what caused the 2026-08-29 boop-214 OpenRouter 402
//      in_flight_budget_exhausted cascade; batching N full
//      reviews concurrently would amplify exactly that failure.
//   3. Each child inherits the whole local-review stack: the
//      BOOP_HOME path convention, the preflight block, and the
//      resume machinery. Re-running this batch is safe — PRs
//      whose previous review crashed resume instead of
//      re-running, and finished experts are skipped via their
//      dispatch snapshot.
//   4. Prints a per-PR summary table (ok / failed + artifact dir).
//
// Required env:
//   OPENROUTER_API_KEY  — checked up front so the batch fails
//                         before spending on PR #1
//   gh                  — must be authed (gh auth status)
//
// Flags:
//   --dry-run         list the queue and exit
//   --limit N         review at most N PRs (newest first by
//                     GitHub's search ranking)
//   --model <id>      forwarded to every child review
//   --rerun-full      forwarded: bypass resume, start each
//                     review from scratch
//   --rerun-partial   forwarded: triage LLM decides what to redo
//   --timeout-min N   per-PR wall-clock cap (default 35 — the
//                     runner's internal stage timeouts plus
//                     clone/skill staging headroom); a PR that
//                     exceeds it is killed and marked failed, and
//                     the batch moves on. On timeout, re-running
//                     the batch resumes that PR from its
//                     dispatch snapshot.

import { execFile as execFileCb, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFile = promisify(execFileCb);

const here = path.dirname(fileURLToPath(import.meta.url));
const reviewScript = path.join(here, "review.ts");

type QueuedPR = {
  owner: string;
  repo: string;
  number: number;
  ref: string; // owner/repo#N — what review.ts consumes
  title: string;
  url: string;
};

// Parse the `gh search prs --json` payload. Malformed entries are
// skipped (a search payload with one bad row must not kill the
// batch); duplicates are dropped (search can double-serve under
// pagination races).
export function parseSearchResults(raw: string): QueuedPR[] {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const seen = new Set<string>();
  const out: QueuedPR[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const it = item as {
      number?: unknown;
      title?: unknown;
      url?: unknown;
      repository?: { nameWithOwner?: unknown } | null;
    };
    const number = typeof it.number === "number" ? it.number : Number.NaN;
    const nameWithOwner = it.repository?.nameWithOwner;
    const title = typeof it.title === "string" ? it.title : "";
    const url = typeof it.url === "string" ? it.url : "";
    if (!Number.isInteger(number) || number <= 0) continue;
    if (typeof nameWithOwner !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(nameWithOwner)) {
      continue;
    }
    const ref = `${nameWithOwner}#${number}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    out.push({ owner: nameWithOwner.split("/")[0], repo: nameWithOwner.split("/")[1], number, ref, title, url });
  }
  return out;
}

type BatchResult = {
  pr: QueuedPR;
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  artifactDir: string | null;
  failedLine: string | null;
};

// Run one review child. stdout/stderr are forwarded live (the
// preflight + resume blocks are meant to be watched) while the
// "artifact written to" / "runner FAILED" lines are scraped for
// the summary table.
async function runOne(
  pr: QueuedPR,
  childArgs: string[],
  timeoutMin: number,
): Promise<BatchResult> {
  let child: ChildProcess;
  try {
    child = spawn("bun", [reviewScript, pr.ref, ...childArgs], { // NOSONAR: resolves from the operator's PATH by design
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    });
  } catch (e) {
    // spawn() throws synchronously on invalid arguments; treat
    // it as one failed PR so the batch keeps going.
    const msg = `spawn failed: ${(e as Error).message}`;
    console.error(`\n[review-all] ${pr.ref} ${msg}`);
    return { pr, ok: false, exitCode: null, signal: null, artifactDir: null, failedLine: msg };
  }
  let out = "";
  let err = "";
  let artifactDir: string | null = null;
  let failedLine: string | null = null;
  const scan = (chunk: Buffer) => {
    const text = chunk.toString();
    process.stdout.write(text);
    out += text;
    // Keep the buffer bounded — long PRs stream a lot of log.
    if (out.length > 64 * 1024) out = out.slice(-32 * 1024);
    const m = text.match(/artifact written to (\S+)/);
    if (m) artifactDir = m[1];
    const f = text.match(/runner FAILED: (.+)/);
    if (f) failedLine = f[1].trim();
  };
  // A failed spawn emits an unhandled 'error' event (which
  // crashes the whole batch) and leaves the stdio streams null
  // (which throws on the .on calls) — both guarded here
  // (2026-09-17 review: bun missing from PATH mid-upgrade,
  // EACCES, EMFILE under load).
  if (child.stdout) child.stdout.on("data", scan);
  if (child.stderr) {
    child.stderr.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      err += chunk.toString();
    });
  }

  const outcome = await new Promise<{ timedOut: boolean; spawnError: Error | null }>((resolve) => {
    const timer = setTimeout(() => resolve({ timedOut: true, spawnError: null }), timeoutMin * 60_000);
    child.once("error", (e: Error) => {
      clearTimeout(timer);
      resolve({ timedOut: false, spawnError: e });
    });
    child.once("exit", () => {
      clearTimeout(timer);
      resolve({ timedOut: false, spawnError: null });
    });
  });
  if (outcome.spawnError) {
    const msg = `spawn failed: ${outcome.spawnError.message}`;
    console.error(`\n[review-all] ${pr.ref} ${msg}`);
    return { pr, ok: false, exitCode: null, signal: null, artifactDir: null, failedLine: msg };
  }
  let exitCode: number | null = null;
  let signal: string | null = null;
  if (outcome.timedOut) {
    child.kill("SIGKILL");
    console.error(`\n[review-all] ${pr.ref} exceeded --timeout-min ${timeoutMin}; killed`);
  } else {
    exitCode = child.exitCode;
    signal = child.signalCode;
  }

  const ok = !outcome.timedOut && exitCode === 0;
  if (!ok && !failedLine) {
    // Surface the tail of stderr so the summary explains itself.
    const tail = (err || out).split("\n").filter(Boolean).slice(-3).join(" | ");
    if (tail) failedLine = tail.slice(0, 200);
  }
  return { pr, ok, exitCode, signal, artifactDir, failedLine };
}

function parseArgs(argv: string[]) {
  const out = {
    dryRun: false,
    limit: 0,
    model: null as string | null,
    rerunFull: false,
    rerunPartial: false,
    timeoutMin: 35,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--limit") out.limit = Number(argv[++i]) || 0;
    else if (a === "--model") out.model = argv[++i] || null;
    else if (a === "--rerun-full") out.rerunFull = true;
    else if (a === "--rerun-partial") out.rerunPartial = true;
    else if (a === "--timeout-min") out.timeoutMin = Number(argv[++i]) || 35;
  }
  return out;
}

const HELP = `Usage: bun run review-all [options]

Reviews every open PR that has requested your review, one at a
time. Each child is a full \`bun run review\` (BOOP_HOME paths,
preflight, resume-on-rerun), so re-running the batch is safe.

Options:
  --dry-run         list the queue and exit
  --limit N         cap the number of PRs
  --model <id>      forwarded to every child
  --rerun-full      forward: each review starts from scratch
  --rerun-partial   forward: triage LLM decides what to redo
  --timeout-min N   per-PR wall-clock cap (default 35)
  --help, -h        show this help

Env:
  OPENROUTER_API_KEY    required
  gh                    must be authed
`;

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  if (args.rerunFull && args.rerunPartial) {
    console.error("[review-all] --rerun-full and --rerun-partial are mutually exclusive");
    process.exit(2);
  }
  if (!process.env.OPENROUTER_API_KEY) {
    console.error("[review-all] OPENROUTER_API_KEY is not set — the batch would fail on PR #1.");
    process.exit(2);
  }

  let raw: string;
  try {
    const res = await execFile("gh", [
      "search", "prs", "review-requested:@me",
      "--state", "open",
      "--json", "url,number,title,repository",
      "--limit", "200",
    ], { maxBuffer: 1 << 22 });
    raw = res.stdout;
  } catch (err) {
    console.error("[review-all] gh search failed:", String(err instanceof Error ? err.message : err));
    console.error("[review-all] is `gh auth status` succeeding?");
    process.exit(2);
  }
  const queue = parseSearchResults(raw);
  if (queue.length === 0) {
    console.log("[review-all] no open PRs are requesting your review. Nothing to do.");
    return;
  }

  console.log(`[review-all] ${queue.length} PR(s) requesting your review:`);
  for (const pr of queue) {
    console.log(`  ${pr.ref.padEnd(40)} ${pr.title}`);
  }
  console.log("");
  if (args.dryRun) {
    console.log("[review-all] --dry-run: not running reviews.");
    return;
  }

  const limited = args.limit > 0 ? queue.slice(0, args.limit) : queue;
  const childArgs = [
    ...(args.model ? ["--model", args.model] : []),
    ...(args.rerunFull ? ["--rerun-full"] : []),
    ...(args.rerunPartial ? ["--rerun-partial"] : []),
  ];

  const results: BatchResult[] = [];
  for (let i = 0; i < limited.length; i++) {
    const pr = limited[i];
    console.log(`\n[review-all] (${i + 1}/${limited.length}) ${pr.ref} — ${pr.title}`);
    console.log("[review-all] " + "─".repeat(60));
    const res = await runOne(pr, childArgs, args.timeoutMin);
    results.push(res);
    console.log(`[review-all] ${pr.ref} → ${res.ok ? "ok" : `FAILED (exit ${res.exitCode ?? "signal " + res.signal})`}`);
  }

  console.log("\n[review-all] batch summary:");
  for (const r of results) {
    const status = r.ok ? "ok" : `FAILED (exit ${r.exitCode ?? "signal " + r.signal})`;
    console.log(`  ${r.pr.ref.padEnd(40)} ${status}`);
    if (r.artifactDir) console.log(`  ${"".padEnd(40)} artifact: ${r.artifactDir}`);
    if (r.failedLine) console.log(`  ${"".padEnd(40)} ${r.failedLine}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n[review-all] done: ${results.length - failed}/${results.length} ok${failed ? `, ${failed} failed (re-run the batch to resume them)` : ""}`);
  if (failed > 0) process.exit(1);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error("[review-all] fatal:", err);
    process.exit(1);
  });
}
