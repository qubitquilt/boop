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
// Fail-forward contract: on ANY validator failure (request
// error, missing answer, timeout, open breaker) every finding is
// returned as `confirmed` with reason "validator unavailable".
// The run posts a review rather than nothing — a possibly-
// imperfect review beats no review.
//
// BOOP-92: the challenge is now one Decisions request carrying
// four questions per surviving finding — `v_<id>` (the verdict),
// `s_<id>` (the severity, applied only when the verdict is
// `revised`), `e_<id>` (is there enough evidence to judge it at
// all?), and `x_<id>` (is it an external-fact claim, and is that
// claim cited in-repo or marked as an assumption?). Every question
// in a request is evaluated independently against the same state,
// which is what makes N findings cost one round trip.
//
// The evidence question is the point. The old prompt had no way to
// say "I have no useful signal", so a rubber-stamping model had
// to fake a `confirmed` to express it; the 2026-09-09
// higharc/canon#1 run spent 378 events confirming 10/10 findings
// with zero rejections. A `noul` gives "no evidence" a
// first-class answer, and a finding that fails it stays confirmed
// (fail-forward) while the low probability is recorded — so the
// distribution is visible even though no finding is dropped for
// lack of signal.
//
// Two passes:
//   1. Mechanical pre-pass (no request): a finding whose path is
//      not in the diff's changed-file list is rejected
//      outright — the expert cited a file the PR never
//      touched.
//   2. Decision pass: one request over the surviving findings.

import type {
  Ctx,
  Deps,
  Finding,
  FindingVerdict,
} from "../types.ts";
import { SEVERITY_ORDER } from "../types.ts";
import { reviewRange } from "./security.ts";
import { scopeDepsFrom, scopeForRun } from "./diff_scope.ts";
import { buildEvidencePack } from "./evidence.ts";
import {
  renderPriorVerdict,
  type RelevanceProvenanceRecord,
} from "./relevance_provenance.ts";
import { decisionLensRow, resolveDecider } from "./decisions/client.ts";
import { clearsThreshold, isDecisionEnabled } from "./decisions/policy.ts";
import type {
  ChoiceAnswer,
  DecisionAnswer,
  DecisionQuestion,
  DecisionsResponse,
  NoulAnswer,
} from "./decisions/types.ts";

// The revision note applyVerdicts appends to a revised finding's
// body. Stripped before re-appending so a finding that passes
// through two meta-review passes does not accumulate notes.
// Exported for unit tests.
export function stripRevisionAnnotation(body: string): string {
  // The linear equivalent of
  // `/\n*\(severity revised by challenge pass:[^\n]*\)[ \t]*$/`. The
  // note can only end the input, so the closing `)` is the last one on
  // the final line with nothing but spaces after it, and the leftmost
  // `(` of the marker is the one the regex would match; no character is
  // ever re-read.
  const marker = "(severity revised by challenge pass:";
  const lineStart = body.lastIndexOf("\n") + 1;
  const open = body.indexOf(marker, lineStart);
  if (open < 0) return body;
  let end = body.length;
  while (end > open && (body[end - 1] === " " || body[end - 1] === "\t")) end--;
  if (end <= open || body[end - 1] !== ")") return body;
  let start = open;
  while (start > 0 && body[start - 1] === "\n") start--;
  return body.slice(0, start);
}

export const VALIDATE_MAX_FINDINGS = 40;
const VALIDATE_MAX_BODY_CHARS = 500;
// BOOP-472: the external-fact question must see a citation or assumption
// marker wherever it sits in the body. The shared state keeps the 500-char
// excerpt for the other questions, but x_<i> gets a bounded full body so a
// long finding's evidence is not cut away before the citation is read.
// 4 KB matches the evidence pack's per-finding budget.
const VALIDATE_MAX_EXTERNAL_BODY_CHARS = 4_000;

