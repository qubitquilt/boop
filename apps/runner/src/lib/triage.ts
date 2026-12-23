// BOOP-571 (#1081): the triage runner workflow.
//
// Walks the four stages declared in `workflows/triage.yaml`:
//   1. issue-intake         — freeze ticket metadata, body digest, and referenced repo paths
//   2. confirm-reproduction — verify whether the issue reproduces or is confirmable from the repo
//   3. classify-issue       — decide whether it is a bug and whether it is actionable
//   4. triage-verdict       — emit a machine-readable verdict (`triaged` | `not_run` + reason),
//                             persist it to POST /api/runs/{id}/triage-verdict, and dispatch
//                             downstream `planning` via POST /api/runs/{id}/dispatch when actionable.

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { postStage, postStatus as postDashboardStatus, postTriageVerdict } from "./dashboard.ts";
import { dispatchWorkflow, type WorkflowDispatchResult } from "./workflow_dispatch.ts";
import type { Ctx, Deps, FetchLike } from "../types.ts";

export type TriageOutcome = "triaged" | "not_run";

export type TriageStageId =
  | "issue-intake"
  | "confirm-reproduction"
  | "classify-issue"
  | "triage-verdict";

export const TRIAGE_STAGE_IDS: readonly TriageStageId[] = [
  "issue-intake",
  "confirm-reproduction",
  "classify-issue",
  "triage-verdict",
];

export type TriageIssueInput = {
  ticketId: string;
  owner: string;
  repo: string;
  issueNumber: number;
  title: string;
  body: string;
  labels?: string[];
  url?: string;
  bodyDigest?: string;
  repoDir?: string;
  repoFiles?: string[];
};

export type IssueIntakeResult = {
  ticketId: string;
  externalId: string;
  title: string;
  body: string;
  bodyDigest: string;
  labels: string[];
  referencedPaths: string[];
  hasContext: boolean;
};

export type ReproductionAssessment = {
  reproducible: boolean;
  confirmedPaths: string[];
  reason: string;
  evidence: string[];
};

export type IssueClassification = {
  isBug: boolean;
  isActionable: boolean;
  reason: string;
  evidence: string[];
};

export type TriageVerdict = {
  outcome: TriageOutcome;
  reproducible: boolean;
  is_bug: boolean;
  is_actionable: boolean;
  reason: string;
  evidence: string[];
  next_profile?: "planning";
};

export type TriageStageRecord = {
  id: TriageStageId;
  status: "passed" | "failed";
  deliverable: string;
  detail: string;
};

export type TriageWorkflowOptions = {
  checkFileExists?: (relPath: string) => Promise<boolean> | boolean;
  probeReproduction?: (intake: IssueIntakeResult) => Promise<ReproductionAssessment> | ReproductionAssessment;
  classifyIssue?: (
    intake: IssueIntakeResult,
    reproduction: ReproductionAssessment,
  ) => Promise<IssueClassification> | IssueClassification;
  skipReason?: string;
  dispatchDownstream?: boolean;
};

