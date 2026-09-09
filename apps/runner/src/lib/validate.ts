// Findings validator (challenge/confirm pass).
//
// The meta-review sub-stage runs this between gather and
// narrate. Each finding is challenged: is it real? Is the
// severity right? Three verdicts per finding:
//
//   confirmed  the finding stands as reported
//   rejected   the finding is wrong / not actionable; it is
//              moved to state.rejectedFindings and never
//              reaches the narrator
//   revised    the finding is real but the severity is off;
//              the validator's severity replaces the expert's
//
// Fail-forward contract: on ANY validator failure (LLM error,
// empty reply, parse miss, timeout) every finding is returned
// as `confirmed` with reason "validator unavailable". The run
// posts a review rather than nothing — a possibly-imperfect
// review beats no review.
//
// Two passes:
//   1. Mechanical pre-pass (no LLM): a finding whose path is
//      not in the diff's changed-file list is rejected
//      outright — the expert cited a file the PR never
//      touched.
//   2. LLM pass: one cheap chat completion over the surviving
//      findings' titles/bodies/locations, returning a JSON
//      verdict array.

import type {
  Ctx,
  Deps,
  Finding,
  FindingVerdict,
} from "../types.ts";
import { reviewRange } from "./security.ts";
import { stripOpenRouterPrefix } from "./openrouter.ts";
import { safeJsonParse } from "./json_shape.ts";

const VALIDATE_TIMEOUT_MS = 120_000;
const VALIDATE_MAX_FINDINGS = 40;
const VALIDATE_MAX_BODY_CHARS = 500;

export const VALIDATOR_FALLBACK_REASON = "validator unavailable";

// validateFindings is the production validator. Mechanical
// pass first, then the LLM challenge on the survivors.
export async function defaultValidateFindings(
  findings: Finding[],
  ctx: Ctx,
  deps: Deps,
): Promise<FindingVerdict[]> {
  if (!Array.isArray(findings) || findings.length === 0) return [];
  const { kept, mechanicallyRejected } = await mechanicalPass(findings, ctx, deps);
  const verdicts: FindingVerdict[] = mechanicallyRejected;
  if (kept.length === 0) return verdicts;
  const llmVerdicts = await llmPass(kept, ctx, deps);
  return [...verdicts, ...llmVerdicts];
}

// mechanicalPass rejects findings citing a path outside the
// diff's changed-file list. The diff read is best-effort: on
// any git failure the pass is a no-op (the LLM pass judges
// everything).
async function mechanicalPass(
  findings: Finding[],
  ctx: Ctx,
  deps: Deps,
): Promise<{ kept: Finding[]; mechanicallyRejected: FindingVerdict[] }> {
  const range = reviewRange(ctx);
  const repoDir = deps.paths?.repoDir;
  const execFile = deps.execFile;
  if (!range || !repoDir || typeof execFile !== "function") {
    return { kept: findings, mechanicallyRejected: [] };
  }
  let files: Set<string>;
  try {
    const { stdout } = await execFile(
      "git",
      ["diff", "--name-only", range],
      { cwd: repoDir, maxBuffer: 1 << 20 },
    );
    files = new Set(
      String(stdout)
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean),
    );
  } catch (err) {
    deps.log?.("validate", "git diff --name-only failed; skipping mechanical pass", {
      err: String(err instanceof Error ? err.message : err),
    });
    return { kept: findings, mechanicallyRejected: [] };
  }
  const kept: Finding[] = [];
  const mechanicallyRejected: FindingVerdict[] = [];
  for (const f of findings) {
    if (f?.path && !files.has(f.path)) {
      mechanicallyRejected.push({
        id: f.id,
        verdict: "rejected",
        reason: "path not in diff",
      });
    } else {
      kept.push(f);
    }
  }
  return { kept, mechanicallyRejected };
}

// llmPass challenges the surviving findings in one chat
// completion. Any failure → all confirmed (fail forward).
async function llmPass(
  findings: Finding[],
  ctx: Ctx,
  deps: Deps,
): Promise<FindingVerdict[]> {
  const confirmed = findings.map((f) => ({
    id: f.id,
    verdict: "confirmed" as const,
    reason: VALIDATOR_FALLBACK_REASON,
  }));
  const model = stripOpenRouterPrefix(ctx.openrouterModel || "");
  if (!model) return confirmed;
  const callOpenRouterFn =
    deps.callOpenRouter ||
    (await import("./openrouter.ts")).callOpenRouter;
  const prompt = buildValidatePrompt(findings);
  let text = "";
  try {
    const callResult = await callOpenRouterFn(prompt, {
      ...deps,
      model,
      timeoutMs: VALIDATE_TIMEOUT_MS,
      // Same contract as the classifier: a bounded challenge
      // pass, not deep analysis. Low reasoning effort keeps a
      // thinking model inside the 120s budget (the classifier
      // aborted at 30s on default effort with deepseek-v4-flash).
      reasoning: { effort: "low", exclude: true },
    });
    text = (callResult?.text || "").trim();
  } catch (err) {
    deps.log?.("validate", "validator llm call failed; fail-forward confirm", {
      err: String(err instanceof Error ? err.message : err),
    });
    return confirmed;
  }
  if (!text) {
    deps.log?.("validate", "validator empty reply; fail-forward confirm");
    return confirmed;
  }
  const parsed = parseVerdicts(text);
  if (parsed.length === 0) {
    deps.log?.("validate", "validator reply unparseable; fail-forward confirm", {
      bytes: text.length,
    });
    return confirmed;
  }
  // Verdicts for findings the validator skipped default to
  // confirmed so the fail-forward contract holds per finding.
  const seen = new Set(parsed.map((v) => v.id));
  const defaults = findings
    .filter((f) => !seen.has(f.id))
    .map((f) => ({
      id: f.id,
      verdict: "confirmed" as const,
      reason: VALIDATOR_FALLBACK_REASON,
    }));
  return [...parsed, ...defaults];
}

