// BOOP-572 (#1082): the planning runner workflow.
//
// Walks the four stages declared in `workflows/planning.yaml`:
//   1. freeze-inputs — read the stored BOOP-560 ticket and repository context
//                      and freeze both with SHA-256 digests
//   2. theme-match   — resolve confirmed tenant themes; surface any unconfirmed
//                      theme as a proposal awaiting tenant confirmation (never
//                      allowing an unconfirmed theme to become a plan group)
//   3. plan-items    — build structured plan items carrying a confirmed
//                      theme_id, ticket_id, title, branch, scope,
//                      definition_of_done, and state, refusing any theme-less
//                      or unconfirmed-theme item
//   4. report-plan   — persist the plan durably to POST /api/runs/{id}/plan
//                      and optionally dispatch downstream `coding-foreman`
//                      strictly when `planPosted === true` and confirmed items
//                      exist.

import { createHash } from "node:crypto";

import {
  fetchPostedPlanID,
  postDevelopmentPlan,
  postStage,
  postStatus as postDashboardStatus,
} from "./dashboard.ts";
import { compareCodeUnit, stripLeadingChars, stripTrailingChars } from "./strings.ts";
import { extractReferencedPaths } from "./triage.ts";
import { dispatchWorkflow, type WorkflowDispatchResult } from "./workflow_dispatch.ts";
import type { Ctx, Deps, FetchLike } from "../types.ts";

export type PlanStatus = "ready" | "in_flight" | "completed" | "superseded";
export type PlanItemState = "planned" | "in_flight" | "in_review" | "done" | "blocked";
export type PlanningThemeState = "proposed" | "confirmed" | "archived";

export type PlanningStageId =
  | "freeze-inputs"
  | "theme-match"
  | "plan-items"
  | "report-plan";

export const PLANNING_STAGE_IDS: readonly PlanningStageId[] = [
  "freeze-inputs",
  "theme-match",
  "plan-items",
  "report-plan",
];

export type PlanningTheme = {
  id: string;
  title: string;
  description?: string;
  state: PlanningThemeState;
};

export type PlanningProposedTheme = {
  theme_id?: string;
  title: string;
  description?: string;
};

export type PlanningTicketInput = {
  id: string;
  title: string;
  body: string;
  bodyDigest?: string;
  externalId?: string;
  themeId?: string;
  owner?: string;
  repo?: string;
  number?: number;
};

export type DraftPlanItem = {
  id?: string;
  theme_id: string;
  ticket_id: string;
  title: string;
  branch?: string;
  pr_number?: number;
  pr_url?: string;
  scope: string;
  definition_of_done: string;
  state?: PlanItemState;
};

export type PlanningInput = {
  goalId: string;
  ticket: PlanningTicketInput;
  repoRef: string;
  repoSha: string;
  repoFiles?: string[];
  themes: PlanningTheme[];
  draftItems?: DraftPlanItem[];
  dispatchDownstream?: boolean;
};

export type FrozenPlanningInputs = {
  goalId: string;
  ticketId: string;
  externalId: string;
  ticketTitle: string;
  ticketBodyDigest: string;
  repoRef: string;
  repoSha: string;
  repoContextDigest: string;
  combinedInputDigest: string;
  referencedPaths: string[];
};

export type ThemeMatchResult = {
  matchedTheme: PlanningTheme | null;
  confirmedThemes: PlanningTheme[];
  proposedThemes: PlanningProposedTheme[];
  needsConfirmation: boolean;
  reason: string;
};

export type PlanItemPayload = {
  id?: string;
  theme_id: string;
  ticket_id: string;
  title: string;
  branch: string;
  pr_number?: number;
  pr_url?: string;
  scope: string;
  definition_of_done: string;
  state: PlanItemState;
};

export type DevelopmentPlanPayload = {
  goal_id: string;
  status: PlanStatus;
  input_ticket_digest: string;
  input_repo_ref: string;
  input_repo_sha: string;
  items: PlanItemPayload[];
  proposed_themes: PlanningProposedTheme[];
};

