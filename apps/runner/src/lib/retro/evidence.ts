// BOOP-95: the retrospective evidence packet.
//
// The analyzer (`analyzeRun`) is a pure function over `RetroEvidence`.
// It takes this type and nothing else — no fs, no HTTP, no Postgres. That
// constraint is the whole point: the offline harness (scripts/retro-offline.ts)
// and the in-cluster Job (BOOP-101) build the same packet from two different
// sources, and because every pass downstream reads only the packet they
// cannot drift into two implementations.
//
// `buildRetroEvidenceFromBundle` reads a local `bun run review` bundle.
// BOOP-101's `fetch.ts` is the online sibling that produces the identical type
// from the receiver's read endpoints.

import type { Finding, LensTelemetry, PriorFindingStatus, Telemetry } from "../../types.ts";

// --- Packet shape ---------------------------------------------------------

/** One emitted finding — posted or rejected. The analyzer sees both. */
export type RetroFinding = {
  id: string;
  expert: string;
  severity: Finding["severity"];
  title: string;
  body: string;
  path?: string;
  line?: number;
  /** Set by the kill filter on rejected candidates. Absent on posted. */
  rejected_reason?: string;
  /**
   * BOOP-96/BOOP-91. `reject_stage` is the join key
   * (`kill_filter.no_anchor` | `kill_filter.too_short` |
   * `validator.rejected` | `validator.not_in_diff` | `repag.re_gate`);
   * `rejected_reason` stays the human-readable detail a retro quotes
   * verbatim. Absent offline — the bundle predates the column.
   */
  reject_stage?: string;
  /** BOOP-97. The validator's own one-sentence rationale. */
  validator_reason?: string;
  /** BOOP-97. `confirmed|rejected|revised|unavailable`. */
  validator_verdict?: string;
};

/** A 👎 joined to a findings.pk. Empty offline. */
export type RetroReaction = {
  finding_pk: number;
  finding_id: string;
  emoji: string;
  user_login: string;
  created_at: string;
};

/** Explicit 1–5 rating plus a category. Empty offline. */
export type RetroFeedback = {
  rating: number;
  category: string;
  comment?: string;
  user_id?: string;
  created_at: string;
};

export type RetroStageRow = {
  stage: string;
  started_at: string;
  ended_at?: string | null;
  duration_ms?: number | null;
  meta?: string;
};

/**
 * One recorded artifact. `missingStages` is explicit rather than inferred
 * from a short list: per the artifact-index contract a failed upload REMOVES
 * the entry from the index, so a gap is signal ("the upload failed"), not
 * evidence that the stage did not run. The autopsy pass reads the
 * difference, so the packet must carry it.
 */
export type RetroArtifact = {
  /** The name the packet refers to this object by. */
  name: string;
  /** Recorded kind: prompt | response | diff | tool_invocation | telemetry. */
  kind: string;
  /** Parsed body. Truncated by the builder at a per-artifact cap. */
  body: string;
  /** Bytes of the original body, before truncation. */
  bytes: number;
  truncated: boolean;
  /**
   * Stages the run recorded but whose `prompt` artifact is absent from the
   * index. Present only when the packet was built from a complete index.
   */
  missingStages: string[];
};

/** BOOP-96. Empty offline until that ticket's endpoint exists. */
export type RetroPriorFinding = {
  finding_id: string;
  status: PriorFindingStatus;
  rationale?: string;
};

export type RetroEvidence = {
  run: {
    id: string;
    tenantId: string;
    owner: string;
    repo: string;
    prNumber: number;
    headSha: string;
    reviewNumber: number;
    status: string;
    durationMs: number;
    startedAt: string;
    endedAt: string;
  };
  /** Postgres rows. Present in both modes. */
  findings: RetroFinding[];
  reactions: RetroReaction[];
  feedback: RetroFeedback[];
  telemetry: Telemetry | null;
  lensTelemetry: LensTelemetry[];
  stages: RetroStageRow[];
  /** RustFS objects (or bundle files). Present in both modes. */
  artifacts: RetroArtifact[];
  /** Only online (BOOP-101+). [] offline. */
  priorFindings: RetroPriorFinding[];
  /**
   * Anything the builder could not read, keyed by source. The autopsy pass
   * reports it rather than treating a partial packet as complete.
   */
  fetchFailures: Record<string, string>;
};