// BOOP-66: per-expert stream-digest evidence caps. The digests
// live at <streamsDir>/<expert>/<expert>.summary.md (BOOP-65);
// the validator gets the head of each (tool calls + their results)
// so its verdicts ground in the expert's actual tool results
// instead of rubber-stamping well-written bodies. The 2026-09-09
// higharc/canon#1 run: 10/10 unconditional confirms = 378 events
// of spend with zero recorded rationale.
const VALIDATE_EVIDENCE_CHARS = 2_000;
const VALIDATE_EVIDENCE_MAX_EXPERTS = 3;

export const VALIDATOR_FALLBACK_REASON = "validator unavailable";
export const STACK_CUMULATIVE_SCOPE_REASON =
  "path in the stack's cumulative scope, not in this PR's diff";

// validateFindings is the production validator. Mechanical
// pass first, then the LLM challenge on the survivors.
export async function defaultValidateFindings(
  findings: Finding[],
  ctx: Ctx,
  deps: Deps,
): Promise<FindingVerdict[]> {
  if (!Array.isArray(findings) || findings.length === 0) return [];
  const { kept, mechanicallyRejected, stackScopeConfirmed } = await mechanicalPass(
    findings,
    ctx,
    deps,
  );
  const verdicts: FindingVerdict[] = [...mechanicallyRejected, ...stackScopeConfirmed];
  if (kept.length === 0) return verdicts;
  const llmVerdicts = await llmPass(kept, ctx, deps);
  return [...verdicts, ...llmVerdicts];
}

// mechanicalPass rejects findings citing a path outside the
// diff's changed-file list.
//
// BOOP-358: the list is the review scope's, not a second git read
// here. The scope is the one owner of the changed-file set, so a
// finding is checked against the same set the review was scoped to.
//
// The pass is best-effort: without a scope it is a no-op (the LLM
// pass judges everything). Rejecting a finding on a set nobody
// established would be worse than keeping it.
async function mechanicalPass(
  findings: Finding[],
  ctx: Ctx,
  deps: Deps,
): Promise<{
  kept: Finding[];
  mechanicallyRejected: FindingVerdict[];
  stackScopeConfirmed: FindingVerdict[];
}> {
  const scope = await scopeForRun(ctx, scopeDepsFrom(deps, ctx));
  if (!scope) {
    return { kept: findings, mechanicallyRejected: [], stackScopeConfirmed: [] };
  }
  const files = new Set(scope.changedFiles);
  const stackAncestorFiles = new Set(scope.stack?.ancestorFiles ?? []);
  // An empty set names no files, so it says nothing about whether a
  // finding's path belongs to the PR. The repo's invariant is that
  // doubt reviews MORE, never less, so the pass no-ops rather than
  // rejecting every finding on the strength of an empty list.
  if (files.size === 0) {
    return { kept: findings, mechanicallyRejected: [], stackScopeConfirmed: [] };
  }
  const kept: Finding[] = [];
  const mechanicallyRejected: FindingVerdict[] = [];
  const stackScopeConfirmed: FindingVerdict[] = [];
  for (const f of findings) {
    // #1366: a finding attributed to an ancestor PR, or citing a path in
    // the verified stack's cumulative scope (not this PR's own diff),
    // passes the validator with its distinct reason rather than being
    // rejected as "path not in diff".
    const inCumulativeStackScope =
      f?.stackOrigin?.kind === "ancestor" ||
      (Boolean(f?.path) && !files.has(f.path!) && stackAncestorFiles.has(f.path!));
    if (inCumulativeStackScope) {
      stackScopeConfirmed.push({
        id: f.id,
        verdict: "confirmed",
        reason: STACK_CUMULATIVE_SCOPE_REASON,
      });
    } else if (f?.path && !files.has(f.path)) {
      mechanicallyRejected.push({
        id: f.id,
        verdict: "rejected",
        reason: "path not in diff",
      });
    } else {
      kept.push(f);
    }
  }
  return { kept, mechanicallyRejected, stackScopeConfirmed };
}