export type PlanningStageRecord = {
  id: PlanningStageId;
  status: "passed" | "failed";
  deliverable: string;
  detail: string;
};

export type PlanningWorkflowOptions = {
  planItemsBuilder?: (
    frozen: FrozenPlanningInputs,
    themeMatch: ThemeMatchResult,
    input: PlanningInput,
  ) => Promise<DraftPlanItem[]> | DraftPlanItem[];
  dispatchDownstream?: boolean;
};

export type PlanningWorkflowResult = {
  frozen: FrozenPlanningInputs;
  themeMatch: ThemeMatchResult;
  plan: DevelopmentPlanPayload;
  stages: PlanningStageRecord[];
  planPosted: boolean;
  dispatch: WorkflowDispatchResult | null;
};

export class PlanValidationError extends Error {
  readonly code: "missing_theme" | "unconfirmed_theme" | "invalid_item";
  constructor(
    code: "missing_theme" | "unconfirmed_theme" | "invalid_item",
    message: string,
  ) {
    super(message);
    this.name = "PlanValidationError";
    this.code = code;
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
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

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function tokenize(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return new Set(words);
}

function slugifyBranchSegment(text: string, maxLen = 36): string {
  const slug = stripTrailingChars(
    stripLeadingChars(text.toLowerCase().replace(/[^a-z0-9]+/g, "-"), "-"),
    "-",
  );
  return stripTrailingChars((slug || "work").slice(0, maxLen), "-") || "work";
}

/**
 * Stage 1 (`freeze-inputs`): freeze the stored BOOP-560 ticket and the
 * repository context into deterministic SHA-256 digests.
 */
export function freezePlanningInputs(input: PlanningInput): FrozenPlanningInputs {
  const goalId = (input.goalId || "").trim();
  const ticketId = (input.ticket.id || "").trim();
  const ticketTitle = (input.ticket.title || "").trim();
  const ticketBody = input.ticket.body || "";
  const externalId =
    (input.ticket.externalId || "").trim() ||
    (input.ticket.owner && input.ticket.repo && (input.ticket.number ?? 0) > 0
      ? `${input.ticket.owner}/${input.ticket.repo}#${input.ticket.number}`
      : ticketId);

  const ticketBodyDigest =
    input.ticket.bodyDigest && SHA256_HEX_RE.test(input.ticket.bodyDigest.trim())
      ? input.ticket.bodyDigest.trim()
      : sha256Hex(ticketBody);

  const repoRef = (input.repoRef || "").trim();
  const repoSha = (input.repoSha || "").trim();
  const sortedFiles = [...new Set((input.repoFiles ?? []).map((f) => f.trim()).filter(Boolean))].sort(
    compareCodeUnit,
  );
  const repoContextDigest = sha256Hex(
    JSON.stringify({
      ref: repoRef,
      sha: repoSha,
      files: sortedFiles,
    }),
  );
  const combinedInputDigest = sha256Hex(
    JSON.stringify({
      goal_id: goalId,
      ticket_id: ticketId,
      ticket_body_digest: ticketBodyDigest,
      repo_context_digest: repoContextDigest,
    }),
  );
  const referencedPaths = extractReferencedPaths(`${ticketTitle}\n${ticketBody}`);

  return {
    goalId,
    ticketId,
    externalId,
    ticketTitle,
    ticketBodyDigest,
    repoRef,
    repoSha,
    repoContextDigest,
    combinedInputDigest,
    referencedPaths,
  };
}

/**
 * Stage 2 (`theme-match`): match the frozen ticket to a confirmed tenant
 * theme. Unconfirmed (`proposed` or `archived`) themes are NEVER selected as
 * plan groups; when no confirmed theme fits, a proposal is surfaced for
 * tenant confirmation instead.
 */
export function resolvePlanningThemes(
  frozen: FrozenPlanningInputs,
  input: PlanningInput,
): ThemeMatchResult {
  const confirmedThemes = input.themes.filter((t) => t.state === "confirmed");
  const confirmedById = new Map(confirmedThemes.map((t) => [t.id, t]));
  const allById = new Map(input.themes.map((t) => [t.id, t]));

  const requestedThemeId = (input.ticket.themeId || "").trim();
  if (requestedThemeId) {
    const confirmed = confirmedById.get(requestedThemeId);
    if (confirmed) {
      return {
        matchedTheme: confirmed,
        confirmedThemes,
        proposedThemes: [],
        needsConfirmation: false,
        reason: `Ticket explicitly maps to confirmed theme "${confirmed.title}".`,
      };
    }
    const existingUnconfirmed = allById.get(requestedThemeId);
    if (existingUnconfirmed && existingUnconfirmed.state === "proposed") {
      return {
        matchedTheme: null,
        confirmedThemes,
        proposedThemes: [
          {
            theme_id: existingUnconfirmed.id,
            title: existingUnconfirmed.title,
            description: existingUnconfirmed.description || "",
          },
        ],
        needsConfirmation: true,
        reason: `Theme "${existingUnconfirmed.title}" is still proposed and must be confirmed by the tenant before grouping work under it.`,
      };
    }
  }

  // Score confirmed themes by token overlap against ticket title, body, and paths.
  const ticketTokens = tokenize(
    `${frozen.ticketTitle}\n${input.ticket.body}\n${frozen.referencedPaths.join(" ")}`,
  );
  let bestTheme: PlanningTheme | null = null;
  let bestScore = 0;
  for (const theme of confirmedThemes) {
    const themeTokens = tokenize(`${theme.title} ${theme.description || ""}`);
    let overlap = 0;
    for (const tok of themeTokens) {
      if (ticketTokens.has(tok)) overlap += 1;
    }
    if (overlap > bestScore) {
      bestScore = overlap;
      bestTheme = theme;
    }
  }
  if (bestTheme && bestScore > 0) {
    return {
      matchedTheme: bestTheme,
      confirmedThemes,
      proposedThemes: [],
      needsConfirmation: false,
      reason: `Matched confirmed theme "${bestTheme.title}" (${bestScore} shared term(s)).`,
    };
  }

  // No confirmed theme fits: propose a new theme for tenant confirmation
  // rather than grouping under an unconfirmed theme.
  const proposedTitle = deriveProposedThemeTitle(frozen.ticketTitle, frozen.referencedPaths);
  return {
    matchedTheme: null,
    confirmedThemes,
    proposedThemes: [
      {
        title: proposedTitle,
        description: `Proposed area derived from ticket ${frozen.externalId}: ${frozen.ticketTitle}`,
      },
    ],
    needsConfirmation: true,
    reason: `No confirmed theme matched; surfaced proposal "${proposedTitle}" for tenant confirmation.`,
  };
}

function deriveProposedThemeTitle(ticketTitle: string, referencedPaths: readonly string[]): string {
  const firstPath = referencedPaths[0];
  if (firstPath) {
    const parts = firstPath.split("/").filter(Boolean);
    const meaningful = parts.find(
      (p) => !["apps", "packages", "src", "internal", "lib"].includes(p.toLowerCase()),
    );
    if (meaningful) {
      const clean = meaningful.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ");
      return clean.charAt(0).toUpperCase() + clean.slice(1);
    }
  }
  const words = ticketTitle
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4)
    .join(" ");
  return words || "General Area";
}

/**
 * Enforce that every plan item names a confirmed theme and carries non-empty
 * ticket_id, title, scope, and definition_of_done. Refuses missing or
 * unconfirmed themes with PlanValidationError.
 */
export function validatePlanItemsHaveConfirmedThemes(
  items: readonly DraftPlanItem[],
  themes: readonly PlanningTheme[],
): PlanItemPayload[] {
  const confirmedById = new Map(
    themes.filter((t) => t.state === "confirmed").map((t) => [t.id, t]),
  );
  const allById = new Map(themes.map((t) => [t.id, t]));

  return items.map((raw, idx) => {
    const themeId = (raw.theme_id || "").trim();
    if (!themeId) {
      throw new PlanValidationError(
        "missing_theme",
        `plan item ${idx} ("${raw.title || "untitled"}") names no theme_id; every plan item must name a confirmed theme`,
      );
    }
    if (!confirmedById.has(themeId)) {
      const found = allById.get(themeId);
      const detail = found
        ? `theme "${found.title}" (${themeId}) is in state "${found.state}"`
        : `theme "${themeId}" is not a confirmed tenant theme`;
      throw new PlanValidationError(
        "unconfirmed_theme",
        `plan item ${idx} cannot group under unconfirmed theme: ${detail}`,
      );
    }
    const ticketId = (raw.ticket_id || "").trim();
    const title = (raw.title || "").trim();
    const scope = (raw.scope || "").trim();
    const dod = (raw.definition_of_done || "").trim();
    if (!ticketId || !title || !scope || !dod) {
      throw new PlanValidationError(
        "invalid_item",
        `plan item ${idx} must include non-empty ticket_id, title, scope, and definition_of_done`,
      );
    }
    const branch =
      (raw.branch || "").trim() ||
      `boop/plan-${slugifyBranchSegment(ticketId, 16)}-${slugifyBranchSegment(title, 24)}`;
    return {
      ...(raw.id ? { id: raw.id.trim() } : {}),
      theme_id: themeId,
      ticket_id: ticketId,
      title,
      branch,
      ...(typeof raw.pr_number === "number" && raw.pr_number > 0
        ? { pr_number: raw.pr_number }
        : {}),
      ...(raw.pr_url && raw.pr_url.trim() ? { pr_url: raw.pr_url.trim() } : {}),
      scope,
      definition_of_done: dod,
      state: raw.state ?? "planned",
    };
  });
}

/**
 * Stage 3 (`plan-items`): construct the durable DevelopmentPlanPayload.
 * Refuses any item missing a confirmed theme. When no confirmed theme matched
 * and no custom items were supplied, emits an empty items array alongside
 * proposed_themes so an unconfirmed theme never becomes a plan group.
 */
export function buildDevelopmentPlan(
  frozen: FrozenPlanningInputs,
  themeMatch: ThemeMatchResult,
  input: PlanningInput,
  draftItems?: DraftPlanItem[],
): DevelopmentPlanPayload {
  let rawItems: DraftPlanItem[];
  if (draftItems !== undefined) {
    rawItems = draftItems;
  } else if (themeMatch.matchedTheme) {
    const scopePaths =
      frozen.referencedPaths.length > 0
        ? `Target files: ${frozen.referencedPaths.join(", ")}. `
        : "";
    rawItems = [
      {
        theme_id: themeMatch.matchedTheme.id,
        ticket_id: frozen.ticketId,
        title: frozen.ticketTitle || `Implement ${frozen.externalId}`,
        branch: `boop/plan-${slugifyBranchSegment(frozen.ticketId, 16)}-${slugifyBranchSegment(frozen.ticketTitle, 24)}`,
        scope: `${scopePaths}Implement the work requested by ${frozen.externalId}: ${frozen.ticketTitle}.`,
        definition_of_done: `Changes satisfy ${frozen.externalId}, include focused unit tests, and pass receiver/runner validation checks.`,
        state: "planned",
      },
    ];
  } else {
    rawItems = [];
  }

  const validatedItems = validatePlanItemsHaveConfirmedThemes(rawItems, input.themes);

  return {
    goal_id: frozen.goalId,
    status: "ready",
    input_ticket_digest: frozen.ticketBodyDigest,
    input_repo_ref: frozen.repoRef,
    input_repo_sha: frozen.repoSha,
    items: validatedItems,
    proposed_themes: themeMatch.proposedThemes,
  };
}

/**
 * Orchestrate the full 4-stage planning workflow: freeze inputs, match
 * confirmed themes (surfacing unconfirmed proposals separately), build and
 * validate plan items, persist the plan durably to POST /api/runs/{id}/plan,
 * and optionally dispatch downstream `coding-foreman` strictly when the plan
 * was durably persisted and has confirmed items.
 */
export async function runPlanningWorkflow(
  input: PlanningInput,
  ctx: Pick<Ctx, "dashboardUrl" | "dashboardToken" | "jobName">,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  options: PlanningWorkflowOptions = {},
): Promise<PlanningWorkflowResult> {
  const stages: PlanningStageRecord[] = [];
  const reportStage = async (
    id: PlanningStageId,
    status: "running" | "passed" | "failed",
    detail: string,
  ): Promise<void> => {
    deps.log(id, detail, {
      status,
      goal_id: input.goalId,
      ticket_id: input.ticket.id,
    });
    if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
      await postStage(id, ctx as Ctx, deps, { status });
    }
  };