// --- Builders -------------------------------------------------------------

/** Per-artifact body cap. A 25-finding run's prompt+response set is ~400KB;
 *  the autopsy pass wants the shape, not the prose. */
const ARTIFACT_BODY_CAP = 8_000;

/** Per-packet cap across all artifacts, so one huge response cannot crowd
 *  out the rest of the evidence. */
const ARTIFACT_TOTAL_CAP = 120_000;

type BundleRunMeta = {
  id?: string;
  owner?: string;
  repo?: string;
  pr?: number;
  headSha?: string;
  reviewNumber?: number;
  status?: string;
  durationMs?: number;
  startedAt?: string;
  endedAt?: string;
  tenantId?: string;
};

/**
 * Read a local review bundle's `output/` directory and build the packet.
 *
 * The directory is the one `bun run review` writes: findings.json (the
 * whole emitted ledger, `{ posted, rejected }`), telemetry.json,
 * prior-findings.json, coverage.json, diff/files-changed.json, plus
 * artifact-index.json when BOOP-65 streams are on. Every file is optional —
 * a bundle missing a file yields an empty field, not a throw, so a
 * half-written bundle still produces a packet the autopsy pass can report
 * on.
 *
 * `readFile` is injected so tests never touch disk.
 */
export async function buildRetroEvidenceFromBundle(
  dir: string,
  meta: BundleRunMeta,
  readFile: (p: string) => Promise<string>,
): Promise<RetroEvidence> {
  const evidence: RetroEvidence = {
    run: {
      id: meta.id ?? "",
      tenantId: meta.tenantId ?? "",
      owner: meta.owner ?? "",
      repo: meta.repo ?? "",
      prNumber: meta.pr ?? 0,
      headSha: meta.headSha ?? "",
      reviewNumber: meta.reviewNumber ?? 0,
      status: meta.status ?? "unknown",
      durationMs: meta.durationMs ?? 0,
      startedAt: meta.startedAt ?? "",
      endedAt: meta.endedAt ?? "",
    },
    findings: [],
    reactions: [],
    feedback: [],
    telemetry: null,
    lensTelemetry: [],
    stages: [],
    artifacts: [],
    priorFindings: [],
    fetchFailures: {},
  };

  const readJson = async <T>(name: string, fallback: T): Promise<T> => {
    try {
      const raw = await readFile(`${dir}/${name}`);
      if (!raw.trim()) return fallback;
      return JSON.parse(raw) as T;
    } catch (err) {
      evidence.fetchFailures[name] = String(
        err instanceof Error ? err.message : err,
      );
      return fallback;
    }
  };

  // findings.json carries the whole emitted ledger — { posted, rejected }
  // (plus `folded`, which the packet does not consume). kill-filter.json
  // is aggregate counts only; reading a rejected array out of it was an
  // imagined shape this reader launched with, and the flat-array
  // expectation threw on every real bundle (BOOP-429 review Q1).
  const ledger = await readJson<unknown>("findings.json", null);
  evidence.findings = collectBundleFindings(ledger, evidence);
  evidence.telemetry = await readJson<Telemetry | null>("telemetry.json", null);
  evidence.lensTelemetry = await readJson<LensTelemetry[]>("lens-telemetry.json", []);
  evidence.stages = await readJson<RetroStageRow[]>("stages.json", []);
  evidence.priorFindings = readBundlePriorFindings(
    await readJson<{ findings?: unknown[] } | null>("prior-findings.json", null),
  );

  // artifact-index.json lists what exists. Reading it before guessing at
  // filenames is what BOOP-101's fetch layer does online, and it is why a
  // gap is reportable: the index is the only record of a failed upload.
  const index = await readJson<{ entries?: BundleIndexEntry[] } | null>(
    "artifact-index.json",
    null,
  );
  evidence.artifacts = await readBundleArtifacts(dir, index, readFile, evidence);

  return evidence;
}

