// BOOP-575 (#1085): the learning runner workflow.
//
// Walks the five stages declared in `workflows/learning.yaml`:
// 1. freeze-commit — refuse a head that is not a commit on the base
//    branch before any other work happens
// 2. gather-context — assemble the head commit's diff digest, the
//    pull requests the edge graph links to it, and the tickets those
//    pull requests link to (all stamped into the Job environment by
//    the receiver's dispatch executor from store rows)
// 3. assess-impact — identify the business and product impact of the
//    change, attributed to pull-request or ticket evidence; a
//    direct push with neither records provenance only, no claim
// 4. goal-progress — measure progress against the linked goal's
//    criteria from the linked runs' verdict scores; omitted when
//    there is no goal, no criteria, or no verdict to measure with
// 5. record-knowledge — resolve the theme (the ticket's adopted
//    theme wins; otherwise token-match confirmed themes only),
//    validate the attribution floor, and post the entry durably to
//    POST /api/runs/{id}/knowledge
//
// The trust envelope is recorded in
// docs/references/2026-12-24-learning-trust-envelope.md.

import { createHash } from "node:crypto";

import {
  postKnowledgeEntry,
  postStage,
  postStatus as postDashboardStatus,
} from "./dashboard.ts";
import { stripTrailingChars } from "./strings.ts";
import type { Ctx, Deps, FetchLike } from "../types.ts";

export type LearningStageId =
  | "freeze-commit"
  | "gather-context"
  | "assess-impact"
  | "goal-progress"
  | "record-knowledge";

export const LEARNING_STAGE_IDS: readonly LearningStageId[] = [
  "freeze-commit",
  "gather-context",
  "assess-impact",
  "goal-progress",
  "record-knowledge",
];

export type LearningThemeState = "proposed" | "confirmed" | "archived";

export type LearningTheme = {
  id: string;
  title: string;
  description?: string;
  state: LearningThemeState;
};

export type LearningPRLink = {
  prRef: string;
  prNumber?: number;
};

export type LearningTicketLink = {
  ticketId: string;
  externalId?: string;
  title?: string;
  themeId?: string;
  goalId?: string;
};

export type LearningCriterion = {
  dimension: string;
  question: string;
  threshold: number;
};

export type LearningGoal = {
  id: string;
  title?: string;
  state?: string;
  criteria: LearningCriterion[];
};

export type LearningVerdict = {
  runId: string;
  ticketCompletionScore: number;
  codeCorrectnessScore: number;
};

export type LearningInput = {
  commitSha: string;
  commitRef?: string;
  commitSubject?: string;
  baseRef: string;
  branchRef?: string;
  prs?: LearningPRLink[];
  tickets?: LearningTicketLink[];
  themes?: LearningTheme[];
  goals?: LearningGoal[];
  verdicts?: LearningVerdict[];
  diff?: string;
  runId?: string;
  confidence?: number;
};

export type FrozenLearningCommit = {
  commitSha: string;
  commitRef: string;
  baseRef: string;
  branchRef: string;
  commitDigest: string;
};

export type LearningContextAssessment = {
  prs: LearningPRLink[];
  tickets: LearningTicketLink[];
  hasPREvidence: boolean;
  hasTicketEvidence: boolean;
  diffDigest: string;
};

export type ThemeResolution = {
  theme: LearningTheme | null;
  reason: string;
};

export type GoalProgressAssessment = {
  goalId: string;
  progress: string;
};

export type DraftKnowledgeEntry = {
  theme_id: string;
  ticket_id?: string;
  commit_sha: string;
  pr_ref?: string;
  body: string;
  impact?: string;
  goal_id?: string;
  goal_progress?: string;
  confidence: number;
};

export type KnowledgeEntryPayload = DraftKnowledgeEntry;

export type LearningStageRecord = {
  id: LearningStageId;
  status: "passed" | "failed";
  deliverable: string;
  detail: string;
};

export type LearningWorkflowOptions = {
  entryBuilder?: (
    frozen: FrozenLearningCommit,
    context: LearningContextAssessment,
    input: LearningInput,
  ) => Promise<DraftKnowledgeEntry[]> | DraftKnowledgeEntry[];
};

export type LearningWorkflowResult = {
  frozen: FrozenLearningCommit;
  context: LearningContextAssessment;
  themeResolution: ThemeResolution;
  entries: DraftKnowledgeEntry[];
  stages: LearningStageRecord[];
  knowledgePosted: boolean;
};