  if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
    await postDashboardStatus("running", ctx as Ctx, deps);
  }

  // Stage 1: freeze-inputs
  await reportStage("freeze-inputs", "running", "freezing stored ticket and repository inputs");
  const frozen = freezePlanningInputs(input);
  stages.push({
    id: "freeze-inputs",
    status: "passed",
    deliverable: "frozen-planning-inputs",
    detail: `froze ticket=${frozen.ticketId} digest=${frozen.ticketBodyDigest.slice(0, 12)} repo=${frozen.repoRef}@${frozen.repoSha.slice(0, 12)}`,
  });
  await reportStage("freeze-inputs", "passed", stages[stages.length - 1]!.detail);

  // Stage 2: theme-match
  await reportStage("theme-match", "running", "matching ticket against confirmed tenant themes");
  const themeMatch = resolvePlanningThemes(frozen, input);
  stages.push({
    id: "theme-match",
    status: "passed",
    deliverable: "matched-themes",
    detail: themeMatch.reason,
  });
  await reportStage("theme-match", "passed", themeMatch.reason);

  // Stage 3: plan-items
  await reportStage("plan-items", "running", "building theme-grouped development plan items");
  let plan: DevelopmentPlanPayload;
  try {
    const customDrafts = options.planItemsBuilder
      ? await options.planItemsBuilder(frozen, themeMatch, input)
      : input.draftItems;
    plan = buildDevelopmentPlan(frozen, themeMatch, input, customDrafts);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    stages.push({
      id: "plan-items",
      status: "failed",
      deliverable: "structured-plan-items",
      detail: msg,
    });
    await reportStage("plan-items", "failed", msg);
    if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
      await postDashboardStatus("failed", ctx as Ctx, deps, msg);
    }
    throw err;
  }
  stages.push({
    id: "plan-items",
    status: "passed",
    deliverable: "structured-plan-items",
    detail: `built ${plan.items.length} confirmed item(s) and ${plan.proposed_themes.length} proposed theme(s)`,
  });
  await reportStage("plan-items", "passed", stages[stages.length - 1]!.detail);

  // Stage 4: report-plan
  await reportStage("report-plan", "running", "persisting durable development plan to receiver");
  const canReportToReceiver = Boolean(
    ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName && plan.goal_id,
  );
  const planPosted = canReportToReceiver
    ? await postDevelopmentPlan(plan, ctx as Ctx, deps)
    : false;

  if (canReportToReceiver && !planPosted) {
    (deps.errlog || deps.log)(
      "report-plan",
      "development plan was not persisted; skipping downstream dispatch",
      { goal_id: plan.goal_id, ticket_id: frozen.ticketId },
    );
    stages.push({
      id: "report-plan",
      status: "failed",
      deliverable: "development-plan",
      detail: "plan persistence failed; downstream dispatch skipped",
    });
    await reportStage("report-plan", "failed", stages[stages.length - 1]!.detail);
    await postDashboardStatus("failed", ctx as Ctx, deps);
    return {
      frozen,
      themeMatch,
      plan,
      stages,
      planPosted: false,
      dispatch: null,
    };
  }

  let dispatch: WorkflowDispatchResult | null = null;
  const shouldDispatch = options.dispatchDownstream ?? input.dispatchDownstream ?? false;
  if (shouldDispatch && planPosted === true && plan.items.length > 0) {
    // BOOP-574 (#1084): carry the persisted plan's durable id into
    // the foreman dispatch so the receiver-side foreman workflow keys
    // on the plan directly (it still derives from this run when the
    // id is unavailable).
    const postedPlanID = await fetchPostedPlanID(ctx as Ctx, deps);
    dispatch = await dispatchWorkflow(ctx, deps, {
      anchor_type: "ticket",
      anchor_ref: frozen.ticketId,
      facet: "coding-foreman",
      workflow: "coding-foreman",
      owner: input.ticket.owner || undefined,
      repo: input.ticket.repo || undefined,
      payload: {
        ...(postedPlanID ? { plan_id: postedPlanID } : {}),
        goal_id: plan.goal_id,
        ticket_id: frozen.ticketId,
        input_ticket_digest: plan.input_ticket_digest,
        input_repo_ref: plan.input_repo_ref,
        input_repo_sha: plan.input_repo_sha,
        item_count: plan.items.length,
      },
    });
  }

  stages.push({
    id: "report-plan",
    status: "passed",
    deliverable: "development-plan",
    detail: `persisted=${planPosted} items=${plan.items.length} proposals=${plan.proposed_themes.length}`,
  });
  await reportStage("report-plan", "passed", stages[stages.length - 1]!.detail);

  if (ctx.dashboardUrl && ctx.dashboardToken && ctx.jobName) {
    await postDashboardStatus("succeeded", ctx as Ctx, deps);
  }

  return {
    frozen,
    themeMatch,
    plan,
    stages,
    planPosted,
    dispatch,
  };
}