type BundleIndexEntry = {
  name: string;
  kind: string;
  stage?: string;
  bytes?: number;
};

/**
 * Load each indexed artifact, capped. `missingStages` names every stage the
 * run recorded whose `prompt` entry is absent from the index — the
 * upload-failed-versus-did-not-run distinction the autopsy pass needs.
 */
async function readBundleArtifacts(
  dir: string,
  index: { entries?: BundleIndexEntry[] } | null,
  readFile: (p: string) => Promise<string>,
  evidence: RetroEvidence,
): Promise<RetroArtifact[]> {
  const entries = index?.entries ?? [];
  const seenStages = new Set<string>();
  const out: RetroArtifact[] = [];
  let total = 0;

  for (const entry of entries) {
    if (!entry?.name) continue;
    if (entry.stage) seenStages.add(entry.stage);
    // Stay inside the packet cap; a truncated tail is better than dropping
    // the evidence for later entries, so stop once the budget is gone.
    if (total >= ARTIFACT_TOTAL_CAP) {
      evidence.fetchFailures["artifacts"] = `packet cap ${ARTIFACT_TOTAL_CAP} reached`;
      break;
    }
    let body = "";
    try {
      body = await readFile(`${dir}/${entry.name}`);
    } catch (err) {
      evidence.fetchFailures[`artifact:${entry.name}`] = String(
        err instanceof Error ? err.message : err,
      );
      continue;
    }
    const bytes = entry.bytes ?? body.length;
    const truncated = body.length > ARTIFACT_BODY_CAP;
    if (truncated) body = body.slice(0, ARTIFACT_BODY_CAP);
    total += body.length;
    out.push({
      name: entry.name,
      kind: entry.kind ?? "unknown",
      body,
      bytes,
      truncated,
      missingStages: [],
    });
  }

  // A stage the run recorded but which has no prompt artifact failed its
  // upload; the index dropped the entry (artifacts.ts:635).
  const runStages = new Set(
    evidence.stages.map((s) => s.stage).filter(Boolean),
  );
  const promptStages = new Set(
    entries.filter((e) => e.kind === "prompt" && e.stage).map((e) => e.stage as string),
  );
  const missing = [...runStages].filter((s) => !promptStages.has(s));
  for (const artifact of out) artifact.missingStages = missing;

  return out;
}

/**
 * findings.json carries the whole emitted ledger — posted and rejected —
 * so the analyzer's pass 1 sees it, not just what reached the PR.
 *
 * The shape is checked, not assumed: a file that parses but does not carry
 * the arrays (writer-version skew, corruption, an empty file) is recorded
 * in fetchFailures rather than reading as a clean run that emitted nothing.
 * The writer emits both arrays every time, so a missing one is recorded
 * too, and a malformed half does not erase the good one — partial results
 * stay explicit.
 */