export class LearningValidationError extends Error {
  readonly code:
    | "missing_commit"
    | "not_base_branch"
    | "no_run"
    | "missing_attribution"
    | "unconfirmed_theme"
    | "unattributed_impact"
    | "invalid_entry";
  constructor(code: LearningValidationError["code"], message: string) {
    super(message);
    this.name = "LearningValidationError";
    this.code = code;
  }
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "when",
  "where",
  "should",
  "must",
  "need",
  "needs",
  "add",
  "fix",
  "update",
]);

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOP_WORDS.has(w)),
  );
}

/**
 * Stage 1 (`freeze-commit`): freeze the head commit and refuse
 * anything that is not a commit pushed to the base branch. A push
 * to any other branch never reaches this runner (the receiver's
 * push handler filters), but the freeze refuses it again rather
 * than trusting the caller.
 */
export function freezeLearningCommit(
  input: LearningInput,
): FrozenLearningCommit {
  const commitSha = (input.commitSha || "").trim();
  if (!commitSha) {
    throw new LearningValidationError(
      "missing_commit",
      "freeze-commit refuses a run with no commit SHA",
    );
  }
  const baseRef = (input.baseRef || "").trim();
  const branchRef =
    (input.branchRef || "").trim() ||
    (baseRef ? `refs/heads/${baseRef}` : "");
  if (baseRef && branchRef && branchRef !== `refs/heads/${baseRef}`) {
    throw new LearningValidationError(
      "not_base_branch",
      `freeze-commit refuses branch ${branchRef}: only pushes to the base branch ${baseRef} trigger learning`,
    );
  }
  const commitRef = (input.commitRef || "").trim() || commitSha;
  return {
    commitSha,
    commitRef,
    baseRef,
    branchRef,
    commitDigest: sha256Hex(
      JSON.stringify({ sha: commitSha, ref: branchRef, base: baseRef }),
    ),
  };
}

/**
 * Stage 2 (`gather-context`): dedupe the linked pull requests and
 * tickets stamped by the receiver, and record which kinds of
 * evidence the impact assessment may cite.
 */
export function gatherLearningContext(
  frozen: FrozenLearningCommit,
  input: LearningInput,
): LearningContextAssessment {
  void frozen;
  const prs: LearningPRLink[] = [];
  const seenPR = new Set<string>();
  for (const pr of input.prs ?? []) {
    const ref = (pr.prRef || "").trim();
    if (!ref || seenPR.has(ref)) continue;
    seenPR.add(ref);
    prs.push({ prRef: ref, prNumber: pr.prNumber });
  }
  const tickets: LearningTicketLink[] = [];
  const seenTicket = new Set<string>();
  for (const ticket of input.tickets ?? []) {
    const id = (ticket.ticketId || "").trim();
    if (!id || seenTicket.has(id)) continue;
    seenTicket.add(id);
    tickets.push(ticket);
  }
  return {
    prs,
    tickets,
    hasPREvidence: prs.length > 0,
    hasTicketEvidence: tickets.length > 0,
    diffDigest: sha256Hex(input.diff || ""),
  };
}

/**
 * Theme resolution (trust envelope decision 3): the linked ticket's
 * adopted theme wins. When a ticket names a theme that is not
 * confirmed, no theme resolves — the tenant has not confirmed it,
 * and falling back to a token match would group the work under a
 * different area than the ticket declares. With no ticket theme,
 * confirmed themes are token-matched against the tickets and the
 * commit subject; unconfirmed themes are never selected.
 */
