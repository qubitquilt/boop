// Crash recovery for `bun run review`.
//
// A re-run of the same PR + head SHA resolves to the same run
// dirs (paths.ts), so the previous attempt's evidence is still
// on disk:
//
//   workdir/expert-progress.json   the dispatch snapshot the
//                                  runner wrote after every
//                                  expert completed (success
//                                  or failure)
//   output/expert-failures.json    the previous artifact's
//                                  failed-expert list
//   output/artifact.manifest.json  totals.parseFailed etc.
//                                  (BOOP-324; manifest.json is a
//                                  one-release pointer, legacy
//                                  artifacts still work)
//   output/run.jsonl               every JSON log line
//
// Three re-run modes:
//
//   resume  (default)      Mechanical. Strike experts whose
//                          last attempt threw from the
//                          snapshot's `completed` list so
//                          runExperts retries them; keep
//                          every successful expert's findings.
//                          Narrate/walkthrough re-run as part
//                          of the normal pipeline anyway.
//
//   partial (--rerun-partial)  One LLM triage call reads the
//                          failure evidence (thrown errors,
//                          experts that returned nothing
//                          useful, parse failures, the run
//                          log tail) and decides at its
//                          discretion which experts to re-run.
//                          Falls back to the deterministic
//                          resume plan when the call or its
//                          JSON fails.
//
//   full    (--rerun-full) Bypass everything: delete workdir
//                          + output, start the review from
//                          scratch.
//
// Every mode ends the same way: the runner's artifact is
// (re)written under output/ as the finished record for that
// state. The output dir is wiped before each run so the
// artifact reflects exactly the run that produced it (a stale
// reasoning.md from a BOOP_DEBUG run must not survive into a
// non-debug artifact — artifact.manifest.json walks the whole
// dir).

import fs from "node:fs/promises";
import path from "node:path";

import type { DispatchSnapshot } from "../src/lib/experts.ts";
import { callOpenRouter } from "../src/lib/openrouter/sdk.ts";

export type RerunMode = "resume" | "partial" | "full";

export type ExpertFailureLike = { name: string; err: unknown };

export type PreviousRunReport = {
  // True when any previous-run evidence was found on disk.
  hasPreviousRun: boolean;
  // The dispatch snapshot from the crashed / finished prior run.
  snapshot: DispatchSnapshot | null;
  // Experts whose last attempt threw (snapshot `failed` merged
  // with the previous artifact's expert-failures.json, deduped
  // by name).
  failedExperts: Array<{ name: string; err: string }>;
  // Experts that completed without throwing but produced no
  // findings and no telemetry — the "didn't return anything
  // useful" signal the triage agent judges.
  emptyResultExperts: string[];
  // Experts that completed with findings (or at least
  // telemetry) — safe to keep.
  productiveExperts: string[];
  // Previous run's narrate parse state.
  parseFailed: boolean;
  failureReason: string | null;
  // Tail of the previous run's log (for the triage prompt).
  logTail: string[];
};

export type ResumePlan = {
  mode: RerunMode;
  // Experts that will re-run.
  rerun: string[];
  // Experts kept from the previous attempt.
  kept: string[];
  // Human-readable triage notes (partial mode) or fallback reason.
  notes: string | null;
};

type InspectPaths = { workdir: string; output: string };

const LOG_TAIL_LINES = 40;

function errToString(err: unknown): string {
  if (err instanceof Error) return err.message || err.name;
  if (err && typeof err === "object") {
    const m = (err as { message?: unknown }).message;
    if (typeof m === "string" && m) return m;
    // Snapshot writes before the Error-aware replacer round-
    // tripped errors as `{}` — nothing recoverable.
    const s = JSON.stringify(err);
    return s && s !== "{}" ? s : "unknown error";
  }
  return String(err);
}

function emptySnapshot(): DispatchSnapshot {
  return { completed: [], findings: [], findingsByExpert: {}, lensTelemetry: [], failed: [] };
}

async function readJson<T>(p: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(p, "utf8")) as T;
  } catch {
    return null;
  }
}

async function readLogTail(p: string): Promise<string[]> {
  try {
    const lines = (await fs.readFile(p, "utf8")).split("\n").filter(Boolean);
    return lines.slice(-LOG_TAIL_LINES);
  } catch {
    return [];
  }
}