// loadExpertEvidence reads the dispatched experts' stream digests
// (BOOP-65 artifacts) for the challenge prompt. Best-effort: any
// read failure (streams disabled, missing file, corrupt bytes)
// contributes nothing — the challenge runs on bodies alone, the
// pre-BOOP-66 behaviour.
async function loadExpertEvidence(
  experts: readonly string[],
  deps: Deps,
): Promise<Record<string, string>> {
  const streamsDir = (deps as { streamsDir?: string }).streamsDir;
  const runId = (deps as { runId?: string }).runId;
  const fs = deps.fs;
  if (!streamsDir || !runId || !fs || typeof fs.readFile !== "function") {
    return {};
  }
  const out: Record<string, string> = {};
  for (const expert of experts.slice(0, VALIDATE_EVIDENCE_MAX_EXPERTS)) {
    if (!expert) continue;
    try {
      const raw = await fs.readFile(
        `${streamsDir}/${expert}/${expert}.summary.md`,
        "utf8",
      );
      const text = String(raw || "");
      if (text.trim()) {
        out[expert] = text.slice(0, VALIDATE_EVIDENCE_CHARS);
      }
    } catch {
      // Digest missing (stage didn't stream, or the run is on an
      // older artifact) — skip silently.
    }
  }
  return out;
}

// The verdict vocabulary, as the choice criteria the provider
// reads. The wording is the old prompt's rubric, so the bar for a
// rejection does not move with the transport.
export const VERDICT_CRITERIA: Record<string, string> = {
  confirmed:
    "It stands as reported. It would survive an honest 'I disagree' from the PR author.",
  // BOOP-310: conservative review-filter framing. The asymmetry is the
  // whole point: a wrong comment is cheap, a deleted right one is not.
  // Protected subjects outrank a style objection, and a style-only
  // preference is not a finding at all.
  rejected:
    "Only when the diff or ground truth PROVES it wrong: it restates what the code obviously does on purpose, misreads the diff, or cites code that does not exist. Keeping a wrong comment costs seconds; deleting a right one destroys a finding silently. Never reject a finding about memory safety, concurrency, data loss, or a contract/linkage between systems unless the code proves that subject correct. A pure style preference is not a finding and may be rejected.",
  revised:
    "It is real but the reported severity overstates the risk; pair it with the correct severity. Do not revise a protected-subject finding downward on style grounds.",
};

// BOOP-472: the external-fact evidence rule. A finding that claims
// behavior of a tool, service, protocol, or file format not defined in
// the diff must cite in-repo evidence (config, docs, lockfile, vendored
// source) or be marked as an assumption. The 20261102-150555 bench
// retro (§4.7) traced 2 of 4 novel false positives to unmarked,
// uncited external claims (a Codex skill-discovery path and a Codex
// config format), so the challenge pass asks this per finding and an
// `uncited` answer rejects the finding.
//
// The choice set is the single source of truth for the gate below:
// `EXTERNAL_CLAIM_UNCITED` is typed from these keys, so renaming the
// `uncited` key is a compile error instead of a silent no-op.
const EXTERNAL_CLAIM_CRITERIA = {
  no_external_claim:
    "The finding asserts no behavior of an external tool, service, protocol, or file format; it is grounded entirely in this diff or repository.",
  cited:
    "The finding asserts external behavior AND cites the in-repo evidence for it (config, docs, lockfile, vendored source, or the diff itself).",
  assumption:
    "The finding asserts external behavior AND explicitly marks the claim as an assumption (`Assumption: <claim> — not verified in this repo`) rather than verified fact.",
  uncited:
    "The finding asserts external behavior with NO in-repo citation and NO assumption label — an unmarked, uncited external claim.",
} as const satisfies Record<string, string>;

type ExternalClaimChoice = keyof typeof EXTERNAL_CLAIM_CRITERIA;
const EXTERNAL_CLAIM_UNCITED: ExternalClaimChoice = "uncited";

// The canonical rule sentence shared with the narrator prompt
// (`openrouter/prompt.ts`) and the review contract
// (`review/_contract.md`). The x question renders it verbatim; each test
// pins the literal independently so a drift on any surface fails.
const EXTERNAL_FACT_RULE_SENTENCE =
  "asserts how an external tool, service, protocol, or file format behaves " +
  "must cite in-repo evidence (config, docs, lockfile, vendored source, or " +
  "the diff itself) or be marked as an assumption";

