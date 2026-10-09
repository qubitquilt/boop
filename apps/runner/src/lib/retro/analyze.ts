// BOOP-340: the three-pass retrospective analyzer.
//
// A pure function over `RetroEvidence`. It opens no files, makes no HTTP
// calls, and touches no database — the offline harness and the in-cluster
// Job differ only in how they build the packet.
//
//   pass 1 · verdict    per emitted finding: was it right?  → verdicts
//   pass 2 · autopsy   where did the pipeline degrade?     → notes
//   pass 3 · synthesis  what about Boop would prevent it?   → observations
//
// Passes 1–2 always run. Pass 3 runs only when the run emitted at least one
// finding — a clean review still gets an autopsy, which is where "it failed
// quietly" lives.
//
// The call shape is the cheap bounded analyzer already in the codebase
// (validate.ts:180): `reasoning: { effort: "low", exclude: true }`, no tools,
// the rubric as the only system prompt.

import { safeJsonParse, stripJsonFence } from "../json_shape.ts";
import type { FindingVerdict } from "../../types.ts";
import type { RetroEvidence } from "./evidence.ts";

/** Which pipeline stage a finding names. The tag the rollup groups by. */
export type RetroSubsystem =
  | "kill_filter"
  | "validate"
  | "narrate"
  | "experts"
  | "classify"
  | "prompts"
  | "skills"
  | "artifacts"
  | "ste_lint"
  | "scheduling";

/**
 * One compounding observation. `signature` is the aggregation key —
 * `retro_themes` counts it across retrospectives (BOOP-343), which is what
 * turns 41 individual prose reports into one statement.
 */
export type RetroObservation = {
  subsystem: RetroSubsystem;
  /** Stable kebab-case slug. The aggregation key. */
  signature: string;
  severity: "low" | "medium" | "high";
  claim: string;
  /** At least one concrete pointer. An observation with none is not emitted. */
  evidence: string[];
  /** Phrased as a Boop change. Never a reviewed-repo change. */
  suggested_change: string;
};

/** Pass 1's per-finding verdict. Extends the runner's FindingVerdict
 *  vocabulary with the two review-effectiveness judgments the validator
 *  itself never makes (`true_positive`, `false_positive`, `missed`). */
export type RetroVerdict = {
  id: string;
  verdict: "true_positive" | "false_positive" | "wrong_severity" | "missed";
  rationale: string;
};

export type RetroAnalysis = {
  verdicts: RetroVerdict[];
  observations: RetroObservation[];
  /** Free-form per-stage notes. Not aggregated. */
  notes: Record<string, string>;
  /** What the analyzer spent. Empty on the offline path until a call runs. */
  cost: RetroCost;
};

export type RetroCost = {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  calls: number;
};

/** Usage, tolerating both the camelCase and snake_case spellings the SDK
 *  returns across providers (`UsageLike` is an open shape, so a provider may
 *  send either). */
type RetroUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cost?: number;
  costUsd?: number;
  cost_usd?: number;
};

/** The seam that makes the analyzer testable without a network. Matches the
 *  `(prompt, deps) => CallResult` shape every bounded call site already uses. */
export type RetroCallFn = (
  prompt: string,
  deps: {
    model: string;
    env: { OPENROUTER_API_KEY: string } & Record<string, string>;
    stage: string;
    timeoutMs: number;
    reasoning: { effort: "low"; exclude: true };
    system?: string;
  },
) => Promise<{ text?: string; usage?: RetroUsage | null } | null | undefined>;