export function resolveLearningTheme(
  input: LearningInput,
  context: LearningContextAssessment,
): ThemeResolution {
  const themes = input.themes ?? [];
  const byId = new Map(themes.map((t) => [t.id, t]));

  for (const ticket of context.tickets) {
    const themeId = (ticket.themeId || "").trim();
    if (!themeId) continue;
    const theme = byId.get(themeId);
    if (theme && theme.state === "confirmed") {
      return {
        theme,
        reason: `Ticket ${ticket.externalId || ticket.ticketId} names confirmed theme "${theme.title}".`,
      };
    }
    return {
      theme: null,
      reason: theme
        ? `Ticket names theme "${theme.title}" in state "${theme.state}"; only a confirmed theme holds entries.`
        : `Ticket names theme ${themeId}, which is not a tenant theme; nothing is recorded.`,
    };
  }

  const confirmed = themes.filter((t) => t.state === "confirmed");
  const haystack = tokenize(
    [
      input.commitSubject || "",
      ...context.tickets.map((t) => `${t.title || ""} ${t.externalId || ""}`),
    ].join("\n"),
  );
  let best: LearningTheme | null = null;
  let bestScore = 0;
  for (const theme of confirmed) {
    const themeTokens = tokenize(`${theme.title} ${theme.description || ""}`);
    let overlap = 0;
    for (const tok of themeTokens) {
      if (haystack.has(tok)) overlap += 1;
    }
    if (overlap > bestScore) {
      bestScore = overlap;
      best = theme;
    }
  }
  if (best) {
    return {
      theme: best,
      reason: `Token-matched confirmed theme "${best.title}" (${bestScore} shared term(s)).`,
    };
  }
  return {
    theme: null,
    reason: "No confirmed theme matched; nothing is recorded.",
  };
}

/**
 * Stage 3 (`assess-impact`): the attributed impact claim. Evidence
 * is the linked pull requests and tickets; with neither, the entry
 * records provenance only and the impact stays empty.
 */
export function assessLearningImpact(
  frozen: FrozenLearningCommit,
  context: LearningContextAssessment,
  input: LearningInput,
): string {
  if (!context.hasPREvidence && !context.hasTicketEvidence) {
    return "";
  }
  const subject =
    (input.commitSubject || "").trim() || `commit ${frozen.commitSha.slice(0, 12)}`;
  const evidence: string[] = [];
  for (const pr of context.prs) evidence.push(pr.prRef);
  for (const ticket of context.tickets) {
    evidence.push(ticket.externalId || ticket.ticketId);
  }
  return `${subject} landed on ${frozen.baseRef || "the base branch"} via ${evidence.join(", ")}.`;
}

/**
 * The entry body: what was learned, stated as provenance plus the
 * attributed claim when one exists.
 */
export function learningEntryBody(
  frozen: FrozenLearningCommit,
  impact: string,
  input: LearningInput,
): string {
  const subject =
    (input.commitSubject || "").trim() || `commit ${frozen.commitSha.slice(0, 12)}`;
  const head = `Learned from base-branch push ${frozen.commitRef}: ${subject}.`;
  return impact ? `${head} ${impact}` : head;
}

/**
 * Stage 4 (`goal-progress`): measure against the linked goal's
 * criteria using the latest linked verdict's dimension scores.
 * Only the ticket-completion and code-correctness dimensions carry
 * verdict scores today; criteria on other dimensions cannot be
 * measured and do not count. With no goal, no criteria, or nothing
 * measurable, progress is omitted — never estimated.
 */
export function measureGoalProgress(
  input: LearningInput,
  context: LearningContextAssessment,
): GoalProgressAssessment {
  const omitted: GoalProgressAssessment = { goalId: "", progress: "" };
  const goals = new Map((input.goals ?? []).map((g) => [g.id, g]));
  const verdicts = input.verdicts ?? [];
  if (verdicts.length === 0) return omitted;
  const latest = verdicts[verdicts.length - 1] as LearningVerdict;
  const scores = new Map<string, number>([
    ["ticket-completion", latest.ticketCompletionScore],
    ["code-correctness", latest.codeCorrectnessScore],
  ]);

  for (const ticket of context.tickets) {
    const goalId = (ticket.goalId || "").trim();
    if (!goalId) continue;
    const goal = goals.get(goalId);
    if (!goal || goal.criteria.length === 0) continue;
    const measured: string[] = [];
    for (const criterion of goal.criteria) {
      const score = scores.get(criterion.dimension);
      if (score === undefined) continue;
      measured.push(
        `${criterion.dimension} ${score.toFixed(2)} vs threshold ${criterion.threshold.toFixed(2)} (${score >= criterion.threshold ? "met" : "not met"})`,
      );
    }
    if (measured.length === 0) continue;
    return {
      goalId: goal.id,
      progress: `Goal ${goal.id}: ${measured.join("; ")}.`,
    };
  }
  return omitted;
}

/**
 * The attribution floor (trust envelope decision 4), enforced
 * before anything is posted: a run behind the entry, a ticket or a
 * commit behind it, an impact claim only with PR/ticket evidence,
 * a confirmed theme, and a confidence in [0, 1].
 */
