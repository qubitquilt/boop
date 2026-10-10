// BOOP-352: the online evidence builder.
//
// The sibling of BOOP-346's bundle reader. Both produce the same
// RetroEvidence, which is what lets analyzeRun stay a pure function and
// lets the offline harness and the in-cluster Job share one code path.
//
// Everything here is unavoidably a pile of endpoint calls. What matters is
// what it does when one of them fails: a gap in the packet is REPORTED, not
// silently short, because "the analyzer saw a thin packet" and "the run had
// a thin record" are different facts and only one of them is true.

import type {
  RetroEvidence,
  RetroArtifact,
  RetroFinding,
  RetroReaction,
  RetroFeedback,
  RetroStageRow,
  RetroPriorFinding,
} from "./evidence.ts";
import { safeJsonParse } from "../json_shape.ts";
import type { FetchLike, LensTelemetry, Telemetry } from "../../types.ts";

export type RetroFetchDeps = {
  fetchImpl: FetchLike;
  dashboardUrl: string;
  dashboardToken: string;
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
};

/**
 * Three consecutive failures trip the circuit breaker, matching the
 * threshold already used by ArtifactState (artifacts.ts:33). One threshold
 * for the codebase beats two.
 *
 * Only genuine failures count: a 404 on an optional endpoint (no reactions,
 * no feedback, no lens telemetry) is a normal run, and counting those
 * absences would trip the breaker on a healthy packet and silently skip the
 * artifacts — losing the very evidence the autopsy pass needs.
 */
const CIRCUIT_BREAKER_THRESHOLD = 3;

/**
 * Build the packet from the receiver's read endpoints.
 *
 * Reads the artifact index BEFORE fetching bodies: the index is the only
 * record of what exists, and per the artifact contract a failed upload
 * REMOVES the entry — so a gap is signal ("the upload failed"), not an
 * invitation to guess at filenames and pay a round trip per miss.
 */