export type RetroDeps = {
  callOpenRouter: RetroCallFn;
  model: string;
  env: { OPENROUTER_API_KEY: string } & Record<string, string>;
  /** Loaded rubric body. Callers read the file (the harness from the repo,
   *  the Job from the ConfigMap mount) so this module stays fs-free. */
  rubric: string;
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  /** Per-pass call budget. A pass that throws is skipped, not fatal. */
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 120_000;

const SUBSYSTEMS: ReadonlySet<string> = new Set([
  "kill_filter",
  "validate",
  "narrate",
  "experts",
  "classify",
  "prompts",
  "skills",
  "artifacts",
  "ste_lint",
  "scheduling",
]);

const VERDICTS: ReadonlySet<string> = new Set([
  "true_positive",
  "false_positive",
  "wrong_severity",
  "missed",
]);

const SEVERITIES: ReadonlySet<string> = new Set(["low", "medium", "high"]);

export async function analyzeRun(
  evidence: RetroEvidence,
  deps: RetroDeps,
): Promise<RetroAnalysis> {
  const cost: RetroCost = { inputTokens: 0, outputTokens: 0, costUsd: 0, calls: 0 };

  const verdicts = await runVerdictPass(evidence, deps, cost);
  const notes = await runAutopsyPass(evidence, deps, cost);
  // A clean review has nothing to synthesise from; the autopsy is where its
  // signal lives, and it already ran.
  const observations =
    evidence.findings.length > 0
      ? await runSynthesisPass(evidence, deps, cost, verdicts, notes)
      : [];

  return { verdicts, observations, notes, cost };
}

// --- Pass 1 ---------------------------------------------------------------

async function runVerdictPass(
  evidence: RetroEvidence,
  deps: RetroDeps,
  cost: RetroCost,
): Promise<RetroVerdict[]> {
  const prompt = buildVerdictPrompt(evidence);
  const raw = await call(deps, cost, "retro:verdict", prompt);
  if (raw === null) return [];
  const parsed = safeJsonParse<{ verdicts?: unknown }>(raw, { verdicts: [] });
  return normalizeVerdicts(parsed.verdicts, evidence);
}

function buildVerdictPrompt(evidence: RetroEvidence): string {
  const lines: string[] = [
    "Judge every emitted finding of this review run.",
    "",
    `Run: ${evidence.run.owner}/${evidence.run.repo}#${evidence.run.prNumber} @ ${evidence.run.headSha.slice(0, 7)} (status ${evidence.run.status}, ${evidence.findings.length} emitted findings)`,
    "",
  ];

  if (evidence.findings.length === 0) {
    lines.push("No findings were emitted. Return an empty verdicts array.");
    return lines.join("\n");
  }

  lines.push("## Findings");
  for (const f of evidence.findings) {
    lines.push("");
    lines.push(`### ${f.id} — ${f.title}`);
    lines.push(`- expert: ${f.expert}`);
    lines.push(`- severity: ${f.severity}`);
    if (f.path) lines.push(`- location: ${f.path}${f.line ? `:${f.line}` : ""}`);
    if (f.rejected_reason) lines.push(`- REJECTED: ${f.rejected_reason}`);
    if (f.reject_stage) lines.push(`- reject_stage: ${f.reject_stage}`);
    if (f.validator_verdict) {
      lines.push(`- validator: ${f.validator_verdict}`);
    }
    if (f.validator_reason) lines.push(`- validator reason: ${f.validator_reason}`);
    const body = f.body.length > 2000 ? `${f.body.slice(0, 2000)}…` : f.body;
    lines.push("", body);
  }

  const thumbsDown = evidence.reactions.filter((r) => isNegativeEmoji(r.emoji));
  if (thumbsDown.length > 0) {
    lines.push("", "## Author reactions (👎)");
    for (const r of thumbsDown) {
      lines.push(`- ${r.finding_id} by ${r.user_login}`);
    }
  }
  if (evidence.feedback.length > 0) {
    lines.push("", "## Explicit feedback");
    for (const fb of evidence.feedback) {
      lines.push(`- rating ${fb.rating}/5, ${fb.category}${fb.comment ? `: ${fb.comment}` : ""}`);
    }
  }
  if (evidence.priorFindings.length > 0) {
    lines.push("", "## Prior findings from the previous run (BOOP-341)");
    for (const p of evidence.priorFindings) {
      lines.push(`- ${p.finding_id}: ${p.status}${p.rationale ? ` (${p.rationale})` : ""}`);
    }
    lines.push("");
    lines.push(
      "Note: the fix-credit classifier is mechanical and line-anchored. An in-place fix outside the ±5 anchor window is recorded as still-open. Read these as weak evidence, not as proof the author ignored the finding.",
    );
  }

  lines.push(
    "",
    "Return JSON: {\"verdicts\":[{\"id\":\"…\",\"verdict\":\"true_positive|false_positive|wrong_severity|missed\",\"rationale\":\"…\"}]}",
  );
  return lines.join("\n");
}

function normalizeVerdicts(raw: unknown, evidence: RetroEvidence): RetroVerdict[] {
  const known = new Set(evidence.findings.map((f) => f.id));
  const out: RetroVerdict[] = [];
  for (const entry of asArray(raw)) {
    if (!isRecord(entry)) continue;
    const id = entry.id;
    if (typeof id !== "string" || !known.has(id)) continue;
    const verdict = entry.verdict;
    if (typeof verdict !== "string" || !VERDICTS.has(verdict)) continue;
    out.push({
      id,
      verdict: verdict as RetroVerdict["verdict"],
      rationale:
        typeof entry.rationale === "string" ? entry.rationale.slice(0, 600) : "",
    });
  }
  return out;
}

// --- Pass 2 ---------------------------------------------------------------

async function runAutopsyPass(
  evidence: RetroEvidence,
  deps: RetroDeps,
  cost: RetroCost,
): Promise<Record<string, string>> {
  const prompt = buildAutopsyPrompt(evidence);
  const raw = await call(deps, cost, "retro:autopsy", prompt);
  if (raw === null) return deterministicAutopsy(evidence);
  const parsed = safeJsonParse<{ notes?: unknown }>(raw, { notes: {} });
  const notes = normalizeNotes(parsed.notes);
  // The deterministic facts do not depend on the model's cooperation. Merge
  // them underneath so a thin or refused autopsy still carries them.
  return { ...deterministicAutopsy(evidence), ...notes };
}

/** The fixed checklist, computed rather than asked for. These are the facts
 *  the runner already recorded; the model is being asked what they mean, not
 *  whether they are true. */
function deterministicAutopsy(evidence: RetroEvidence): Record<string, string> {
  const notes: Record<string, string> = {};
  const { findings } = evidence;

  const rejected = findings.filter((f) => f.rejected_reason);
  const byStage = new Map<string, number>();
  for (const f of rejected) {
    const key = f.reject_stage ?? f.rejected_reason ?? "unknown";
    byStage.set(key, (byStage.get(key) ?? 0) + 1);
  }
  notes["kill_filter_deaths"] =
    rejected.length === 0
      ? "0 rejected findings"
      : [...byStage.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `${k}=${v}`)
          .join(", ");

  // BOOP-342's whole point: a confirmation earned by a validator is not a
  // confirmation produced by its absence.
  const unavailable = findings.filter(
    (f) => f.validator_verdict === "unavailable" || !f.validator_verdict,
  );
  const confirmedByFallback = unavailable.filter(
    (f) => !f.rejected_reason && f.validator_reason !== undefined,
  );
  notes["validator_unavailable_share"] =
    findings.length === 0
      ? "n/a"
      : `${unavailable.length}/${findings.length}`;

  const unanchored = rejected.filter((f) => /no path:line/.test(f.rejected_reason ?? ""));
  if (unanchored.length > 0) {
    notes["unanchored_rejections"] = `${unanchored.length} of ${rejected.length} rejected findings had no path:line anchor`;
  }

  if (evidence.artifacts.length === 0) {
    notes["artifacts"] = "no artifacts recorded for this run";
  } else {
    const missing = new Set<string>();
    for (const a of evidence.artifacts) {
      for (const s of a.missingStages) missing.add(s);
    }
    if (missing.size > 0) {
      notes["artifact_upload_gaps"] = `no prompt artifact for stages: ${[...missing].join(", ")}`;
    }
  }

  const costUsd = evidence.telemetry?.costUsd ?? 0;
  const lensTotal = evidence.lensTelemetry.reduce(
    (sum, l) => sum + (l.costUsd ?? 0),
    0,
  );
  notes["review_cost"] = `narrate=${costUsd.toFixed(4)}usd experts=${lensTotal.toFixed(4)}usd`;
  if (evidence.run.durationMs > 0) {
    notes["review_duration"] = `${Math.round(evidence.run.durationMs / 1000)}s`;
  }

  const failures = Object.keys(evidence.fetchFailures);
  if (failures.length > 0) {
    notes["fetch_failures"] = failures.join(", ");
  }

  if (evidence.run.status === "failed") {
    notes["run_status"] = `run failed; ${findings.length} findings emitted before the failure`;
  }

  return notes;
}

function buildAutopsyPrompt(evidence: RetroEvidence): string {
  const lines: string[] = [
    "Report where this review's pipeline degraded.",
    "",
    `Run: ${evidence.run.owner}/${evidence.run.repo}#${evidence.run.prNumber} @ ${evidence.run.headSha.slice(0, 7)}`,
    `Status: ${evidence.run.status}, duration ${evidence.run.durationMs}ms`,
    "",
    "## Recorded facts (computed, not estimated — do not restate as findings)",
  ];
  for (const [k, v] of Object.entries(deterministicAutopsy(evidence))) {
    lines.push(`- ${k}: ${v}`);
  }

  lines.push("", "## Stages");
  for (const s of evidence.stages) {
    lines.push(`- ${s.stage}${s.duration_ms ? ` (${s.duration_ms}ms)` : ""}`);
  }

  if (evidence.lensTelemetry.length > 0) {
    lines.push("", "## Per-lens telemetry");
    for (const l of evidence.lensTelemetry) {
      lines.push(
        `- ${l.lens}: ${l.model}, ${l.inputTokens}in/${l.outputTokens}out, ${l.stepCount} steps, ${(l.costUsd ?? 0).toFixed(4)}usd`,
      );
    }
  }

  const failed = evidence.lensTelemetry.filter(
    (l) => !l.model || l.model === "failed" || l.outputTokens === 0,
  );
  if (failed.length > 0) {
    lines.push(
      "",
      `Attention: ${failed.length} lens row(s) show no model or no output tokens. Failed expert dispatch is invisible coverage, not a clean run.`,
    );
  }

  lines.push(
    "",
    "Say what degraded and why it mattered. Do not report a stage as healthy because the output looked fine — that inference is what this pass exists to prevent.",
    "",
    'Return JSON: {"notes": {"<stage>": "what happened"}}',
  );
  return lines.join("\n");
}

function normalizeNotes(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(asRecord(raw))) {
    if (typeof v === "string" && v.trim()) out[k] = v.slice(0, 2000);
  }
  return out;
}