// The un-prefixed reason text handed to the verdict fold. `applyVerdicts`
// stamps `validator: ` on the finding, so this is NOT the value a
// consumer sees on `rejected_reason`.
export const EXTERNAL_CLAIM_REASON_TEXT = "uncited external-fact claim";

// The value that lands on a rejected finding's `rejected_reason`.
// Derived from the text so the two cannot drift.
export const EXTERNAL_CLAIM_REJECT_REASON = `validator: ${EXTERNAL_CLAIM_REASON_TEXT}`;

// The four severities, as an ordered-ish choice. Applied only
// when the verdict is `revised`, matching the existing contract.
const SEVERITY_CRITERIA: Record<string, string> = {
  blocking: "would survive an honest 'I disagree' and must be fixed before merge",
  "follow-up": "real, fix soon",
  optional: "nice to have",
  info: "context, no action required",
};

const VERDICTS = ["confirmed", "rejected", "revised"] as const;
const SEVERITIES = ["blocking", "follow-up", "optional", "info"] as const;

type Verdict = (typeof VERDICTS)[number];

function readVerdict(answer: ChoiceAnswer | undefined): Verdict | null {
  const choice = answer?.choice;
  return choice && (VERDICTS as readonly string[]).includes(choice)
    ? (choice as Verdict)
    : null;
}

function readSeverity(answer: ChoiceAnswer | undefined): Finding["severity"] | null {
  const choice = answer?.choice;
  return choice && (SEVERITIES as readonly string[]).includes(choice)
    ? (choice as Finding["severity"])
    : null;
}

// The structured state. Same content buildValidatePrompt rendered,
// structured rather than flattened, so each question can address
// its own finding by backticked path.
type ValidateState = {
  findings: Array<{
    id: string;
    expert: string;
    severity: string;
    location: string;
    title: string;
    body: string;
    // BOOP-472: the full body when it exceeds the 500-char excerpt, so the
    // x question can read a citation or assumption marker placed late.
    // Absent when `body` already carries the whole finding.
    externalBody?: string;
    // BOOP-316: deterministic ground truth for this finding (code window,
    // import context, identifier mentions, dependents). Absent when the
    // extractor could not build a pack — the validator then judges from
    // the finding text and expert digests, exactly as it did before.
    groundTruth?: string;
    // BOOP-325: the team's prior verdict on a semantically identical
    // finding. Absent when the team has never seen this one. It is
    // CONTEXT, not a verdict the validator must copy: the team may
    // have been wrong, and the code may have changed since.
    priorVerdict?: string;
    // BOOP-1376: the question this finding was asked, and the
    // contracts it was asked about. Absent when no packet produced
    // the finding: a finding nobody assigned is judged on what it
    // is, not on a question it was never asked.
    question?: string;
    contracts?: string[];
  }>;
  evidence: Record<string, string>;
};

function buildValidateState(
  findings: Finding[],
  evidence: Record<string, string>,
  groundTruth: Map<string, string>,
  provenance: Record<string, RelevanceProvenanceRecord> = {},
): ValidateState {
  return {
    findings: findings.slice(0, VALIDATE_MAX_FINDINGS).map((f) => {
      const extracted = groundTruth.get(f.id);
      const prior = provenance[f.id];
      const fullBody = f.body || "";
      const externalBody =
        fullBody.length > VALIDATE_MAX_BODY_CHARS
          ? fullBody.slice(0, VALIDATE_MAX_EXTERNAL_BODY_CHARS)
          : "";
      // BOOP-1376: the packet's question and the contracts it carried
      // ride into the state, so the decision is asked against the
      // assignment the finding answers rather than against the finding
      // alone.
      const assignment = f.assignment;
      return {
        id: f.id,
        expert: f.expert,
        severity: f.severity,
        location: f.path
          ? `${f.path}${Number.isInteger(f.line) ? `:${f.line}` : ""}`
          : "(no location)",
        title: f.title,
        body: fullBody.slice(0, VALIDATE_MAX_BODY_CHARS),
        ...(externalBody ? { externalBody } : {}),
        ...(extracted ? { groundTruth: extracted } : {}),
        ...(prior ? { priorVerdict: renderPriorVerdict(prior) } : {}),
        ...(assignment?.question ? { question: assignment.question } : {}),
        ...(assignment && assignment.contracts.length > 0
          ? { contracts: [...assignment.contracts] }
          : {}),
      };
    }),
    evidence,
  };
}

