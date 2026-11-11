// BOOP-101: runRetroMode — the third runner mode.
//
//   BOOP_RETRO_MODE=1 → fetch an evidence packet, analyze it, POST back.
//
// Like the init mode (BOOP_INIT_MODE=1) it shares the runner image rather
// than getting its own: a toolchain bump (BOOP-9) then rolls the retro
// path along with the review path, with no new image and no new digest to
// track through ArgoCD.
//
// The steps differ in what a failure MEANS, and that is the whole design:
//
//   a failed evidence FETCH should SKIP — a retro whose target run has been
//   pruned has nothing to say, and turning that red would make every pruned
//   run look like a defect;
//   a failed ANALYSIS should FAIL — that is a real defect, and the
//   run_failed stratum depends on the autopsy existing.
//
// No repo tools are constructed anywhere in this path. run_command,
// read_file and git_diff are all scoped to the reviewed PR's repo
// (tools.ts:381), and handing them to a retro is precisely how you get
// "please fix the reviewed repo" observations. Evidence about the repo comes
// from the recorded diff artifact.

import { analyzeRun, type RetroAnalysis } from "./analyze.ts";
import { buildRetroEvidenceOnline } from "./fetch.ts";
import type { RetroEvidence } from "./evidence.ts";
import { readWithRetry } from "../openrouter/read.ts";
import { stripFrontmatter } from "../prompt_parts.ts";
import { callModel } from "../llm/call.ts";
import { RETRO_RUBRIC_FILE } from "../config.ts";
import { readSecretFile } from "../security.ts";
import { requireProviderKey, selectedProviderID } from "../llm/provider.ts";
import { applyProviderProfile } from "../llm/profile.ts";
import type { Ctx, FetchLike } from "../../types.ts";

export type RetroRunDeps = {
  ctx: Ctx;
  env: NodeJS.ProcessEnv;
  log: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  errlog: (stage: string, msg: string, extra?: Record<string, unknown>) => void;
  cleanup: { register: (fn: () => Promise<void> | void) => void };
  /** Injected in tests; defaults to the real SDK call and the real fetch. */
  fetchImpl?: FetchLike;
  callModel?: typeof callModel;
  readRubric?: () => Promise<string>;
  /** Injected in tests so the rubric load never touches fs. */
  readFileImpl?: (p: string) => Promise<string>;
};