export type TriageWorkflowResult = {
  intake: IssueIntakeResult;
  reproduction: ReproductionAssessment;
  classification: IssueClassification;
  verdict: TriageVerdict;
  stages: TriageStageRecord[];
  verdictPosted: boolean;
  dispatch: WorkflowDispatchResult | null;
};

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const FILE_PATH_RE =
  /(?:^|[\s`('"])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,8})(?::\d+)?(?=$|[\s`)'",:;]|\.(?:\s|$))/g;

const REPRO_SIGNAL_RE =
  /\b(steps to reproduce|repro(?:duction)?(?:\s+steps)?|how to reproduce|expected\b[\s\S]{0,200}\bactual|stack\s*trace|traceback|panic:|segfault|TypeError:|ReferenceError:|AssertionError|HTTP\s+[45]\d\d|exit code\s+[1-9])\b/i;

const BUG_SIGNAL_RE =
  /\b(bug|crash(?:es|ed|ing)?|panic(?:s|ked)?|broken|fail(?:s|ed|ing|ure)?|error|exception|regression|incorrect|wrong|double[\s-]count|null\s+pointer|undefined\s+is\s+not|500|404|timeout|deadlock|race\s+condition|leak)\b/i;

const NON_BUG_LABEL_SET = new Set([
  "enhancement",
  "feature",
  "feature-request",
  "documentation",
  "docs",
  "question",
  "chore",
]);

const BUG_LABEL_SET = new Set(["bug", "defect", "regression", "crash", "security"]);

const NON_ACTIONABLE_LABEL_SET = new Set([
  "wontfix",
  "duplicate",
  "invalid",
  "needs-more-info",
  "needs-repro",
  "question",
]);

const ACTIONABLE_SCOPE_RE =
  /\b(should|must|add|update|fix|validate|reject|return|prevent|support|implement|handle|ensure|endpoint|handler|schema|migration|component|page)\b/i;

function computeSha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/** Extract candidate repository-relative file paths mentioned in issue text. */
export function extractReferencedPaths(text: string): string[] {
  const found: string[] = [];
  FILE_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FILE_PATH_RE.exec(text)) !== null) {
    const candidate = match[1]?.replace(/^\.\//, "");
    if (!candidate) continue;
    if (candidate.startsWith("http://") || candidate.startsWith("https://")) continue;
    if (candidate.includes("..")) continue;
    found.push(candidate);
  }
  return dedupeStrings(found);
}

/** Stage 1 (`issue-intake`): freeze ticket metadata, digest, and referenced paths. */
export function runIssueIntakeStage(input: TriageIssueInput): IssueIntakeResult {
  const title = (input.title || "").trim();
  const body = input.body || "";
  const trimmedBody = body.trim();
  const externalId =
    input.owner && input.repo && input.issueNumber > 0
      ? `${input.owner}/${input.repo}#${input.issueNumber}`
      : input.ticketId;
  const bodyDigest =
    input.bodyDigest && SHA256_HEX_RE.test(input.bodyDigest)
      ? input.bodyDigest
      : computeSha256Hex(body);
  const labels = dedupeStrings((input.labels ?? []).map((l) => l.toLowerCase()));
  const referencedPaths = extractReferencedPaths(`${title}\n${body}`);
  const hasContext = title.length > 0 && (trimmedBody.length >= 12 || referencedPaths.length > 0);
  return {
    ticketId: input.ticketId.trim(),
    externalId,
    title,
    body,
    bodyDigest,
    labels,
    referencedPaths,
    hasContext,
  };
}

/**
 * Stage 2 (`confirm-reproduction`): verify whether the issue reproduces or is
 * confirmable from repository files and concrete reproduction evidence.
 */