function parseJsonEnv<T>(raw: string | undefined, fallback: T): T {
  if (!raw || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Parse planning inputs from runner Job environment variables when the runner
 * executes under the `planning` profile (`BOOP_PROFILE=planning` /
 * `BOOP_RUNNER_PROFILE=planning` / `BOOP_WORKFLOW_NAME=planning`).
 */
export function loadPlanningInputFromEnv(env: NodeJS.ProcessEnv): PlanningInput {
  const parsedNumber = Number.parseInt(env.BOOP_ISSUE_NUMBER || "0", 10);
  const themes = parseJsonEnv<PlanningTheme[]>(env.BOOP_THEMES_JSON, []);
  const draftItems = env.BOOP_PLAN_ITEMS_JSON
    ? parseJsonEnv<DraftPlanItem[]>(env.BOOP_PLAN_ITEMS_JSON, [])
    : undefined;
  return {
    goalId: (env.BOOP_GOAL_ID || "").trim(),
    ticket: {
      id: (env.BOOP_TICKET_ID || "").trim(),
      title: (env.BOOP_ISSUE_TITLE || "").trim(),
      body: env.BOOP_ISSUE_BODY || "",
      bodyDigest: (env.BOOP_TICKET_BODY_DIGEST || "").trim() || undefined,
      themeId: (env.BOOP_TICKET_THEME_ID || "").trim() || undefined,
      owner: (env.BOOP_REPO_OWNER || env.PR_OWNER || "").trim() || undefined,
      repo: (env.BOOP_REPO_NAME || env.PR_REPO || "").trim() || undefined,
      number: Number.isFinite(parsedNumber) && parsedNumber > 0 ? parsedNumber : undefined,
    },
    repoRef: (env.BOOP_REPO_REF || env.PR_BASE_REF || "main").trim(),
    repoSha: (env.BOOP_REPO_SHA || env.PR_HEAD_SHA || "").trim(),
    themes: Array.isArray(themes) ? themes : [],
    draftItems: Array.isArray(draftItems) ? draftItems : undefined,
    dispatchDownstream: env.BOOP_PLAN_DISPATCH_DOWNSTREAM === "1",
  };
}

export async function runPlanningMode(
  env: NodeJS.ProcessEnv,
  deps: {
    fetchImpl?: FetchLike;
    log: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
    errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  },
  options: PlanningWorkflowOptions = {},
): Promise<PlanningWorkflowResult> {
  const input = loadPlanningInputFromEnv(env);
  const ctx = {
    dashboardUrl: stripTrailingChars(env.BOOP_DASHBOARD_URL || "", "/"),
    dashboardToken: env.BOOP_DASHBOARD_TOKEN || "",
    jobName: env.BOOP_JOB_NAME || "",
  };
  return runPlanningWorkflow(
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