export async function runRetroMode(deps: RetroRunDeps): Promise<void> {
  const { ctx, env, log } = deps;
  const runID = (env.BOOP_RETRO_RUN_ID || "").trim();
  if (!runID) {
    throw new Error("BOOP_RETRO_MODE=1 but BOOP_RETRO_RUN_ID is unset");
  }
  const dashboardUrl = ctx.dashboardUrl || "";
  const dashboardToken = ctx.dashboardToken || "";
  if (!dashboardUrl || !dashboardToken) {
    throw new Error("retro mode needs BOOP_DASHBOARD_URL and BOOP_JOB_NAME");
  }
  // The Job name IS the run id for a retro: BOOP-100 mints the HMAC token
  // against the Job name and the runner POSTs under it.
  const jobRunID = runID;

  log("retro", "starting", { run_id: runID, stratum: env.BOOP_RETRO_STRATUM || "" });

  const postStatus = async (status: string, errMsg?: string) => {
    await postRetroStatus(jobRunID, status, errMsg, {
      dashboardUrl,
      dashboardToken,
      fetchImpl: deps.fetchImpl ?? (fetch as unknown as FetchLike),
    });
  };

  await postStatus("running");

  // Retro does not run the review handshake; apply the mounted tenant
  // profile here so the model, provider, and key match the Job.
  const appliedProfile = await applyProviderProfile({
    env: deps.env,
    fs: { readFile: deps.readFileImpl ?? fsReadFile },
  });
  if (appliedProfile) {
    deps.ctx.openrouterModel = appliedProfile.model;
    log("retro", "tenant provider profile", {
      provider: appliedProfile.provider,
      model: appliedProfile.model,
      custom: appliedProfile.provider === "custom",
    });
  }

  // --- fetch -------------------------------------------------------------
  let evidence: RetroEvidence;
  try {
    evidence = await buildRetroEvidenceOnline(runID, {
      fetchImpl: deps.fetchImpl ?? (fetch as unknown as FetchLike),
      dashboardUrl,
      dashboardToken,
      log,
    });
  } catch (err) {
    // A fetch that THROWS (not one that returns a short packet) is treated
    // as a skip: the retro has nothing to say and must not turn the Job red.
    log("retro", "evidence fetch failed; skipping", {
      err: String(err instanceof Error ? err.message : err),
    });
    await postStatus("skipped", "evidence fetch failed");
    return;
  }

  if (evidence.fetchFailures["run"]?.includes("404")) {
    log("retro", "target run not visible; skipping", { run_id: runID });
    await postStatus("skipped", "run not found");
    return;
  }

  // Step 4: a review that emitted nothing and captured nothing has nothing
  // to autopsy, and an empty retrospective is noise in the rollup. Skip
  // explicitly rather than writing a zero-row success.
  if (evidence.findings.length === 0 && evidence.artifacts.length === 0) {
    log("retro", "no signal; skipping", { run_id: runID });
    await postStatus("skipped", "no signal");
    return;
  }

  // --- analyze -----------------------------------------------------------
  // A failed ANALYSIS is a real defect: fail.
  const rubric = await loadRubric(deps);
  const model = (ctx.openrouterModel || deps.env.OPENROUTER_MODEL || "").trim();
  if (!model) {
    throw new Error("retro mode needs OPENROUTER_MODEL");
  }
  // The selected provider's credential: OpenRouter from its mounted
  // file, any other provider from the env the Job injected.
  const providerID = selectedProviderID(deps.env);
  const providerEnv: Record<string, string | undefined> = { ...deps.env };
  const hasProfile = (deps.env.BOOP_PROVIDER_CONFIG_PATH ?? "").trim() !== "";
  if (providerID === "openrouter") {
    // A tenant provider profile already wrote the key into env during
    // the handshake; the mounted file is the legacy path.
    if (!hasProfile || !providerEnv.OPENROUTER_API_KEY) {
      providerEnv.OPENROUTER_API_KEY = await readSecretFile("OPENROUTER_API_KEY", ctx.openrouterKeyPath, {
        readFile: deps.readFileImpl ?? fsReadFile,
      });
    }
  } else {
    requireProviderKey(providerEnv, providerID, providerID === "custom");
  }

  const analysis: RetroAnalysis = await analyzeRun(evidence, {
    callModel: (prompt, d) =>
      (deps.callModel ?? callModel)(prompt, d as never),
    model,
    env: providerEnv,
    rubric,
    log,
  });

  log("retro", "analysis complete", {
    findings: evidence.findings.length,
    verdicts: analysis.verdicts.length,
    observations: analysis.observations.length,
    cost_usd: Number(analysis.cost.costUsd.toFixed(4)),
  });

  // --- scope gate --------------------------------------------------------
  // BOOP-105's mechanical backstop, applied before the POST so a drifting
  // observation never reaches the rollup.
  //
  // THIS IS A BACKSTOP, NOT THE MECHANISM. The mechanism is the rubric text.
  // A hard-coded path list cannot know about a new top-level directory, and
  // a suggestion phrased as prose ("the summary framing should describe the
  // change rather than the diff") passes every check below while still being
  // about the reviewed repo. Both layers are needed; neither is sufficient.
  const gated = enforceScope(analysis, evidence, log);

  // --- post back ---------------------------------------------------------
  // Wrapped in try/catch like every other dashboard helper: the analysis is
  // already done, and losing it to a 400 would be the worse outcome.
  try {
    await postRetroResult(jobRunID, gated.analysis, {
      dashboardUrl,
      dashboardToken,
      fetchImpl: deps.fetchImpl ?? (fetch as unknown as FetchLike),
    });
  } catch (err) {
    log("retro", "result POST failed; analysis discarded", {
      err: String(err instanceof Error ? err.message : err),
    });
  }

  await postStatus("succeeded");
}

/** The Boop source trees. A suggested change naming a path under one of
 *  these is legitimately about the platform. */
const BOOP_TREES = [
  "apps/runner/",
  "apps/receiver/",
  "apps/cli/",
  "apps/k8s/",
  "apps/api/",
  "apps/web-admin/",
  "apps/web-tenant/",
  "apps/web-site/",
  "packages/",
];

/** A path-shaped token: a slash plus a file extension. Narrow on purpose, so
 *  prose that merely names a stage is not flagged. */