export function buildValidatePrompt(findings: Finding[]): string {
  const rows = findings
    .slice(0, VALIDATE_MAX_FINDINGS)
    .map((f, i) => {
      const loc = f.path
        ? `${f.path}${Number.isInteger(f.line) ? `:${f.line}` : ""}`
        : "(no location)";
      const body = (f.body || "").slice(0, VALIDATE_MAX_BODY_CHARS);
      return [
        `## ${i + 1}. id: ${f.id}`,
        `expert: ${f.expert}`,
        `severity: ${f.severity}`,
        `location: ${loc}`,
        `title: ${f.title}`,
        `body: ${body}`,
      ].join("\n");
    })
    .join("\n\n");
  return [
    "# Task",
    "",
    "You are the challenge pass of a multi-expert PR review.",
    "For each finding below, decide:",
    "",
    "  - Is it REAL? Would it survive an honest 'I disagree'",
    "    from the PR author? A finding that restates what the",
    "    code obviously does on purpose, misreads the diff, or",
    "    cites code that does not exist is REJECTED.",
    "  - Is the SEVERITY right? blocking = would survive an",
    "    honest 'I disagree' and must be fixed before merge;",
    "    follow-up = real, fix soon; optional = nice to have;",
    "    info = context, no action required. If the reported",
    "    severity is inflated or deflated, REVISE it.",
    "",
    "# Output spec",
    "",
    "Return a single JSON object:",
    "",
    "```json",
    "{",
    '  "verdicts": [',
    "    {",
    '      "id": "the finding id",',
    '      "verdict": "confirmed | rejected | revised",',
    '      "severity": "blocking | follow-up | optional | info",  // revised only',
    '      "reason": "one sentence"',
    "    }",
    "  ]",
    "}",
    "```",
    "",
    "Rules:",
    "- One verdict per finding id. Do not invent ids.",
    "- Use \"revised\" only when the finding is real but the",
    "  severity changes; include the new severity.",
    "- Be skeptical but fair: an empty verdict list is worse",
    "  than a wrong one — challenge, do not rubber-stamp.",
    "- The JSON object is the entire response. No preamble.",
    "",
    "# Findings",
    "",
    rows,
  ].join("\n");
}

export function parseVerdicts(text: string): FindingVerdict[] {
  const parsed = safeJsonParse<{ verdicts?: unknown } | null>(
    text || "",
    null,
  );
  if (!parsed || typeof parsed !== "object") return [];
  const verdicts = Array.isArray(parsed.verdicts) ? parsed.verdicts : [];
  const out: FindingVerdict[] = [];
  for (const v of verdicts) {
    if (!v || typeof v !== "object") continue;
    const rec = v as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id) continue;
    if (
      rec.verdict !== "confirmed" &&
      rec.verdict !== "rejected" &&
      rec.verdict !== "revised"
    ) {
      continue;
    }
    const severity = normalizeVerdictSeverity(rec.severity);
    if (rec.verdict === "revised" && !severity) continue;
    out.push({
      id: rec.id,
      verdict: rec.verdict,
      ...(severity ? { severity } : {}),
      ...(typeof rec.reason === "string" ? { reason: rec.reason.slice(0, 300) } : {}),
    });
  }
  return out;
}

function normalizeVerdictSeverity(
  s: unknown,
): Finding["severity"] | null {
  switch (s) {
    case "blocking":
    case "follow-up":
    case "optional":
    case "info":
      return s;
    default:
      return null;
  }
}

// applyVerdicts folds the validator's verdicts into the
// findings list. Rejected findings are returned separately
// (with rejected_reason stamped) so the caller can move them
// to state.rejectedFindings. Confirmed findings pass through
// untouched; revised findings keep their id/expert/body but
// carry the validator's severity + a validation note appended
// to the body so the narrator and the author see who changed
// the label and why.
export function applyVerdicts(
  findings: Finding[],
  verdicts: FindingVerdict[],
): { kept: Finding[]; rejected: Finding[]; revised: number } {
  const byId = new Map<string, FindingVerdict>();
  for (const v of verdicts || []) byId.set(v.id, v);
  const kept: Finding[] = [];
  const rejected: Finding[] = [];
  let revised = 0;
  for (const raw of findings || []) {
    // Null / undefined entries in the findings list are dropped
    // (fail-forward: a garbage entry should never reach the
    // narrator, but it must not crash the pass either).
    if (!raw || typeof raw !== "object") continue;
    const f = raw as Finding;
    const v = byId.get(f.id);
    if (!v || v.verdict === "confirmed") {
      kept.push(f);
      continue;
    }
    if (v.verdict === "rejected") {
      rejected.push({
        ...f,
        rejected_reason: `validator: ${v.reason || "rejected by challenge pass"}`,
      });
      continue;
    }
    // revised
    if (v.severity && v.severity !== f.severity) {
      revised += 1;
      kept.push({
        ...f,
        severity: v.severity,
        body: `${f.body}\n\n(severity revised by challenge pass: ${f.severity} → ${v.severity}${v.reason ? ` — ${v.reason}` : ""})`,
      });
    } else {
      kept.push(f);
    }
  }
  return { kept, rejected, revised };
}