export function validateKnowledgeEntry(
  entry: DraftKnowledgeEntry,
  themes: readonly LearningTheme[],
  runId: string,
): DraftKnowledgeEntry {
  if (!(runId || "").trim()) {
    throw new LearningValidationError(
      "no_run",
      "an entry with no run behind it is not recorded",
    );
  }
  const themeId = (entry.theme_id || "").trim();
  if (!themeId) {
    throw new LearningValidationError(
      "invalid_entry",
      "knowledge entry names no theme_id",
    );
  }
  const theme = themes.find((t) => t.id === themeId);
  if (!theme || theme.state !== "confirmed") {
    throw new LearningValidationError(
      "unconfirmed_theme",
      `knowledge entry theme ${themeId} is not a confirmed tenant theme`,
    );
  }
  if (!(entry.commit_sha || "").trim() && !(entry.ticket_id || "").trim()) {
    throw new LearningValidationError(
      "missing_attribution",
      "knowledge entry needs a ticket or a commit behind it",
    );
  }
  if (
    (entry.impact || "").trim() &&
    !(entry.ticket_id || "").trim() &&
    !(entry.pr_ref || "").trim()
  ) {
    throw new LearningValidationError(
      "unattributed_impact",
      "an impact claim without pull-request or ticket evidence is not recorded",
    );
  }
  if (!(entry.confidence >= 0 && entry.confidence <= 1)) {
    throw new LearningValidationError(
      "invalid_entry",
      "knowledge entry confidence must be in [0, 1]",
    );
  }
  if (!(entry.body || "").trim()) {
    throw new LearningValidationError(
      "invalid_entry",
      "knowledge entry body is empty",
    );
  }
  return entry;
}

/**
 * The default entry builder: one entry under the resolved theme,
 * or none when no confirmed theme resolves. An injected builder may
 * replace it (the planning runner's builder seam); every builder's
 * output still passes validateKnowledgeEntry before posting.
 */
export function buildLearningEntries(
  frozen: FrozenLearningCommit,
  context: LearningContextAssessment,
  input: LearningInput,
  runId: string,
): DraftKnowledgeEntry[] {
  const resolution = resolveLearningTheme(input, context);
  if (!resolution.theme) return [];
  const impact = assessLearningImpact(frozen, context, input);
  const goalProgress = measureGoalProgress(input, context);
  const hasEvidence = context.hasPREvidence || context.hasTicketEvidence;
  const confidence =
    input.confidence ?? (hasEvidence ? 0.85 : 0.6);
  const firstTicket = context.tickets[0];
  const firstPR = context.prs[0];
  const entry: DraftKnowledgeEntry = {
    theme_id: resolution.theme.id,
    commit_sha: frozen.commitSha,
    body: learningEntryBody(frozen, impact, input),
    confidence,
    ...(firstTicket ? { ticket_id: firstTicket.ticketId } : {}),
    ...(firstPR ? { pr_ref: firstPR.prRef } : {}),
    ...(impact ? { impact } : {}),
    ...(goalProgress.goalId
      ? { goal_id: goalProgress.goalId, goal_progress: goalProgress.progress }
      : {}),
  };
  return [validateKnowledgeEntry(entry, input.themes ?? [], runId)];
}

/**
 * Orchestrate the five-stage learning workflow. Posting follows
 * the planning runner's contract: without dashboard coordinates a
 * local run validates and reports but posts nothing; with them, a
 * failed post fails the record-knowledge stage.
 */