export async function runConfirmReproductionStage(
  intake: IssueIntakeResult,
  opts: {
    repoDir?: string;
    repoFiles?: string[];
    checkFileExists?: (relPath: string) => Promise<boolean> | boolean;
  } = {},
): Promise<ReproductionAssessment> {
  const repoFileSet = opts.repoFiles ? new Set(opts.repoFiles.map((f) => f.replace(/^\.\//, ""))) : null;
  const confirmedPaths: string[] = [];
  const missingPaths: string[] = [];

  for (const relPath of intake.referencedPaths) {
    let exists = false;
    if (opts.checkFileExists) {
      exists = await opts.checkFileExists(relPath);
    } else if (repoFileSet) {
      exists = repoFileSet.has(relPath);
    } else if (opts.repoDir) {
      const resolved = path.resolve(opts.repoDir, relPath);
      const repoRoot = path.resolve(opts.repoDir);
      if (resolved.startsWith(repoRoot + path.sep)) {
        try {
          const stat = await fs.stat(resolved);
          exists = stat.isFile();
        } catch {
          exists = false;
        }
      }
    }
    if (exists) confirmedPaths.push(relPath);
    else missingPaths.push(relPath);
  }

  const combinedText = `${intake.title}\n${intake.body}`;
  const hasReproSignals = REPRO_SIGNAL_RE.test(combinedText);
  const hasCodeBlock = /```[\s\S]+?```/.test(intake.body);
  const evidence: string[] = [];

  for (const p of confirmedPaths) {
    evidence.push(`confirmed repo path: ${p}`);
  }
  if (hasReproSignals) {
    evidence.push("issue includes concrete reproduction steps or error output");
  }
  if (hasCodeBlock) {
    evidence.push("issue includes a code or log snippet");
  }

  if (confirmedPaths.length > 0) {
    return {
      reproducible: true,
      confirmedPaths,
      reason: `Issue references ${confirmedPaths.length} existing repository path(s) and is confirmable from the codebase.`,
      evidence: dedupeStrings(evidence),
    };
  }
  if (hasReproSignals && intake.body.trim().length >= 24) {
    return {
      reproducible: true,
      confirmedPaths: [],
      reason: "Issue provides concrete reproduction steps or error output sufficient to confirm the behavior.",
      evidence: dedupeStrings(evidence),
    };
  }
  if (missingPaths.length > 0) {
    evidence.push(`referenced path(s) not found in repository: ${missingPaths.join(", ")}`);
  }
  return {
    reproducible: false,
    confirmedPaths: [],
    reason:
      missingPaths.length > 0
        ? "Referenced file paths could not be confirmed in the repository and no reproduction evidence was verified."
        : "Issue lacks verifiable repository references or concrete reproduction steps.",
    evidence: dedupeStrings(evidence),
  };
}

/**
 * Stage 3 (`classify-issue`): decide whether the issue represents a bug and
 * whether it is actionable for downstream planning.
 */
export function runClassifyIssueStage(
  intake: IssueIntakeResult,
  reproduction: ReproductionAssessment,
): IssueClassification {
  const combined = `${intake.title}\n${intake.body}`;
  const hasBugLabel = intake.labels.some((l) => BUG_LABEL_SET.has(l));
  const hasNonBugLabel = intake.labels.some((l) => NON_BUG_LABEL_SET.has(l));
  const hasNonActionableLabel = intake.labels.some((l) => NON_ACTIONABLE_LABEL_SET.has(l));
  const hasBugText = BUG_SIGNAL_RE.test(combined);

  const isBug = hasBugLabel || (!hasNonBugLabel && hasBugText);
  const hasConcreteScope =
    intake.body.trim().length >= 24 && ACTIONABLE_SCOPE_RE.test(combined);

  const evidence: string[] = [];
  if (hasBugLabel) evidence.push("labeled as bug/defect");
  else if (hasNonBugLabel) evidence.push("labeled as non-bug work");
  else if (hasBugText) evidence.push("issue describes an error, failure, or incorrect behavior");
  else evidence.push("issue describes a non-bug request or inquiry");

  if (hasNonActionableLabel) {
    evidence.push("marked non-actionable by issue labels");
    return {
      isBug,
      isActionable: false,
      reason: "Issue carries a non-actionable label (duplicate, invalid, wontfix, question, or needs-more-info).",
      evidence: dedupeStrings(evidence),
    };
  }

  const isActionable = isBug
    ? reproduction.reproducible
    : reproduction.reproducible || hasConcreteScope;

  if (isActionable) {
    evidence.push(
      isBug
        ? "bug is confirmed and ready for planning"
        : "request has concrete repository scope and is ready for planning",
    );
    return {
      isBug,
      isActionable: true,
      reason: isBug
        ? "Confirmed bug with enough evidence to plan a fix."
        : "Actionable non-bug change with concrete scope for planning.",
      evidence: dedupeStrings(evidence),
    };
  }

  return {
    isBug,
    isActionable: false,
    reason: isBug
      ? "Reported bug could not be reproduced or confirmed from the repository yet."
      : "Issue does not yet contain enough concrete scope to plan work.",
    evidence: dedupeStrings(evidence),
  };
}

/**
 * Stage 4 (`triage-verdict`): synthesize the machine-readable verdict
 * (`triaged` or `not_run`) with an explicit reason and optional `planning`
 * handoff when actionable.
 */
export function buildTriageVerdict(
  intake: IssueIntakeResult,
  reproduction: ReproductionAssessment,
  classification: IssueClassification,
  opts: { skipReason?: string } = {},
): TriageVerdict {
  const evidence = dedupeStrings([...reproduction.evidence, ...classification.evidence]);
  if (opts.skipReason && opts.skipReason.trim()) {
    return {
      outcome: "not_run",
      reproducible: false,
      is_bug: false,
      is_actionable: false,
      reason: opts.skipReason.trim(),
      evidence,
    };
  }
  if (!intake.hasContext) {
    return {
      outcome: "not_run",
      reproducible: false,
      is_bug: classification.isBug,
      is_actionable: false,
      reason: "Insufficient issue context to evaluate reproduction or actionability.",
      evidence,
    };
  }
  const reason = [reproduction.reason, classification.reason]
    .map((s) => s.trim())
    .filter(Boolean)
    .join(" ");
  const verdict: TriageVerdict = {
    outcome: "triaged",
    reproducible: reproduction.reproducible,
    is_bug: classification.isBug,
    is_actionable: classification.isActionable,
    reason: reason || "Issue triaged.",
    evidence,
  };
  if (verdict.is_actionable) {
    verdict.next_profile = "planning";
  }
  return verdict;
}

/**
 * Orchestrate the full triage workflow: run the 4 stages, report stage
 * progress and the machine-readable triage verdict back to the receiver,
 * and route actionable triaged issues to `planning` via BOOP-570 dispatch.
 */
export async function runTriageWorkflow(
  input: TriageIssueInput,
  ctx: Pick<Ctx, "dashboardUrl" | "dashboardToken" | "jobName">,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  options: TriageWorkflowOptions = {},
): Promise<TriageWorkflowResult> {
  const stages: TriageStageRecord[] = [];
  const reportStage = async (
    id: TriageStageId,
    status: "running" | "passed" | "failed",
    detail: string,
  ): Promise<void> => {
    deps.log(id, detail, { status, ticket_id: input.ticketId });
    if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
      await postStage(id, ctx as Ctx, deps, { status });
    }
  };

  if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
    await postDashboardStatus("running", ctx as Ctx, deps);
  }

  // Stage 1: issue-intake
  await reportStage("issue-intake", "running", "freezing ticket metadata and repo references");
  const intake = runIssueIntakeStage(input);
  stages.push({
    id: "issue-intake",
    status: "passed",
    deliverable: "frozen-ticket-context",
    detail: `froze ${intake.externalId} (${intake.referencedPaths.length} referenced path(s))`,
  });
  await reportStage("issue-intake", "passed", stages[stages.length - 1]!.detail);

  // Stage 2: confirm-reproduction
  await reportStage("confirm-reproduction", "running", "verifying reproduction against repository");
  const reproduction = options.probeReproduction
    ? await options.probeReproduction(intake)
    : await runConfirmReproductionStage(intake, {
        repoDir: input.repoDir,
        repoFiles: input.repoFiles,
        checkFileExists: options.checkFileExists,
      });
  stages.push({
    id: "confirm-reproduction",
    status: "passed",
    deliverable: "reproduction-assessment",
    detail: reproduction.reason,
  });
  await reportStage("confirm-reproduction", "passed", reproduction.reason);

  // Stage 3: classify-issue
  await reportStage("classify-issue", "running", "classifying bug status and actionability");
  const classification = options.classifyIssue
    ? await options.classifyIssue(intake, reproduction)
    : runClassifyIssueStage(intake, reproduction);
  stages.push({
    id: "classify-issue",
    status: "passed",
    deliverable: "issue-classification",
    detail: classification.reason,
  });
  await reportStage("classify-issue", "passed", classification.reason);

  // Stage 4: triage-verdict
  await reportStage("triage-verdict", "running", "recording machine-readable triage verdict");
  const verdict = buildTriageVerdict(intake, reproduction, classification, {
    skipReason: options.skipReason,
  });

  const canReportToReceiver = Boolean(
    ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName && intake.ticketId,
  );
  const verdictPosted = canReportToReceiver
    ? await postTriageVerdict(verdict, intake.ticketId, ctx as Ctx, deps)
    : false;

  if (canReportToReceiver && !verdictPosted) {
    (deps.errlog || deps.log)(
      "triage-verdict",
      "triage verdict was not persisted; skipping downstream planning dispatch",
      { ticket_id: intake.ticketId, outcome: verdict.outcome },
    );
    stages.push({
      id: "triage-verdict",
      status: "failed",
      deliverable: "triage-verdict",
      detail: `verdict persistence failed (outcome=${verdict.outcome}); downstream planning dispatch skipped`,
    });
    await reportStage("triage-verdict", "failed", stages[stages.length - 1]!.detail);
    await postDashboardStatus("failed", ctx as Ctx, deps);
    return {
      intake,
      reproduction,
      classification,
      verdict,
      stages,
      verdictPosted: false,
      dispatch: null,
    };
  }

  let dispatch: WorkflowDispatchResult | null = null;
  if (
    options.dispatchDownstream !== false &&
    verdictPosted === true &&
    verdict.outcome === "triaged" &&
    verdict.is_actionable &&
    verdict.next_profile === "planning"
  ) {
    dispatch = await dispatchWorkflow(ctx, deps, {
      anchor_type: "ticket",
      anchor_ref: intake.ticketId,
      facet: "planning",
      workflow: "planning",
      owner: input.owner || undefined,
      repo: input.repo || undefined,
      payload: {
        ticket_id: intake.ticketId,
        external_id: intake.externalId,
        body_digest: intake.bodyDigest,
        triage_verdict: verdict,
      },
    });
  }

  stages.push({
    id: "triage-verdict",
    status: "passed",
    deliverable: "triage-verdict",
    detail: `outcome=${verdict.outcome} actionable=${verdict.is_actionable}`,
  });
  await reportStage("triage-verdict", "passed", stages[stages.length - 1]!.detail);

  if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
    await postDashboardStatus("succeeded", ctx as Ctx, deps);
  }

  return {
    intake,
    reproduction,
    classification,
    verdict,
    stages,
    verdictPosted,
    dispatch,
  };
}