/**
 * verdictInstructions is the wording of one finding's verdict
 * question.
 *
 * Without an assignment the wording is the pre-BOOP-1376 one, byte
 * for byte: a finding no packet produced (the expert panel's
 * findings, the static analysis pass, the adversary traps) is judged
 * on what it is, not on a question it was never asked.
 *
 * With an assignment the question rides into the judgment. The
 * question itself lives in the state (`findings[i].question`), the
 * place the decision is asked against, and the instruction names it.
 * A finding that answers a different question does not stand — but
 * the drop still comes from the verdict under the shared criteria, so
 * the question has no drop path of its own.
 */
function verdictInstructions(
  ref: string,
  index: number,
  finding: ValidateState["findings"][number] | undefined,
): string {
  const base = `For the finding at ${ref}, decide whether it is real and actionable. Challenge it — do not rubber-stamp it. Only remove what the evidence proves wrong.`;
  const question = finding?.question;
  if (!question) return base;
  const contracts = finding.contracts ?? [];
  const contractText =
    contracts.length > 0
      ? ` for the contract(s) ${contracts.map((c) => `\`${c}\``).join(", ")}`
      : "";
  return (
    `For the finding at ${ref}, decide whether it is real and actionable. ` +
    `It was produced answering the question in \`findings[${index}].question\`${contractText}. ` +
    `A finding that answers a different question does not stand. ` +
    `Challenge it — do not rubber-stamp it. Only remove what the evidence proves wrong.`
  );
}

/**
 * renderPriorVerdict renders the team's prior decision as one line
 * the validator reads alongside the finding.
 *
 * The wording lives in lib/relevance_provenance.ts — that module
 * owns the record-to-prose job, and a second copy here would let
 * the two drift.
 */

/**
 * Four questions per finding, in one request.
 *
 * The ids are ours; the model never sees them, so each question
 * carries its full meaning and addresses its finding by index in
 * `state.findings`. A finding with no verdict answer at all falls
 * back to confirmed, so a partial response cannot drop findings.
 */
function buildValidateQuestions(
  state: ValidateState,
): Record<string, DecisionQuestion> {
  const questions: Record<string, DecisionQuestion> = {};
  // BOOP-310: reasoning before verdict. Every evidence question leads
  // (`e_<i>` then `x_<i>`), then every verdict, then every severity.
  // The Decisions API judges each question independently, but the
  // request order is what the model reads — committing a verdict
  // before asking whether the evidence can support one is the failure
  // this ordering removes.
  state.findings.forEach((_finding, index) => {
    const ref = `\`findings[${index}]\``;
    questions[`e_${index}`] = {
      type: "noul",
      instructions: `Reason first: is there enough evidence in \`evidence\` (the experts' tool results) or, when present, ${ref}.groundTruth (the code at the claimed line, its imports, identifier mentions, and dependents) to judge the finding at ${ref}, as opposed to judging it from the finding text alone?`,
    };
  });
  state.findings.forEach((_finding, index) => {
    const ref = `\`findings[${index}]\``;
    questions[`x_${index}`] = {
      type: "choice",
      instructions:
        `For the finding at ${ref}: a finding that ${EXTERNAL_FACT_RULE_SENTENCE} ` +
        "(`Assumption: <claim> — not verified in this repo`). The body at " +
        `${ref}.body is an excerpt; when ${ref}.externalBody is present it ` +
        "carries the longer body. Read both before deciding. Does this " +
        "finding assert an external fact, and if so does it cite that " +
        "evidence anywhere in the body or carry the assumption marker? An " +
        "unmarked, uncited external claim fails validation.",
      criteria: EXTERNAL_CLAIM_CRITERIA,
    };
  });
  state.findings.forEach((finding, index) => {
    const ref = `\`findings[${index}]\``;
    questions[`v_${index}`] = {
      type: "choice",
      instructions: verdictInstructions(ref, index, finding),
      criteria: VERDICT_CRITERIA,
    };
  });
  state.findings.forEach((_finding, index) => {
    const ref = `\`findings[${index}]\``;
    questions[`s_${index}`] = {
      type: "choice",
      instructions: `For the finding at ${ref}, what severity should it carry? Only meaningful when the verdict is "revised"; otherwise pick the severity it already has.`,
      criteria: SEVERITY_CRITERIA,
    };
  });
  return questions;
}