export async function runLearningWorkflow(
  input: LearningInput,
  ctx: Pick<Ctx, "dashboardUrl" | "dashboardToken" | "jobName">,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  options: LearningWorkflowOptions = {},
): Promise<LearningWorkflowResult> {
  const stages: LearningStageRecord[] = [];
  const runId = (input.runId || ctx.jobName || "").trim();
  const reportStage = async (
    id: LearningStageId,
    status: "running" | "passed" | "failed",
    detail: string,
  ): Promise<void> => {
    deps.log(id, detail, {
      status,
      commit_sha: input.commitSha,
      run_id: runId,
    });
    if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
      await postStage(id, ctx as Ctx, deps, { status });
    }
  };

  if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
    await postDashboardStatus("running", ctx as Ctx, deps);
  }

  // Stage 1: freeze-commit
  await reportStage("freeze-commit", "running", "freezing the head commit against the base branch");
  let frozen: FrozenLearningCommit;
  try {
    frozen = freezeLearningCommit(input);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stages.push({ id: "freeze-commit", status: "failed", deliverable: "frozen-commit", detail: msg });
    await reportStage("freeze-commit", "failed", msg);
    if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
      await postDashboardStatus("failed", ctx as Ctx, deps, msg);
    }
    throw err;
  }
  stages.push({
    id: "freeze-commit",
    status: "passed",
    deliverable: "frozen-commit",
    detail: `froze ${frozen.commitRef} on ${frozen.branchRef || frozen.baseRef}`,
  });
  await reportStage("freeze-commit", "passed", stages[stages.length - 1]!.detail);

  // Stage 2: gather-context
  await reportStage("gather-context", "running", "assembling linked pull requests and tickets");
  const context = gatherLearningContext(frozen, input);
  stages.push({
    id: "gather-context",
    status: "passed",
    deliverable: "commit-context",
    detail: `${context.prs.length} pull request(s), ${context.tickets.length} ticket(s) linked to ${frozen.commitSha.slice(0, 12)}`,
  });
  await reportStage("gather-context", "passed", stages[stages.length - 1]!.detail);

  // Stage 3: assess-impact
  await reportStage("assess-impact", "running", "assessing attributed product impact");
  const impact = assessLearningImpact(frozen, context, input);
  stages.push({
    id: "assess-impact",
    status: "passed",
    deliverable: "attributed-impact",
    detail: impact
      ? `attributed: ${impact}`
      : "no pull-request or ticket evidence; provenance only, no claim",
  });
  await reportStage("assess-impact", "passed", stages[stages.length - 1]!.detail);

  // Stage 4: goal-progress
  await reportStage("goal-progress", "running", "measuring progress against goal criteria");
  const goalProgress = measureGoalProgress(input, context);
  stages.push({
    id: "goal-progress",
    status: "passed",
    deliverable: "goal-progress",
    detail: goalProgress.progress || "unmeasured; goal progress omitted",
  });
  await reportStage("goal-progress", "passed", stages[stages.length - 1]!.detail);

  // Stage 5: record-knowledge
  await reportStage("record-knowledge", "running", "resolving the confirmed theme and recording entries");
  const themeResolution = resolveLearningTheme(input, context);
  let entries: DraftKnowledgeEntry[];
  try {
    entries = options.entryBuilder
      ? await options.entryBuilder(frozen, context, input)
      : buildLearningEntries(frozen, context, input, runId);
    for (const entry of entries) {
      validateKnowledgeEntry(entry, input.themes ?? [], runId);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stages.push({ id: "record-knowledge", status: "failed", deliverable: "knowledge-entry", detail: msg });
    await reportStage("record-knowledge", "failed", msg);
    if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
      await postDashboardStatus("failed", ctx as Ctx, deps, msg);
    }
    throw err;
  }

  const canPostToReceiver = Boolean(
    ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName,
  );
  let knowledgePosted = entries.length === 0;
  if (canPostToReceiver && entries.length > 0) {
    knowledgePosted = true;
    for (const entry of entries) {
      const posted = await postKnowledgeEntry(entry, ctx as Ctx, deps);
      if (!posted) {
        knowledgePosted = false;
        break;
      }
    }
  } else if (entries.length > 0) {
    knowledgePosted = false;
  }

  if (canPostToReceiver && entries.length > 0 && !knowledgePosted) {
    const detail = "knowledge entry persistence failed";
    stages.push({ id: "record-knowledge", status: "failed", deliverable: "knowledge-entry", detail });
    await reportStage("record-knowledge", "failed", detail);
    await postDashboardStatus("failed", ctx as Ctx, deps);
    return { frozen, context, themeResolution, entries, stages, knowledgePosted };
  }

  stages.push({
    id: "record-knowledge",
    status: "passed",
    deliverable: "knowledge-entry",
    detail: themeResolution.theme
      ? `recorded=${knowledgePosted} entries=${entries.length} theme="${themeResolution.theme.title}"`
      : `${themeResolution.reason} entries=0`,
  });
  await reportStage("record-knowledge", "passed", stages[stages.length - 1]!.detail);

  if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
    await postDashboardStatus("succeeded", ctx as Ctx, deps);
  }
  return { frozen, context, themeResolution, entries, stages, knowledgePosted };
}