// --- Pass 3 ---------------------------------------------------------------

async function runSynthesisPass(
  evidence: RetroEvidence,
  deps: RetroDeps,
  cost: RetroCost,
  verdicts: RetroVerdict[],
  notes: Record<string, string>,
): Promise<RetroObservation[]> {
  const prompt = buildSynthesisPrompt(evidence, verdicts, notes);
  const raw = await call(deps, cost, "retro:synthesis", prompt);
  if (raw === null) return [];
  const parsed = safeJsonParse<{ observations?: unknown }>(raw, { observations: [] });
  return normalizeObservations(parsed.observations, evidence);
}

function buildSynthesisPrompt(
  evidence: RetroEvidence,
  verdicts: RetroVerdict[],
  notes: Record<string, string>,
): string {
  const counts = countVerdicts(verdicts);
  const lines: string[] = [
    "What about Boop would have prevented this run's outcome?",
    "",
    "Every suggestion is a change to Boop. The reviewed repository is evidence, never the subject.",
    "",
    `Run: ${evidence.run.owner}/${evidence.run.repo}#${evidence.run.prNumber}`,
    "",
    "## Verdicts",
    `- ${counts.true_positive} true positive, ${counts.false_positive} false positive, ${counts.wrong_severity} wrong severity, ${counts.missed} missed`,
  ];
  for (const v of verdicts) {
    lines.push(`- ${v.id}: ${v.verdict} — ${v.rationale}`);
  }

  lines.push("", "## Autopsy notes");
  for (const [k, v] of Object.entries(notes)) {
    lines.push(`- ${k}: ${v}`);
  }

  lines.push(
    "",
    "## Rules",
    "- `signature` is the aggregation key. Reuse a stable kebab-case slug so repeated observations count together.",
    "- `evidence[]` needs at least one concrete pointer: an artifact filename, a findings row id, or a telemetry field with its value.",
    "- `high` severity needs ≥2 independent pointers, or one pointer plus a shape you can state as a mechanical check. One run is an anecdote.",
    "- `suggested_change` is a change to Boop. Never name a file from the reviewed repo as the thing to change.",
    "",
    'Return JSON: {"observations":[{"subsystem":"…","signature":"…","severity":"low|medium|high","claim":"…","evidence":["…"],"suggested_change":"…"}]}',
  );
  return lines.join("\n");
}