// Gather the previous attempt's evidence from the run dirs.
// Every read is best-effort: a first-ever run has none of these
// files and the report comes back hasPreviousRun=false.
export async function inspectPreviousRun(
  paths: InspectPaths,
): Promise<PreviousRunReport> {
  const snapshot = await readJson<DispatchSnapshot>(
    path.join(paths.workdir, "expert-progress.json"),
  );
  const artifactFailures = await readJson<Array<{ name: string; err: unknown }>>(
    path.join(paths.output, "expert-failures.json"),
  );
  // BOOP-324: artifact.manifest.json is the single manifest
  // (run/pr/totals moved there). manifest.json is a one-release
  // pointer; older artifacts still carry the full v1 manifest at
  // the old path, so fall back.
  const manifest =
    (await readJson<{ totals?: { parseFailed?: boolean }; run?: { failureReason?: string } }>(
      path.join(paths.output, "artifact.manifest.json"),
    )) ??
    (await readJson<{ totals?: { parseFailed?: boolean }; run?: { failureReason?: string } }>(
      path.join(paths.output, "manifest.json"),
    ));

  const failedByName = new Map<string, string>();
  for (const f of snapshot?.failed ?? []) {
    if (f?.name) failedByName.set(f.name, errToString(f.err));
  }
  // The artifact copy fills gaps for snapshots that predate the
  // failed-list field (or got truncated mid-write).
  for (const f of artifactFailures ?? []) {
    if (f?.name && !failedByName.has(f.name)) {
      failedByName.set(f.name, errToString(f.err));
    }
  }

  const completed = snapshot?.completed ?? [];
  const failedNames = new Set(failedByName.keys());
  const findingsByExpert = snapshot?.findingsByExpert ?? {};
  const emptyResultExperts: string[] = [];
  const productiveExperts: string[] = [];
  for (const name of completed) {
    if (failedNames.has(name)) continue;
    const hasFindings = (findingsByExpert[name] ?? []).length > 0;
    const hasTelemetry = (snapshot?.lensTelemetry ?? []).some((t) => t.lens === name);
    if (hasFindings || hasTelemetry) {
      productiveExperts.push(name);
    } else {
      emptyResultExperts.push(name);
    }
  }

  const logTail = await readLogTail(path.join(paths.output, "run.jsonl"));

  return {
    hasPreviousRun:
      snapshot !== null || (artifactFailures ?? null) !== null || logTail.length > 0,
    snapshot,
    failedExperts: [...failedByName].map(([name, err]) => ({ name, err })),
    emptyResultExperts,
    productiveExperts,
    parseFailed: manifest?.totals?.parseFailed ?? false,
    failureReason: manifest?.run?.failureReason ?? null,
    logTail,
  };
}

// Rewrite the dispatch snapshot with `rerunNames` removed from
// `completed` (and from `failed`, so a successful retry isn't
// shadowed by the stale failure entry). Everything else —
// findings, telemetry, kept experts — carries forward.
async function writeResumedSnapshot(
  workdir: string,
  snapshot: DispatchSnapshot,
  rerunNames: string[],
): Promise<void> {
  const rerunSet = new Set(rerunNames);
  const next: DispatchSnapshot = {
    completed: snapshot.completed.filter((n) => !rerunSet.has(n)),
    findings: snapshot.findings.filter(
      (f) => !f?.expert || !rerunSet.has(f.expert),
    ),
    findingsByExpert: Object.fromEntries(
      Object.entries(snapshot.findingsByExpert ?? {}).filter(
        ([k]) => !rerunSet.has(k),
      ),
    ),
    lensTelemetry: snapshot.lensTelemetry.filter((t) => !rerunSet.has(t.lens)),
    failed: snapshot.failed.filter((f) => !f?.name || !rerunSet.has(f.name)),
  };
  await fs.writeFile(
    path.join(workdir, "expert-progress.json"),
    JSON.stringify(next, null, 2),
    { mode: 0o600 },
  );
}

// Deterministic plan (pure): retry exactly the experts whose
// last attempt threw. Empty-result experts are left alone (an
// expert legitimately finding nothing is normal; second-guessing
// that is the triage agent's job in partial mode).
export function planResume(report: PreviousRunReport): {
  rerun: string[];
  kept: string[];
} {
  const rerun = report.failedExperts.map((f) => f.name);
  const rerunSet = new Set(rerun);
  return {
    rerun,
    kept: (report.snapshot?.completed ?? []).filter((n) => !rerunSet.has(n)),
  };
}

// Deterministic resume: compute the plan and rewrite the
// snapshot so runExperts retries the failed experts.
export async function applyResume(
  paths: InspectPaths,
  report: PreviousRunReport,
): Promise<ResumePlan> {
  const plan = planResume(report);
  if (report.snapshot && plan.rerun.length > 0) {
    await writeResumedSnapshot(paths.workdir, report.snapshot, plan.rerun);
  }
  return { mode: "resume", ...plan, notes: null };
}