function parseJsonEnv<T>(raw: string | undefined, fallback: T): T {
  if (!raw || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

// The snake_case context document the receiver stamps as
// BOOP_LEARNING_CONTEXT_JSON (webhook/learning_dispatch.go learningContext).
type LearningContextDocument = {
  commit_sha?: string;
  commit_ref?: string;
  commit_subject?: string;
  base_ref?: string;
  branch_ref?: string;
  pull_requests?: { pr_ref?: string; pr_number?: number }[];
  tickets?: {
    ticket_id?: string;
    external_id?: string;
    title?: string;
    theme_id?: string;
    goal_id?: string;
  }[];
  themes?: {
    theme_id?: string;
    title?: string;
    description?: string;
    state?: string;
  }[];
  goals?: {
    goal_id?: string;
    title?: string;
    state?: string;
    criteria?: { dimension?: string; question?: string; threshold?: number }[];
  }[];
  verdicts?: {
    run_id?: string;
    ticket_completion_score?: number;
    code_correctness_score?: number;
  }[];
};

/**
 * Parse learning inputs from runner Job environment variables when
 * the runner executes under the `learning` profile. The primary
 * source is BOOP_LEARNING_CONTEXT_JSON, stamped by the receiver's
 * dispatch executor from store rows; plain env coordinates fill
 * the gaps for local runs.
 */
export function loadLearningInputFromEnv(
  env: NodeJS.ProcessEnv,
): LearningInput {
  const doc = parseJsonEnv<LearningContextDocument>(
    env.BOOP_LEARNING_CONTEXT_JSON,
    {},
  );
  const baseRef =
    (doc.base_ref || "").trim() ||
    (env.BOOP_DEFAULT_BRANCH || "").trim() ||
    (env.PR_BASE_REF || "").trim() ||
    "main";
  const themes: LearningTheme[] = (doc.themes ?? [])
    .filter((t) => (t.theme_id || "").trim())
    .map((t) => ({
      id: (t.theme_id || "").trim(),
      title: (t.title || "").trim(),
      description: t.description || "",
      state: ((t.state || "proposed") as LearningThemeState),
    }));
  return {
    commitSha:
      (doc.commit_sha || "").trim() ||
      (env.BOOP_REPO_SHA || "").trim() ||
      (env.PR_HEAD_SHA || "").trim(),
    commitRef: (doc.commit_ref || "").trim() || undefined,
    commitSubject: (doc.commit_subject || "").trim() || undefined,
    baseRef,
    branchRef:
      (doc.branch_ref || "").trim() || `refs/heads/${baseRef}`,
    prs: (doc.pull_requests ?? []).map((pr) => ({
      prRef: pr.pr_ref || "",
      prNumber: pr.pr_number,
    })),
    tickets: (doc.tickets ?? []).map((t) => ({
      ticketId: t.ticket_id || "",
      externalId: t.external_id,
      title: t.title,
      themeId: t.theme_id,
      goalId: t.goal_id,
    })),
    themes,
    goals: (doc.goals ?? []).map((g) => ({
      id: g.goal_id || "",
      title: g.title,
      state: g.state,
      criteria: (g.criteria ?? []).map((c) => ({
        dimension: c.dimension || "",
        question: c.question || "",
        threshold: c.threshold ?? 0.8,
      })),
    })),
    verdicts: (doc.verdicts ?? []).map((v) => ({
      runId: v.run_id || "",
      ticketCompletionScore: v.ticket_completion_score ?? 0,
      codeCorrectnessScore: v.code_correctness_score ?? 0,
    })),
    runId: (env.BOOP_JOB_NAME || "").trim() || undefined,
  };
}

export async function runLearningMode(
  env: NodeJS.ProcessEnv,
  deps: {
    fetchImpl?: FetchLike;
    log: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
    errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  },
  options: LearningWorkflowOptions = {},
): Promise<LearningWorkflowResult> {
  const input = loadLearningInputFromEnv(env);
  const ctx = {
    dashboardUrl: stripTrailingChars(env.BOOP_DASHBOARD_URL || "", "/"),
    dashboardToken: env.BOOP_DASHBOARD_TOKEN || "",
    jobName: env.BOOP_JOB_NAME || "",
  };
  return runLearningWorkflow(input, ctx, {
    fetchImpl: deps.fetchImpl ?? (fetch as unknown as FetchLike),
    log: deps.log,
    errlog: deps.errlog,
  }, options);
}