const PATH_LIKE = /(?:^|[\s"'`(,])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,8})\b/g;

export type ScopeGateResult = {
  analysis: RetroAnalysis;
  /** Observations dropped, by reason. Surfaced as notes.scope_violations. */
  dropped: number;
  violations: string[];
  uncited: number;
};

/**
 * Drop observations that propose a change to the reviewed repository, or that
 * cite nothing.
 *
 * Two rules, in this order:
 *   - a suggestion naming a path in the reviewed diff AND not under a Boop
 *     tree is a scope violation;
 *   - an observation with no `evidence[]` is dropped, re-checking BOOP-95's
 *     rule at the boundary rather than trusting the model to have honoured
 *     it.
 *
 * The drop count lands in notes.scope_violations so the admin page can show
 * that the guard is firing. A guard that never fires is indistinguishable
 * from a guard that is broken.
 */
export function enforceScope(
  analysis: RetroAnalysis,
  evidence: RetroEvidence,
  log?: (stage: string, msg: string, extra?: Record<string, unknown>) => void,
): ScopeGateResult {
  // Paths the REVIEWED run actually touched. A suggestion naming one of
  // these is unambiguously about the reviewed repo; a suggestion naming some
  // other path could be anything, so only reviewed-diff paths count.
  const reviewedPaths = new Set<string>();
  for (const a of evidence.artifacts) {
    if (a.kind !== "diff") continue;
    for (const line of a.body.split("\n")) {
      const m = line.match(/^\+\+\+ b\/(.+)$/);
      if (m?.[1]) reviewedPaths.add(m[1].trim());
    }
  }

  const kept: typeof analysis.observations = [];
  const violations: string[] = [];
  let uncited = 0;

  for (const o of analysis.observations) {
    const named = nonBoopPaths(o.suggested_change, reviewedPaths);
    if (named.length > 0) {
      violations.push(`${o.signature}: ${named.join(", ")}`);
      continue;
    }
    if (o.evidence.length === 0 || !o.evidence.some((e) => e.trim())) {
      uncited += 1;
      continue;
    }
    kept.push(o);
  }

  if (violations.length > 0) {
    log?.("retro", "scope violations dropped", {
      count: violations.length,
      signatures: violations,
    });
  }

  const notes = { ...analysis.notes };
  const dropped = violations.length + uncited;
  if (dropped > 0) {
    notes["scope_violations"] = `${dropped} observation(s) dropped ` +
      `(${violations.length} scope, ${uncited} uncited)`;
  }

  return {
    analysis: {
      ...analysis,
      observations: kept,
      notes,
    },
    dropped,
    violations,
    uncited,
  };
}

/** Paths in `text` that name a reviewed-diff file and not a Boop tree. */
function nonBoopPaths(text: string, reviewedPaths: ReadonlySet<string>): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(PATH_LIKE)) {
    const p = m[1];
    if (!p) continue;
    if (BOOP_TREES.some((t) => p.startsWith(t))) continue;
    if (!reviewedPaths.has(p)) continue;
    found.add(p);
  }
  return [...found];
}

// --- helpers ---------------------------------------------------------------

/** The rubric lives on the ConfigMap mount (BOOP-104), read the same way
 *  the STE polisher's file is: with the ConfigMap's ..data indirection
 *  absorbed by readWithRetry. */
async function loadRubric(deps: RetroRunDeps): Promise<string> {
  if (deps.readRubric) return deps.readRubric();
  const root = deps.env.BOOP_CONFIG_DIR || "/etc/boop";
  const path = `${root}/skills/boop/${RETRO_RUBRIC_FILE}`;
  const body = await readWithRetry(path, (p) =>
    (deps.readFileImpl ?? fsReadFile)(p),
  );
  return stripFrontmatter(body).trim();
}

async function postRetroStatus(
  runID: string,
  status: string,
  errMsg: string | undefined,
  io: { dashboardUrl: string; dashboardToken: string; fetchImpl: FetchLike },
): Promise<void> {
  const res = (await io.fetchImpl(
    `${io.dashboardUrl}/api/runs/${encodeURIComponent(runID)}/status`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-BOOP-Runner-Token": io.dashboardToken,
      },
      body: JSON.stringify({ status, ...(errMsg ? { error: errMsg } : {}) }),
    },
  )) as { ok: boolean; status: number };
  // 202 is fine: the run row may not be visible yet, and the retro Job has
  // no review to retry behind.
  if (!res.ok && res.status !== 202) {
    throw new Error(`retro status POST: HTTP ${res.status}`);
  }
}

async function postRetroResult(
  runID: string,
  analysis: RetroAnalysis,
  io: { dashboardUrl: string; dashboardToken: string; fetchImpl: FetchLike },
): Promise<void> {
  const verdictCounts = { true_positive: 0, false_positive: 0, wrong_severity: 0, missed: 0 };
  for (const v of analysis.verdicts) verdictCounts[v.verdict] += 1;
  const body = {
    verdicts: analysis.verdicts.map((v) => ({
      finding_id: v.id,
      verdict: v.verdict,
      rationale: v.rationale,
    })),
    observations: analysis.observations.map((o) => ({
      subsystem: o.subsystem,
      signature: o.signature,
      severity: o.severity,
      claim: o.claim,
      evidence: o.evidence,
      suggested_change: o.suggested_change,
      finding_id: null,
    })),
    notes: analysis.notes,
    counters: {
      findings_total: analysis.verdicts.length,
      true_positives: verdictCounts.true_positive,
      false_positives: verdictCounts.false_positive,
      severity_mismatch: verdictCounts.wrong_severity,
      observations_count: analysis.observations.length,
      retro_cost_usd: analysis.cost.costUsd,
      retro_input_tokens: analysis.cost.inputTokens,
      retro_output_tokens: analysis.cost.outputTokens,
      model: "",
    },
  };
  const res = (await io.fetchImpl(
    `${io.dashboardUrl}/api/runs/${encodeURIComponent(runID)}/retrospective`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-BOOP-Runner-Token": io.dashboardToken,
      },
      body: JSON.stringify(body),
    },
  )) as { ok: boolean; status: number };
  if (!res.ok && res.status !== 202) {
    throw new Error(`retro result POST: HTTP ${res.status}`);
  }
}

// Small indirection so tests never import fs.
const fsReadFile = async (p: string): Promise<string> => {
  const fs = await import("node:fs/promises");
  return fs.readFile(p, "utf8");
};