// llmPass challenges the surviving findings in one decision
// request. Any failure → all confirmed (fail forward).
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
  const env = deps.env ?? {};
  if (!isDecisionEnabled("verdict", env)) return confirmed;
  try {
    return await llmPassOnce(findings, ctx, deps, env, confirmed);
  } catch (err) {
    // BOOP-472 review: the fail-forward promise covers the whole pass, not
    // only the decide call — resolveDecider, the evidence extractor, and
    // the response fold can throw too.
    deps.log?.("validate", "challenge pass failed; fail-forward confirm", {
      err: String(err instanceof Error ? err.message : err),
    });
    return confirmed;
  }
}

// llmPassOnce is the challenge body, kept behind llmPass's catch so every
// failure path returns the confirmed fallback.
async function llmPassOnce(
  findings: Finding[],
  ctx: Ctx,
  deps: Deps,
  env: Record<string, string | undefined>,
  confirmed: FindingVerdict[],
): Promise<FindingVerdict[]> {
  // BOOP-66: ground the challenge in the experts' own tool
  // results when their stream digests are on disk.
  const experts = [...new Set(findings.map((f) => f.expert).filter(Boolean))];
  const evidence = await loadExpertEvidence(experts, deps);
  // BOOP-316: hand the validator the code itself, not only the experts'
  // prose. The extractor is bounded and best-effort; an empty map is the
  // pre-ticket behaviour. Build only for the findings the request will
  // carry — extracting packs for the findings past VALIDATE_MAX_FINDINGS
  // is serial git work that is then discarded, and it divides the budget
  // by a batch the validator never sees.
  const batch = findings.slice(0, VALIDATE_MAX_FINDINGS);
  const groundTruth = await buildEvidencePack(batch, ctx, deps);
  const state = buildValidateState(
    batch,
    evidence,
    groundTruth,
    ctx.provenanceByFindingId ?? {},
  );
  if (state.findings.length === 0) return [];

  const decide = await resolveDecider(deps, {
    model: ctx.decisionModel ?? null,
    sessionId: ctx.jobName ?? null,
  }, deps.fetch);

  let response: DecisionsResponse;
  try {
    response = await decide(
      { state, questions: buildValidateQuestions(state) },
      { env, log: deps.log, decisionName: "verdict" },
    );
  } catch (err) {
    deps.log?.("validate", "decision call failed; fail-forward confirm", {
      err: String(err instanceof Error ? err.message : err),
    });
    return confirmed;
  }

  // Findings past the cap never had a question asked, so they
  // keep the fail-forward shape.
  const asked = state.findings;
  const verdicts: FindingVerdict[] = [];
  const seen = new Set<string>();
  asked.forEach((finding, index) => {
    const verdictAnswer = response.answers[`v_${index}`];
    const choiceAnswer =
      verdictAnswer?.type === "choice" ? verdictAnswer : undefined;
    const verdict = readVerdict(choiceAnswer);
    // BOOP-472: the external-fact evidence rule. A finding that asserts
    // external behavior without citing in-repo evidence or marking an
    // assumption is the novel-false-positive shape the 20261102-150555
    // retro isolated — it fails validation here, so it never reaches the
    // narrator.
    //
    // The gate never overrides an explicit `confirmed` verdict. The
    // verdict path applies the challenge's do-not-delete rules (protected
    // subjects, "a wrong comment is cheap, a deleted right one is not");
    // a single `uncited` answer must not delete what that path just kept.
    // It still applies when the verdict is `revised`, `rejected`, or
    // missing, so an uncited claim the challenge did not confirm is
    // rejected. The check also follows its own policy entry (see
    // DECISION_POLICY.external_claim for why it is separate from
    // `evidence`), so it honors both `BOOP_DECISION_EXTERNAL_CLAIM` and
    // that entry's threshold. Absent or non-`uncited` answers change
    // nothing (fail-forward).
    const externalAnswer = response.answers[`x_${index}`];
    if (
      verdict !== "confirmed" &&
      isDecisionEnabled("external_claim", env) &&
      externalAnswer?.type === "choice" &&
      externalAnswer.choice === EXTERNAL_CLAIM_UNCITED &&
      clearsThreshold(externalAnswer, "external_claim", env)
    ) {
      deps.log?.("validate", "finding asserts an uncited external fact; rejected", {
        id: finding.id,
      });
      verdicts.push({
        id: finding.id,
        verdict: "rejected",
        reason: EXTERNAL_CLAIM_REASON_TEXT,
      });
      return;
    }
    if (!verdict) {
      verdicts.push({ id: finding.id, verdict: "confirmed", reason: VALIDATOR_FALLBACK_REASON });
      return;
    }
    // A finding the model could not ground is not evidence of a
    // bad finding — it stays confirmed (fail-forward), but the low
    // evidence probability is recorded so the distribution is
    // measurable. A rejected verdict on an ungrounded finding is
    // treated the same way: we do not drop content on a
    // "no signal" answer.
    const evidenceAnswer = response.answers[`e_${index}`];
    const grounded = clearsThreshold(
      evidenceAnswer?.type === "noul" ? evidenceAnswer : undefined,
      "evidence",
      env,
    );
    if (!grounded) {
      deps.log?.("validate", "finding not grounded in expert evidence; fail-forward confirm", {
        id: finding.id,
        verdict,
      });
      verdicts.push({
        id: finding.id,
        verdict: "confirmed",
        reason: VALIDATOR_FALLBACK_REASON,
      });
      return;
    }
    seen.add(finding.id);
    // The reason is now numeric: the probability of the alternative
    // verdict plus the confidence. The audit trail survives and
    // becomes something a threshold can be tuned against.
    const reason = verdictReason(choiceAnswer, verdict, evidenceAnswer);
    if (verdict === "revised") {
      const severityAnswer = response.answers[`s_${index}`];
      const severity = readSeverity(
        severityAnswer?.type === "choice" ? severityAnswer : undefined,
      );
      verdicts.push({
        id: finding.id,
        verdict,
        ...(severity ? { severity } : {}),
        reason,
      });
      return;
    }
    verdicts.push({ id: finding.id, verdict, reason });
  });
  // Findings the validator skipped default to confirmed so the
  // fail-forward contract holds per finding.
  for (const f of findings) {
    if (!seen.has(f.id) && !verdicts.some((v) => v.id === f.id)) {
      verdicts.push({
        id: f.id,
        verdict: "confirmed",
        reason: VALIDATOR_FALLBACK_REASON,
      });
    }
  }
  deps.decideLensTelemetry?.push(decisionLensRow("verdict", response));
  return verdicts;
}