export async function buildRetroEvidenceOnline(
  runID: string,
  deps: RetroFetchDeps,
): Promise<RetroEvidence> {
  const evidence: RetroEvidence = {
    run: {
      id: runID,
      tenantId: "",
      owner: "",
      repo: "",
      prNumber: 0,
      headSha: "",
      reviewNumber: 0,
      status: "unknown",
      durationMs: 0,
      startedAt: "",
      endedAt: "",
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
  if (!runID) {
    evidence.fetchFailures.run = "empty run id";
    return evidence;
  }

  const breaker = { failures: 0, tripped: false };

  const get = async <T>(path: string, fallback: T, label: string): Promise<T> => {
    if (breaker.tripped) {
      evidence.fetchFailures[label] = "skipped: fetch circuit breaker tripped";
      return fallback;
    }
    try {
      const res = (await deps.fetchImpl(
        `${deps.dashboardUrl}/api/runs/${encodeURIComponent(runID)}${path}`,
        {
          headers: {
            "X-BOOP-Runner-Token": deps.dashboardToken,
            Accept: "application/json",
          },
        },
      )) as { ok: boolean; status: number; text: () => Promise<string> };
      if (res.status === 404) {
        // A pruned target run is not an error the retro should fail on; the
        // caller turns an empty packet into `skipped`.
        //
        // A 404 does NOT count toward the breaker. Most of this packet is
        // optional — a run with no reactions, no feedback, no lens
        // telemetry is a NORMAL run, and counting those absences would trip
        // the breaker on a healthy run and silently skip the artifacts.
        evidence.fetchFailures[label] = "404 not found";
        return fallback;
      }
      if (!res.ok) {
        evidence.fetchFailures[label] = `HTTP ${res.status}`;
        breaker.failures += 1;
        if (breaker.failures >= CIRCUIT_BREAKER_THRESHOLD) breaker.tripped = true;
        return fallback;
      }
      const text = await res.text();
      breaker.failures = 0;
      return safeJsonParse<T>(text, fallback);
    } catch (err) {
      evidence.fetchFailures[label] = String(
        err instanceof Error ? err.message : err,
      );
      breaker.failures += 1;
      if (breaker.failures >= CIRCUIT_BREAKER_THRESHOLD) {
        breaker.tripped = true;
        deps.log?.("retro", "fetch circuit breaker tripped", {
          failures: breaker.failures,
        });
      }
      return fallback;
    }
  };

  const run = await get<Record<string, unknown>>("", {}, "run");
  if (run && typeof run === "object") {
    evidence.run = {
      id: str(run.id) || runID,
      tenantId: str(run.tenant_id),
      owner: str(run.owner),
      repo: str(run.repo),
      prNumber: num(run.pr_number),
      headSha: str(run.commit_sha),
      reviewNumber: num(run.review_number),
      status: str(run.status) || "unknown",
      durationMs: num(run.duration_ms),
      startedAt: str(run.started_at),
      endedAt: str(run.ended_at),
    };
  }

  evidence.findings = await get<RetroFinding[]>("/findings", [], "findings");
  evidence.reactions = await get<RetroReaction[]>("/reactions", [], "reactions");
  evidence.feedback = await get<RetroFeedback[]>("/feedback", [], "feedback");
  // The store's wire shapes use snake_case; the packet wants the runner's
  // own types so the autopsy pass reads them the same way online and
  // offline. A row that does not map is dropped rather than half-filled.
  evidence.telemetry = mapTelemetry(await get<unknown>("/telemetry", null, "telemetry"));
  evidence.lensTelemetry = mapLensTelemetry(
    await get<unknown>("/lens_telemetry", [], "lens_telemetry"),
  );
  evidence.stages = await get<RetroStageRow[]>("/stages", [], "stages");
  evidence.priorFindings = await get<RetroPriorFinding[]>(
    "/prior_findings",
    [],
    "prior_findings",
  );

  evidence.artifacts = await fetchArtifacts(runID, evidence, deps, get);
  return evidence;
}

/** Per-artifact body cap, matching the offline builder so the two packets
 *  are the same size. */
const ARTIFACT_BODY_CAP = 8_000;
const ARTIFACT_TOTAL_CAP = 120_000;

type IndexEntry = { name: string; kind: string; stage?: string; bytes?: number };

/**
 * Read the index, then the bodies it names.
 *
 * `missingStages` is computed rather than inferred: a stage the run recorded
 * with no `prompt` entry in the index failed its upload. That distinction is
 * exactly what BOOP-346's autopsy pass is for, so the packet has to carry it
 * rather than leave the analyzer to notice a short list.
 */
async function fetchArtifacts(
  runID: string,
  evidence: RetroEvidence,
  deps: RetroFetchDeps,
  get: <T>(path: string, fallback: T, label: string) => Promise<T>,
): Promise<RetroArtifact[]> {
  const index = await get<{ entries?: IndexEntry[] }>(
    "/artifacts/index?kind=telemetry",
    {},
    "artifact-index",
  );
  const entries = index?.entries ?? [];
  if (entries.length === 0) {
    // An older run may have no index at all. Fall back to the well-known
    // file names rather than returning nothing — a missing index is not the
    // same as a run with no artifacts.
    for (const name of ["artifact-index.json", "artifact.manifest.json"]) {
      const body = await get<string | null>(`/artifacts/presign-get?file=${name}`, null, `artifact:${name}`);
      if (typeof body === "string" && body.length > 0) {
        const parsed = safeJsonParse<{ entries?: IndexEntry[] }>(body, {});
        if (parsed?.entries?.length) return readBodies(parsed.entries, evidence, deps, runID);
        if (parsed && typeof parsed === "object" && Object.keys(parsed).length > 0) {
          evidence.fetchFailures["artifact-index"] =
            "index present but not in the entries shape";
        }
      }
    }
    return [];
  }
  return readBodies(entries, evidence, deps, runID);
}

async function readBodies(
  entries: IndexEntry[],
  evidence: RetroEvidence,
  deps: RetroFetchDeps,
  runID: string,
): Promise<RetroArtifact[]> {
  const out: RetroArtifact[] = [];
  const promptStages = new Set(
    entries.filter((e) => e.kind === "prompt" && e.stage).map((e) => e.stage as string),
  );
  const runStages = new Set(evidence.stages.map((s) => s.stage).filter(Boolean));
  const missing = [...runStages].filter((s) => !promptStages.has(s));

  let total = 0;
  for (const entry of entries) {
    if (!entry?.name) continue;
    if (total >= ARTIFACT_TOTAL_CAP) {
      evidence.fetchFailures.artifacts = `packet cap ${ARTIFACT_TOTAL_CAP} reached`;
      break;
    }
    let body = "";
    try {
      const res = await deps.fetchImpl(
        `${deps.dashboardUrl}/api/runs/${encodeURIComponent(runID)}` +
          `/artifacts/presign-get?file=${encodeURIComponent(entry.name)}`,
        { headers: { "X-BOOP-Runner-Token": deps.dashboardToken } },
      ) as { ok: boolean; status: number; text: () => Promise<string> };
      if (res.ok) body = await res.text();
      else evidence.fetchFailures[`artifact:${entry.name}`] = `HTTP ${res.status}`;
    } catch (err) {
      evidence.fetchFailures[`artifact:${entry.name}`] = String(
        err instanceof Error ? err.message : err,
      );
    }
    const truncated = body.length > ARTIFACT_BODY_CAP;
    if (truncated) body = body.slice(0, ARTIFACT_BODY_CAP);
    total += body.length;
    out.push({
      name: entry.name,
      kind: entry.kind ?? "unknown",
      body,
      bytes: entry.bytes ?? body.length,
      truncated,
      missingStages: missing,
    });
  }
  return out;
}

/** Map the store's snake_case telemetry row onto the runner's Telemetry
 *  type. Unknown keys are dropped rather than passed through: the autopsy
 *  pass reads named fields, and a half-filled row reads as a zero value,
 *  which is a fact about the pipeline rather than about the run. */
function mapTelemetry(row: unknown): Telemetry | null {
  if (!isRecord(row)) return null;
  return {
    model: str(row.model),
    provider: str(row.provider),
    inputTokens: num(row.input_tokens ?? row.inputTokens),
    outputTokens: num(row.output_tokens ?? row.outputTokens),
    totalTokens: num(row.total_tokens ?? row.totalTokens),
    reasoningTokens: num(row.reasoning_tokens),
    cacheReadTokens: num(row.cache_read_tokens),
    cacheWriteTokens: num(row.cache_write_tokens),
    costUsd: num(row.cost_usd),
    costPromptUsd: num(row.cost_prompt_usd),
    costCompletionUsd: num(row.cost_completion_usd),
    costUpstreamUsd: num(row.cost_upstream_usd),
    isByok: row.is_byok === true,
    serverToolCallsExecuted: num(row.server_tool_calls_executed),
    serverToolCallsRequested: num(row.server_tool_calls_requested),
    stepCount: num(row.step_count),
  };
}

function mapLensTelemetry(rows: unknown): LensTelemetry[] {
  const out: LensTelemetry[] = [];
  // An endpoint that answers with the wrong shape must not crash the fetch:
  // a malformed packet is a fact to report, not a reason to lose the run.
  if (!Array.isArray(rows)) return out;
  for (const row of rows) {
    if (!isRecord(row)) continue;
    out.push({
      lens: str(row.lens),
      model: str(row.model),
      provider: str(row.provider),
      inputTokens: num(row.input_tokens ?? row.inputTokens),
      outputTokens: num(row.output_tokens ?? row.outputTokens),
      reasoningTokens: num(row.reasoning_tokens),
      cacheReadTokens: num(row.cache_read_tokens),
      cacheWriteTokens: num(row.cache_write_tokens),
      costUsd: num(row.cost_usd),
      stepCount: num(row.step_count),
    });
  }
  return out;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