/**
 * Drop anything the schema cannot carry: an unknown subsystem, an empty
 * evidence array, or a signature that is not a slug. This is the boundary
 * enforcement of the rubric's evidence rule — enforced here rather than
 * trusted to the model, because BOOP-350's guard is a backstop and this is
 * the primary mechanism.
 */
function normalizeObservations(
  raw: unknown,
  evidence: RetroEvidence,
): RetroObservation[] {
  const out: RetroObservation[] = [];
  for (const entry of asArray(raw)) {
    if (!isRecord(entry)) continue;
    const subsystem = entry.subsystem;
    if (typeof subsystem !== "string" || !SUBSYSTEMS.has(subsystem)) continue;
    const signature = entry.signature;
    if (typeof signature !== "string" || !isSlug(signature)) continue;
    const severity = entry.severity;
    if (typeof severity !== "string" || !SEVERITIES.has(severity)) continue;
    const claim = entry.claim;
    const suggested = entry.suggested_change;
    if (typeof claim !== "string" || !claim.trim()) continue;
    if (typeof suggested !== "string" || !suggested.trim()) continue;
    const evidenceList = asArray(entry.evidence)
      .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
      .map((e) => e.slice(0, 400));
    // The evidence rule, enforced.
    if (evidenceList.length === 0) continue;
    out.push({
      subsystem: subsystem as RetroSubsystem,
      signature,
      severity: severity as RetroObservation["severity"],
      claim: claim.slice(0, 2000),
      evidence: evidenceList,
      suggested_change: suggested.slice(0, 2000),
    });
  }
  void evidence;
  return out;
}