// The calibration written to `validatorReason`. `p(alternative)`
// is the probability the answer assigned to every option other
// than the one it chose — the higher that is, the closer the
// call was.
function verdictReason(
  verdictAnswer: ChoiceAnswer | undefined,
  verdict: Verdict,
  evidenceAnswer: DecisionAnswer | undefined,
): string {
  const probabilities = verdictAnswer?.probabilities;
  const alternative =
    probabilities && verdictAnswer
      ? Object.entries(probabilities)
          .filter(([name]) => name !== verdict)
          .reduce((sum, [, p]) => sum + p, 0)
      : null;
  const evidence =
    evidenceAnswer?.type === "noul" ? (evidenceAnswer as NoulAnswer).noul : null;
  const parts = [`${verdict}`];
  if (alternative !== null) parts.push(`p(alternative)=${alternative.toFixed(2)}`);
  if (verdictAnswer?.confidence !== undefined) {
    parts.push(`conf=${verdictAnswer.confidence.toFixed(2)}`);
  }
  if (evidence !== null) parts.push(`evidence=${evidence.toFixed(2)}`);
  return parts.join(" ");
}

/**
 * BOOP-320: cap the severity of a finding whose verification did not
 * confirm.
 *
 * The finding is real enough to report, but nothing checked it, so it
 * does not get to block a merge. The cap is applied where the
 * severity is final, so a validator revision cannot lift it back.
 * A finding with no verification block was never checked, which is a
 * different fact, and keeps its severity.
 */