export type TriageCall = (
  prompt: string,
  deps: Parameters<typeof callOpenRouter>[1],
) => Promise<{ text: string }>;

// Partial resume: one triage LLM call decides, at its
// discretion, which experts to re-run based on the failure
// evidence. Falls back to the deterministic plan when the call
// fails or the JSON doesn't validate.
export async function applyPartialResume(
  paths: InspectPaths,
  report: PreviousRunReport,
  opts: {
    model: string;
    env: NodeJS.ProcessEnv;
    call?: TriageCall;
  },
): Promise<ResumePlan> {
  // Deterministic fallback, computed but NOT applied: the only
  // writes to the snapshot happen on the paths that actually
  // take it.
  const fallback = planResume(report);
  if (!report.snapshot) {
    return { mode: "partial", ...fallback, notes: null };
  }

  const known = new Set([
    ...report.snapshot.completed,
    ...report.failedExperts.map((f) => f.name),
  ]);
  if (known.size === 0) return { mode: "partial", ...fallback, notes: null };

  const evidence = {
    knownExperts: [...known],
    failedExperts: report.failedExperts,
    emptyResultExperts: report.emptyResultExperts,
    productiveExperts: report.productiveExperts,
    narrateParseFailed: report.parseFailed,
    narrateFailureReason: report.failureReason,
    recentLog: report.logTail.slice(-20),
  };
  const prompt = [
    "You are the triage agent for a crashed or partially-failed Boop PR review run.",
    "Decide which experts must re-run. A re-run costs a full LLM call per expert; do not re-run experts whose results look complete.",
    "Rules:",
    "- An expert that threw an error (transient API failure, timeout) must re-run.",
    "- An expert that completed with zero findings is normal; keep it unless the log tail shows its output was garbage.",
    "- If the only problem is the narrator's parse failure, re-run nothing: the narrator re-runs automatically.",
    'Respond with ONLY JSON: {"rerun": ["expert-name", ...], "notes": "max two sentences"}',
    "",
    "Evidence:",
    JSON.stringify(evidence, null, 2),
  ].join("\n");

  const call = opts.call ?? callOpenRouter;
  try {
    const res = await call(prompt, {
      model: opts.model,
      env: opts.env as { OPENROUTER_API_KEY: string } & Record<string, string>,
      temperature: 0,
      maxOutputTokens: 4096,
    });
    // Tolerate fence-wrapped JSON.
    const raw = res.text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
    const parsed = JSON.parse(raw) as { rerun?: unknown; notes?: unknown };
    const rerun = (Array.isArray(parsed.rerun) ? parsed.rerun : [])
      .filter((n): n is string => typeof n === "string" && known.has(n));
    const notes = typeof parsed.notes === "string" ? parsed.notes : null;
    if (rerun.length === 0 && report.failedExperts.length > 0) {
      // The triage chose to keep known-failed experts. Honour it
      // — but keep the failed entries in the snapshot so the
      // artifact still reports them.
      return { mode: "partial", rerun: [], kept: report.snapshot.completed, notes };
    }
    await writeResumedSnapshot(paths.workdir, report.snapshot, rerun);
    return {
      mode: "partial",
      rerun,
      kept: report.snapshot.completed.filter((n) => !rerun.includes(n)),
      notes,
    };
  } catch (err) {
    // Apply the deterministic plan now — this is the path that
    // actually takes the fallback.
    if (fallback.rerun.length > 0) {
      await writeResumedSnapshot(paths.workdir, report.snapshot, fallback.rerun);
    }
    return {
      mode: "partial",
      rerun: fallback.rerun,
      kept: fallback.kept,
      notes: `triage call failed (${errToString(err)}); fell back to deterministic resume`,
    };
  }
}

// Full rerun: delete the run's workdir (clone, skill mount,
// snapshot) and output (previous artifact). Caller recreates
// them. Refuses the pathological workdir==output case rather
// than deleting a shared dir twice.
export async function applyFullWipe(paths: InspectPaths): Promise<void> {
  if (paths.workdir === paths.output) {
    throw new Error(`--rerun-full: workdir and output resolve to the same path (${paths.workdir}); refusing to wipe`);
  }
  await fs.rm(paths.workdir, { recursive: true, force: true });
  await fs.rm(paths.output, { recursive: true, force: true });
}

// A finished artifact must reflect only the run that produced
// it. Wipe output/ (derived data — safe) after the previous
// run's evidence has been read.
export async function clearOutputDir(output: string): Promise<void> {
  await fs.rm(output, { recursive: true, force: true });
  await fs.mkdir(output, { recursive: true, mode: 0o755 });
}