/** A signature must be a stable kebab-case slug. Free-form prose here is
 *  what makes `retro_themes` dead on arrival, so it is rejected rather than
 *  slugified behind the operator's back. */
function isSlug(s: string): boolean {
  const t = s.trim();
  if (!t || t.length > 120) return false;
  return /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(t);
}

function countVerdicts(verdicts: RetroVerdict[]): Record<string, number> {
  const out = {
    true_positive: 0,
    false_positive: 0,
    wrong_severity: 0,
    missed: 0,
  };
  for (const v of verdicts) out[v.verdict] += 1;
  return out;
}

// --- Shared ---------------------------------------------------------------

/**
 * One bounded LLM call. Returns the raw text, or null when the call failed —
 * a failed pass degrades the analysis, it does not fail the run. The
 * fail-forward shape here matches the validator's (validate.ts:162): the
 * analyzer's value is what it managed to say, not whether all three passes
 * spoke.
 */
async function call(
  deps: RetroDeps,
  cost: RetroCost,
  stage: string,
  prompt: string,
): Promise<string | null> {
  try {
    const result = await deps.callOpenRouter(prompt, {
      model: deps.model,
      env: deps.env,
      stage,
      timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      reasoning: { effort: "low", exclude: true },
      system: deps.rubric,
    });
    const text = stripJsonFence(result?.text ?? "").trim();
    if (!text) {
      deps.log?.(stage, "empty reply; pass skipped");
      return null;
    }
    cost.calls += 1;
    cost.inputTokens += num(result?.usage?.inputTokens);
    cost.outputTokens += num(result?.usage?.outputTokens);
    cost.costUsd += num(result?.usage?.cost ?? result?.usage?.costUsd ?? result?.usage?.cost_usd);
    return text;
  } catch (err) {
    deps.log?.(stage, "call failed; pass skipped", {
      err: String(err instanceof Error ? err.message : err),
    });
    return null;
  }
}

function isNegativeEmoji(emoji: string): boolean {
  return emoji === "👎" || emoji === "-1" || emoji.toLowerCase() === "thumbsdown";
}

/** Coerce a possibly-unknown usage field to a finite number. Usage arrives
 *  from a third-party shape, so a string or a missing key must not poison the
 *  cost total that BOOP-350's budget ceiling depends on. */
function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function asRecord(v: unknown): Record<string, unknown> {
  return isRecord(v) ? v : {};
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export type { FindingVerdict };