function cappedSeverity(f: Finding): Finding["severity"] {
  if (f.verification?.status !== "unverified") return f.severity;
  const current = SEVERITY_ORDER.indexOf(f.severity);
  const cap = SEVERITY_ORDER.indexOf("follow-up");
  return current >= 0 && current < cap ? "follow-up" : f.severity;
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
      // BOOP-66: record the challenge pass's own rationale on
      // confirmed findings so findings.json shows WHY each one
      // survived. The fallback reason describes the validator
      // (unavailable), not the finding — never record it.
      //
      // BOOP-97: the verdict is the part that survives that rule. A
      // fallback confirmation is real evidence — "unavailable" — and
      // without it the finding looks exactly like an earned
      // confirmation, which is the conflation this column exists to
      // remove. A finding the validator never judged at all (`!v`)
      // carries no verdict: "not judged" and "judged unavailable" are
      // different facts.
      const unavailable = v?.reason === VALIDATOR_FALLBACK_REASON;
      kept.push({
        ...f,
        severity: cappedSeverity(f),
        validatorVerdict: v ? (unavailable ? "unavailable" : "confirmed") : undefined,
        ...(v?.reason && !unavailable ? { validatorReason: v.reason } : {}),
      });
      continue;
    }
    if (v.verdict === "rejected") {
      // BOOP-96: the mechanical pass and the LLM challenge pass both
      // reject, and a retrospective needs to tell them apart — a path
      // outside the diff is a different defect from a weak finding.
      const mechanical = v.reason === "path not in diff";
      rejected.push({
        ...f,
        // The mechanical pass's own reason string is kept unprefixed; only
        // an LLM rejection gets the "validator: " prefix, so the store's
        // prefix map can tell the two apart.
        rejected_reason: mechanical
          ? "path not in diff"
          : `validator: ${v.reason || "rejected by challenge pass"}`,
        reject_stage: mechanical ? "validator.not_in_diff" : "validator.rejected",
        validatorVerdict: "rejected",
      });
      continue;
    }
    // revised
    const revisedUnavailable = v.reason === VALIDATOR_FALLBACK_REASON;
    if (v.severity && v.severity !== f.severity) {
      revised += 1;
      kept.push({
        ...f,
        severity: cappedSeverity({ ...f, severity: v.severity }),
        body: `${stripRevisionAnnotation(f.body)}\n\n(severity revised by challenge pass: ${f.severity} → ${v.severity}${v.reason ? ` — ${v.reason}` : ""})`,
        // Same BOOP-97 rule as the confirmed branch: a fallback revision
        // did not happen, so the verdict says unavailable.
        validatorVerdict: revisedUnavailable ? "unavailable" : "revised",
        ...(v.reason && !revisedUnavailable ? { validatorReason: v.reason } : {}),
      });
    } else {
      kept.push({
        ...f,
        severity: cappedSeverity(f),
        validatorVerdict: revisedUnavailable ? "unavailable" : "revised",
        ...(v.reason && !revisedUnavailable ? { validatorReason: v.reason } : {}),
      });
    }
  }
  return { kept, rejected, revised };
}