/**
 * Parse triage inputs from runner Job environment variables when the runner
 * executes under the `triage` profile (`BOOP_PROFILE=triage` /
 * `BOOP_RUNNER_PROFILE=triage` / `BOOP_WORKFLOW_NAME=triage`).
 */
export function loadTriageInputFromEnv(env: NodeJS.ProcessEnv): TriageIssueInput {
  const rawNumber = env.BOOP_ISSUE_NUMBER || "0";
  const parsedNumber = Number.parseInt(rawNumber, 10);
  const rawLabels = env.BOOP_ISSUE_LABELS || "";
  const labels = rawLabels
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean);
  return {
    ticketId: (env.BOOP_TICKET_ID || "").trim(),
    owner: (env.BOOP_REPO_OWNER || env.PR_OWNER || "").trim(),
    repo: (env.BOOP_REPO_NAME || env.PR_REPO || "").trim(),
    issueNumber: Number.isFinite(parsedNumber) && parsedNumber > 0 ? parsedNumber : 0,
    title: (env.BOOP_ISSUE_TITLE || "").trim(),
    body: env.BOOP_ISSUE_BODY || "",
    labels,
    url: (env.BOOP_ISSUE_URL || "").trim() || undefined,
    bodyDigest: (env.BOOP_TICKET_BODY_DIGEST || "").trim() || undefined,
    repoDir: (env.BOOP_REPO_DIR || env.BOOP_WORKDIR || "").trim() || undefined,
  };
}

export async function runTriageMode(
  env: NodeJS.ProcessEnv,
  deps: {
    fetchImpl?: FetchLike;
    log: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
    errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  },
  options: TriageWorkflowOptions = {},
): Promise<TriageWorkflowResult> {
  const input = loadTriageInputFromEnv(env);
  const ctx = {
    dashboardUrl: (env.BOOP_DASHBOARD_URL || "").replace(/(?<!\/)\/+$/, ""),
    dashboardToken: env.BOOP_DASHBOARD_TOKEN || "",
    jobName: env.BOOP_JOB_NAME || "",
  };
  return runTriageWorkflow(
    input,
    ctx,
    {
      fetchImpl: deps.fetchImpl ?? (fetch as unknown as FetchLike),
      log: deps.log,
      errlog: deps.errlog,
    },
    options,
  );
}