function collectBundleFindings(
  ledger: unknown,
  evidence: RetroEvidence,
): RetroFinding[] {
  const out: RetroFinding[] = [];
  if (!isRecord(ledger)) {
    // readJson already records a missing or unparseable file. Reaching
    // here without one means the file parsed to a non-object — a bare
    // array (the shape this reader once expected), a literal null, or an
    // empty file.
    if (!evidence.fetchFailures["findings.json"]) {
      evidence.fetchFailures["findings.json"] =
        "unexpected shape — expected { posted, rejected } arrays";
    }
    return out;
  }
  const posted = ledgerArray(ledger, "posted", evidence);
  const rejected = ledgerArray(ledger, "rejected", evidence);
  if (ledger.posted === undefined && ledger.rejected === undefined) {
    evidence.fetchFailures["findings.json"] =
      "unexpected shape — expected { posted, rejected } arrays";
    return out;
  }
  // The writer always emits both arrays, empty or not — a missing one is
  // writer-version skew or a truncated file, and the packet must not read
  // as complete without it (BOOP-429 re-review #3, B1).
  if (ledger.posted === undefined) {
    evidence.fetchFailures["findings.json:posted"] = "missing";
  }
  if (ledger.rejected === undefined) {
    evidence.fetchFailures["findings.json:rejected"] = "missing";
  }
  for (const raw of posted ?? []) {
    const f = toRetroFinding(raw);
    if (f) out.push(f);
  }
  for (const raw of rejected ?? []) {
    const f = toRetroFinding(raw);
    if (f) out.push(f);
  }
  return out;
}

/**
 * One ledger field: absent (recorded by the caller), or an array of the
 * runtime's own Finding objects — the writer serializes them verbatim,
 * which is the one cast at this trust boundary. Anything else is recorded
 * and treated as absent, so a malformed half cannot erase the good one.
 * Typing the elements as Finding is what puts the reader's key usage under
 * the compiler: an invented or renamed key in toRetroFinding is a tsc
 * error, not a silently absent field (BOOP-429 review round 2, O1).
 */
function ledgerArray(
  ledger: Record<string, unknown>,
  field: "posted" | "rejected",
  evidence: RetroEvidence,
): Finding[] | undefined {
  const value = ledger[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    evidence.fetchFailures[`findings.json:${field}`] = "not an array";
    return undefined;
  }
  return value as Finding[];
}

function toRetroFinding(raw: Finding): RetroFinding | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id) return null;
  return {
    id: raw.id,
    expert: typeof raw.expert === "string" ? raw.expert : "unknown",
    severity: normalizeSeverity(raw.severity),
    title: typeof raw.title === "string" ? raw.title : "",
    body: typeof raw.body === "string" ? raw.body : "",
    ...(typeof raw.path === "string" ? { path: raw.path } : {}),
    ...(typeof raw.line === "number" ? { line: raw.line } : {}),
    ...(typeof raw.rejected_reason === "string"
      ? { rejected_reason: raw.rejected_reason }
      : {}),
    ...(typeof raw.reject_stage === "string"
      ? { reject_stage: raw.reject_stage }
      : {}),
    // findings.json serializes Finding verbatim, so both validator fields
    // are camelCase there. The packet keeps the receiver-compatible
    // snake_case names the online fetch path delivers (fetch.ts), so the
    // offline and online packets stay shape-identical.
    ...(typeof raw.validatorReason === "string"
      ? { validator_reason: raw.validatorReason }
      : {}),
    ...(typeof raw.validatorVerdict === "string"
      ? { validator_verdict: raw.validatorVerdict }
      : {}),
  };
}

/** Coerce to the four-tier vocabulary; unknown severities become `info`
 *  rather than being dropped, because an unrecognised severity is itself
 *  something the autopsy pass should be able to see. */
function normalizeSeverity(raw: unknown): RetroFinding["severity"] {
  switch (raw) {
    case "blocking":
    case "follow-up":
    case "optional":
    case "info":
      return raw;
    default:
      return "info";
  }
}

function readBundlePriorFindings(
  raw: { findings?: unknown[] } | null,
): RetroPriorFinding[] {
  const out: RetroPriorFinding[] = [];
  for (const entry of raw?.findings ?? []) {
    if (!isRecord(entry)) continue;
    const id = entry.finding_id ?? entry.id;
    if (typeof id !== "string" || !id) continue;
    const status = entry.status;
    if (
      status !== "fixed" &&
      status !== "still-open" &&
      status !== "not-verifiable"
    ) {
      continue;
    }
    out.push({
      finding_id: id,
      status,
      ...(typeof entry.rationale === "string" ? { rationale: entry.rationale } : {}),
    });
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}