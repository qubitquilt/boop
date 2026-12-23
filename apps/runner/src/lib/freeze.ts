// #1003: the freeze boundary's canonical manifests.
//
// `prompt_inputs.ts` (BOOP-1002) names every prompt/model/decision/budget
// input and the point after which it must not move — the `scope`
// sub-stage. This module turns that inventory into two artifacts at that
// point:
//
//   - the input manifest: every frozen input with its content digest (and
//     the value for scalar env/flag inputs), plus the ids that remain live
//     known gaps;
//   - the resolved-configuration manifest: the run model, provider chain,
//     agent settings, feature flags, budgets, and thresholds the run will
//     use.
//
// Both are canonical JSON (see canonical.ts) and content-addressed by
// their SHA-256. `recordFreeze` uploads each, reads it back, and reports
// the result; a missing blob or digest mismatch is recorded explicitly and
// never silently replaces a successful record. Recording happens before
// model work begins because it runs at the end of `scope`, ahead of
// `select` and every stage that calls a model.

import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical.ts";
import { FREEZE_STAGE_ID, PROMPT_INPUTS, type PromptInput } from "./prompt_inputs.ts";
import {
  sha256Hex,
  type ManifestRecordResult,
} from "./artifacts.ts";
import type { Ctx, Deps, State } from "../types.ts";

/** One content-addressed input in the input manifest. */
export type FreezeEntry = {
  id: string;
  source: PromptInput["source"];
  effects: readonly PromptInput["effects"][number][];
  present: boolean;
  sha256: string;
  bytes: number;
  /** Scalar env/flag values; absent for document resources. */
  value?: unknown;
  /** File digests for a directory resource. */
  files?: ReadonlyArray<{ path: string; sha256: string; bytes: number }>;
  /** Directory children that could not be read; their absence is explicit. */
  unreadable?: readonly string[];
};

/** The canonical input manifest body. */
export type InputManifest = {
  version: 1;
  kind: "input";
  freeze_stage: string;
  run: FreezeRun;
  captured_at: string;
  entries: FreezeEntry[];
  /** Inputs that stay live after the freeze; explicit, never omitted. */
  live_gaps: string[];
};

/** The canonical resolved-configuration manifest body. */
export type ConfigurationManifest = {
  version: 1;
  kind: "configuration";
  freeze_stage: string;
  run: FreezeRun;
  captured_at: string;
  configuration: Record<string, unknown>;
};

export type FreezeRun = {
  job: string | null;
  tenant: string | null;
  owner: string;
  repo: string;
  pr_number: string | number;
  head_sha: string;
  base_ref: string;
  review_number: number;
  previous_head_sha: string | null;
  diff_range: string | null;
  changed_files: string[];
};

/** The result of recording both manifests at the freeze boundary. */
export type FreezeStatus = {
  captured_at: string;
  input: ManifestRecordResult;
  configuration: ManifestRecordResult;
  /**
   * #1005: the stable digests an immutable attempt binds. The input digest
   * drops `captured_at` and execution timings; the configuration digest
   * covers the resolved configuration without the run coordinates. A
   * restart that captures the same inputs later therefore still matches.
   */
  attempt?: {
    input: string;
    configuration: string;
  };
};

export type BuiltManifest<T> = {
  manifest: T;
  bytes: Uint8Array;
  digest: string;
};

const FREEZE_STAGE = FREEZE_STAGE_ID;
const TEXT = new TextEncoder();

/** buildInputManifest reads every frozen input and digests it. */
export async function buildInputManifest(
  ctx: Ctx,
  deps: Deps,
  state: State,
  capturedAt: string,
): Promise<BuiltManifest<InputManifest>> {
  const entries: FreezeEntry[] = [];
  const liveGaps: string[] = [];
  for (const input of PROMPT_INPUTS) {
    if (!input.frozen) {
      liveGaps.push(input.id);
      continue;
    }
    if (input.source === "env") {
      entries.push(...readEnvEntry(input, deps));
      continue;
    }
    if (input.source === "flag") {
      entries.push(readFlagEntry(input, ctx));
      continue;
    }
    if (input.source === "repo-config" || input.source === "skill-resource") {
      entries.push(await readResourceEntry(input, ctx, deps));
      continue;
    }
    if (input.source === "store") {
      entries.push(await readStoreEntry(input, ctx, deps, state));
    }
  }
  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  liveGaps.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const deduped = [...new Map(entries.map((entry) => [entry.id, entry])).values()]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const manifest: InputManifest = {
    version: 1,
    kind: "input",
    freeze_stage: FREEZE_STAGE,
    run: freezeRun(ctx),
    captured_at: capturedAt,
    entries: deduped,
    live_gaps: liveGaps,
  };
  return digestManifest(manifest);
}

/** buildConfigurationManifest resolves the values the run will use. */
export function buildConfigurationManifest(
  ctx: Ctx,
  deps: Deps,
  capturedAt: string,
): BuiltManifest<ConfigurationManifest> {
  const env = envOf(deps);
  const manifest: ConfigurationManifest = {
    version: 1,
    kind: "configuration",
    freeze_stage: FREEZE_STAGE,
    run: freezeRun(ctx),
    captured_at: capturedAt,
    configuration: {
      model: {
        run: ctx.openrouterModel ?? null,
        decision: ctx.decisionModel ?? null,
        agent_settings: ctx.agentSettings ?? null,
        fallbacks: env.BOOP_OPENROUTER_MODEL_FALLBACKS ?? null,
        routing: providerRouting(env),
      },
      provider: {
        name: env.BOOP_LLM_PROVIDER ?? null,
        base_url: env.BOOP_LLM_BASE_URL ?? null,
        protocol: env.BOOP_LLM_PROTOCOL ?? null,
        profile_path: env.BOOP_PROVIDER_CONFIG_PATH ?? null,
      },
      flags: ctx.featureFlags ?? {},
      budgets: {
        job_deadline_secs: ctx.jobDeadlineSecs,
        runner_call_timeout_ms: ctx.runnerCallTimeoutMs,
        expert_timeout_ms: ctx.expertTimeoutMs,
      expert_concurrency: ctx.expertConcurrency,
        walkthrough_timeout_ms: ctx.walkthroughTimeoutMs,
        openrouter_retry_window_ms: env.BOOP_OPENROUTER_RETRY_WINDOW_MS ?? null,
        autofix_deadline_ms: ctx.autofixDeadlineMs,
        autofix_max_iterations: ctx.autofixMaxIterations,
        autofix_max_files: ctx.autofixMaxFiles,
        autofix_max_lines: ctx.autofixMaxLines,
        chunk_max_files: env.BOOP_CHUNK_MAX_FILES ?? null,
        chunk_max_lines: env.BOOP_CHUNK_MAX_LINES ?? null,
        chunk_max_chunks: env.BOOP_CHUNK_MAX_CHUNKS ?? null,
        chunk_time_budget_ms: env.BOOP_CHUNK_TIME_BUDGET_MS ?? null,
      },
      limits: {
        step_cap: ctx.stepCap,
        max_output_tokens: env.BOOP_MAX_OUTPUT_TOKENS ?? null,
        review_max_depth: ctx.reviewMaxDepth ?? null,
        meta_review_passes: ctx.metaReviewPasses ?? null,
        validate_enabled: ctx.validateEnabled ?? null,
      },
      decisions: {
        model: ctx.decisionModel ?? null,
        enabled: env.BOOP_DECISIONS_ENABLED ?? null,
        min_confidence: env.BOOP_DECISION_MIN_CONFIDENCE ?? null,
        switches: decisionSwitches(env),
      },
      ste: {
        enabled: ctx.steLintEnabled,
        max_drift: ctx.steMaxDrift,
        max_iterations: ctx.steMaxIterations,
      },
      prompt: {
        tools_enabled: ctx.toolsEnabled,
        skip_skill: ctx.skipSkill,
        bench_emission: ctx.benchEmission ?? null,
        selection_include: env.BOOP_REVIEW_INCLUDE ?? null,
        selection_exclude: env.BOOP_REVIEW_EXCLUDE ?? null,
        select_max_lines: env.BOOP_SELECT_MAX_LINES ?? null,
      },
      tenant_documents: {
        persona_slug: ctx.personaSlug ?? null,
        persona_json: ctx.personaJson ?? null,
        persona_addendum_json: ctx.personaAddendumJson ?? null,
        skills_json: ctx.skillsJson ?? null,
        skill_quota: ctx.skillQuota ?? null,
        skills_tier: ctx.skillsTier ?? null,
        // BOOP-1378: the resolved bundle set. It is the run's bundle
        // menu, so a run over the same SHA with a different packet set
        // is a different review — the manifest has to say so.
        packet_set_json: ctx.packetSetJson ?? null,
        models_json: ctx.modelsJson ?? null,
        default_skill_set_json: ctx.defaultSkillSetJson ?? null,
        custom_skills_json: ctx.customSkillsJson ?? null,
        pr_type_experts_json: ctx.prTypeExpertsJson ?? null,
      },
    },
  };
  return digestManifest(manifest);
}

/**
 * recordFreeze captures both manifests at the current boundary. It is
 * idempotent per run (`state.freezeRecorded`) and never throws: the
 * review's output is unchanged by a recording failure, and the failure is
 * an explicit `missing` status rather than an absent manifest.
 */
export async function recordFreeze(
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<FreezeStatus | null> {
  if (state.freezeRecorded) return state.freeze ?? null;
  state.freezeRecorded = true;
  const capturedAt = new Date().toISOString();
  const [input, configuration] = await Promise.all([
    buildInputManifest(ctx, deps, state, capturedAt).catch((err) => {
      deps.errlog("freeze", "input manifest build failed", {
        err: err instanceof Error ? err.message : String(err),
      });
      return null;
    }),
    Promise.resolve()
      .then(() => buildConfigurationManifest(ctx, deps, capturedAt))
      .catch((err) => {
        deps.errlog("freeze", "configuration manifest build failed", {
          err: err instanceof Error ? err.message : String(err),
        });
        return null;
      }),
  ]);

  // #1005: the attempt digests are derived from the built manifests, not
  // from the recording result. Record them before the artifact check so a
  // run without an artifact runtime still binds its inputs, and a later
  // pod cannot resume the attempt under different inputs.
  const attemptInput = input ? attemptDigest(input.manifest) : undefined;
  const attemptConfiguration = configuration
    ? configurationManifestDigest(configuration.manifest)
    : state.reviewAttempt?.configurationDigest;
  if (attemptInput) {
    state.freezeAttempt = {
      input: attemptInput,
      configuration: attemptConfiguration ?? "",
    };
  }
  const attempt =
    attemptInput && attemptConfiguration
      ? { input: attemptInput, configuration: attemptConfiguration }
      : undefined;

  const artifacts = deps.artifacts;
  if (!artifacts) {
    deps.errlog("freeze", "artifacts runtime absent; freeze manifest not recorded", {
      stage: FREEZE_STAGE,
    });
    return null;
  }

  const missing = async (kind: "input" | "configuration"): Promise<ManifestRecordResult> => {
    const digest = await sha256Hex(TEXT.encode(canonicalJson({ kind, missing: true })));
    return artifacts.recordManifest({
      kind,
      bytes: new Uint8Array(),
      digest,
      inputCount: 0,
      missing: true,
    });
  };
  const [inputResult, configResult] = await Promise.all([
    input
      ? artifacts.recordManifest({
          kind: "input",
          bytes: input.bytes,
          digest: input.digest,
          inputCount: input.manifest.entries.length,
        })
      : missing("input"),
    configuration
      ? artifacts.recordManifest({
          kind: "configuration",
          bytes: configuration.bytes,
          digest: configuration.digest,
          inputCount: Object.keys(configuration.manifest.configuration).length,
        })
      : missing("configuration"),
  ]);

  const status: FreezeStatus = {
    captured_at: capturedAt,
    input: inputResult,
    configuration: configResult,
    ...(attempt ? { attempt } : {}),
  };
  state.freeze = status;
  deps.log("freeze", "canonical manifests recorded", {
    input_digest: inputResult.digest,
    input_verified: inputResult.verified,
    input_missing: inputResult.missing,
    configuration_digest: configResult.digest,
    configuration_verified: configResult.verified,
    configuration_missing: configResult.missing,
    entries: input?.manifest.entries.length ?? 0,
    live_gaps: input?.manifest.live_gaps.length ?? 0,
  });
  return status;
}

// ---------------------------------------------------------------------------
// Input readers
// ---------------------------------------------------------------------------

function readEnvEntry(input: PromptInput, deps: Deps): FreezeEntry[] {
  const env = envOf(deps);
  return expandEnvIds(input.id, env).map((id) => {
    const value = env[id];
    const present = value !== undefined;
    const encoded = TEXT.encode(canonicalJson(value ?? null));
    return {
      id,
      source: input.source,
      effects: [...input.effects],
      present,
      sha256: sha256Sync(encoded),
      bytes: encoded.byteLength,
      value: value ?? null,
    } satisfies FreezeEntry;
  });
}

function readFlagEntry(input: PromptInput, ctx: Ctx): FreezeEntry {
  const key = input.id.startsWith("flag:") ? input.id.slice(5) : input.id;
  const value = (ctx.featureFlags ?? {})[key];
  const present = value !== undefined;
  const encoded = TEXT.encode(canonicalJson(value ?? null));
  return {
    id: input.id,
    source: "flag",
    effects: [...input.effects],
    present,
    sha256: sha256Sync(encoded),
    bytes: encoded.byteLength,
    value: value ?? null,
  };
}

async function readResourceEntry(
  input: PromptInput,
  ctx: Ctx,
  deps: Deps,
): Promise<FreezeEntry> {
  const resolved = await readResource(input.id, ctx, deps);
  const base: FreezeEntry = {
    id: input.id,
    source: input.source,
    effects: [...input.effects],
    present: resolved.present,
    sha256: resolved.sha256,
    bytes: resolved.bytes,
    ...(resolved.files ? { files: resolved.files } : {}),
    ...(resolved.unreadable ? { unreadable: resolved.unreadable } : {}),
  };
  return base;
}

type ResourceRead = {
  present: boolean;
  sha256: string;
  bytes: number;
  files?: { path: string; sha256: string; bytes: number }[];
  unreadable?: string[];
};

const EMPTY_RESOURCE: ResourceRead = { present: false, sha256: "", bytes: 0 };

/**
 * readStoreEntry records the frozen durable inputs the inventory carries
 * with source "store": the structural index built at fetch and the two
 * Git-derived inputs the later stages read. They are already available at
 * the freeze boundary, so the manifest represents them instead of leaving
 * them out of both `entries` and `live_gaps`.
 */
async function readStoreEntry(
  input: PromptInput,
  ctx: Ctx,
  deps: Deps,
  state: State,
): Promise<FreezeEntry> {
  if (input.id === "index:tokenade") {
    const stats = state.tokenadeIndexStats ?? null;
    const available = deps.tokenadeIndexAvailable === true;
    const dbPath = envOf(deps).TOKENADE_INDEX_DB;
    const fingerprint = await readIndexFingerprint(deps, dbPath, stats?.dbSizeBytes ?? null);
    const present = available || stats !== null || fingerprint.index_sha256 !== null;
    return storeEntry(
      input,
      present,
      canonicalJson({ available, stats, ...fingerprint }),
      { stats, ...fingerprint },
    );
  }
  if (input.id === "git:history") {
    const out = await execGit(deps, ctx, [
      "-c",
      "core.quotePath=false",
      "log",
      "--no-merges",
      "--pretty=format:%H",
      "-n",
      "300",
    ]);
    if (out === null) return storeEntry(input, false, canonicalJson({ available: false }), null);
    const commits = out.split("\n").filter((line) => line.trim() !== "");
    return storeEntry(input, true, canonicalJson({ commits }), { commits: commits.length });
  }
  if (input.id === "git:base-tree") {
    const out = await execGit(deps, ctx, ["rev-parse", `${ctx.prBaseRef}^{tree}`]);
    if (out === null) return storeEntry(input, false, canonicalJson({ available: false }), null);
    const tree = out.trim();
    return storeEntry(input, true, canonicalJson({ tree }), { tree });
  }
  if (input.id === "github:linked-issue") {
    const prContext = state.prContext;
    if (prContext?.linkedIssue && prContext.linkedIssueCanonicalJson) {
      return storeEntry(
        input,
        true,
        prContext.linkedIssueCanonicalJson,
        {
          owner: prContext.linkedIssue.owner,
          repo: prContext.linkedIssue.repo,
          number: prContext.linkedIssue.number,
          state: prContext.linkedIssue.state,
          status: prContext.linkedIssueStatus,
        },
      );
    }
    const status = prContext?.linkedIssueStatus ?? "none";
    return storeEntry(input, false, canonicalJson({ status }), { status });
  }
  return {
    id: input.id,
    source: input.source,
    effects: [...input.effects],
    present: false,
    sha256: "",
    bytes: 0,
  };
}

/** Bound on the index bytes hashed at freeze; larger files keep stats only. */
const INDEX_DIGEST_MAX_BYTES = 64 * 1024 * 1024;

type IndexFingerprint = {
  index_sha256: string | null;
  digest_skipped?: string;
};

/**
 * readIndexFingerprint content-addresses the Tokenade index file when the
 * path and size make it readable. Two indexes with equal statistics but
 * different content therefore produce different manifest entries. A file
 * over the cap, or one that cannot be read, records why the content digest
 * is absent instead of pretending the stats are a content hash.
 */
async function readIndexFingerprint(
  deps: Deps,
  dbPath: string | undefined,
  dbSizeBytes: number | null,
): Promise<IndexFingerprint> {
  if (!dbPath) return { index_sha256: null, digest_skipped: "no-path" };
  if (typeof deps.fs.stat !== "function") {
    return { index_sha256: null, digest_skipped: "no-stat" };
  }
  let size = dbSizeBytes;
  try {
    const st = await deps.fs.stat(dbPath);
    size = typeof st?.size === "number" ? st.size : size;
  } catch {
    return { index_sha256: null, digest_skipped: "unreadable" };
  }
  if (typeof size === "number" && size > INDEX_DIGEST_MAX_BYTES) {
    return { index_sha256: null, digest_skipped: "size" };
  }
  const bytes = await readBytes(dbPath, deps);
  if (!bytes) return { index_sha256: null, digest_skipped: "unreadable" };
  return { index_sha256: await sha256Hex(bytes) };
}

function storeEntry(
  input: PromptInput,
  present: boolean,
  body: string,
  value: unknown,
): FreezeEntry {
  const encoded = TEXT.encode(body);
  return {
    id: input.id,
    source: input.source,
    effects: [...input.effects],
    present,
    sha256: present ? sha256Sync(encoded) : "",
    bytes: present ? encoded.byteLength : 0,
    value,
  };
}

async function execGit(deps: Deps, ctx: Ctx, args: string[]): Promise<string | null> {
  const repoDir = deps.paths?.repoDir || ctx.paths?.repoDir || ctx.repoDir;
  try {
    const out = await deps.execFile("git", args, {
      cwd: repoDir,
      timeout: 5_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (out && typeof out.exitCode === "number" && out.exitCode !== 0) return null;
    return String(out?.stdout ?? "");
  } catch {
    return null;
  }
}

async function readResource(id: string, ctx: Ctx, deps: Deps): Promise<ResourceRead> {
  const repoDir = deps.paths?.repoDir || ctx.paths?.repoDir || ctx.repoDir;
  const configDir = deps.paths?.configSrc || ctx.paths?.configSrc || ctx.configSrc;
  if (id === "repo:ci-artifact") {
    return ctx.ciArtifactPath ? readFileResource(joinPath(repoDir, ctx.ciArtifactPath), deps) : EMPTY_RESOURCE;
  }
  const mapping: Record<string, { root: string; path: string; dir?: boolean }> = {
    "repo:.boop/review.yaml": { root: repoDir, path: ".boop/review.yaml" },
    "repo:AGENTS.md": { root: repoDir, path: "AGENTS.md" },
    "repo:SKILL.md": { root: repoDir, path: "SKILL.md" },
    "repo:.boop/skills": { root: repoDir, path: ".boop/skills", dir: true },
    "repo:.boop/setup.yaml": { root: repoDir, path: ".boop/setup.yaml" },
    "skill:SKILL.md": { root: configDir, path: "SKILL.md" },
    "skill:review/*.md": { root: configDir, path: "review", dir: true },
    "skill:review/_contract.md": { root: configDir, path: "review/_contract.md" },
    "skill:resources/persona.md": { root: configDir, path: "resources/persona.md" },
    "skill:agents.yaml": { root: configDir, path: "agents.yaml" },
    "skill:agents/ste-polisher.md": { root: configDir, path: "agents/ste-polisher.md" },
    "skill:agents/auto-fixer.md": { root: configDir, path: "agents/auto-fixer.md" },
    "skill:agents/retro.md": { root: configDir, path: "agents/retro.md" },
    "skill:rules/*.md": { root: configDir, path: "rules", dir: true },
  };
  const target = mapping[id];
  if (!target) return EMPTY_RESOURCE;
  const absolute = joinPath(target.root, target.path);
  return target.dir ? readDirResource(absolute, deps) : readFileResource(absolute, deps);
}

async function readFileResource(path: string, deps: Deps): Promise<ResourceRead> {
  const bytes = await readBytes(path, deps);
  if (!bytes) return EMPTY_RESOURCE;
  return {
    present: true,
    sha256: await sha256Hex(bytes),
    bytes: bytes.byteLength,
  };
}

async function readDirResource(path: string, deps: Deps): Promise<ResourceRead> {
  const dir = await readDirFiles(path, deps, 0);
  if (!dir || (dir.files.length === 0 && dir.unreadable.length === 0)) {
    return EMPTY_RESOURCE;
  }
  const body = canonicalJson({ files: dir.files, unreadable: dir.unreadable });
  return {
    present: true,
    sha256: await sha256Hex(TEXT.encode(body)),
    bytes: TEXT.encode(body).byteLength,
    ...(dir.files.length > 0 ? { files: dir.files } : {}),
    ...(dir.unreadable.length > 0 ? { unreadable: dir.unreadable } : {}),
  };
}

type DirRead = {
  files: { path: string; sha256: string; bytes: number }[];
  unreadable: string[];
};

async function readDirFiles(
  path: string,
  deps: Deps,
  depth: number,
): Promise<DirRead | null> {
  if (depth > 3 || typeof deps.fs.readdir !== "function") return null;
  let names: string[];
  try {
    names = await deps.fs.readdir(path);
  } catch {
    return null;
  }
  const files: { path: string; sha256: string; bytes: number }[] = [];
  const unreadable: string[] = [];
  for (const name of [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const child = joinPath(path, name);
    const file = await readBytes(child, deps);
    if (file) {
      files.push({ path: name, sha256: await sha256Hex(file), bytes: file.byteLength });
      continue;
    }
    const nested = await readDirFiles(child, deps, depth + 1);
    if (!nested) {
      // A child that is neither a readable file nor a readable directory
      // must be recorded. Omitting it would let the manifest hash a
      // partial file list and still read as complete.
      unreadable.push(name);
      continue;
    }
    for (const entry of nested.files) {
      files.push({ path: `${name}/${entry.path}`, sha256: entry.sha256, bytes: entry.bytes });
    }
    for (const entry of nested.unreadable) {
      unreadable.push(`${name}/${entry}`);
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  unreadable.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { files, unreadable };
}

async function readBytes(path: string, deps: Deps): Promise<Uint8Array | null> {
  try {
    const body = await deps.fs.readFile(path);
    if (typeof body === "string") return TEXT.encode(body);
    return new Uint8Array(body);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function freezeRun(ctx: Ctx): FreezeRun {
  return {
    job: ctx.jobName ?? null,
    tenant: null,
    owner: ctx.prOwner,
    repo: ctx.prRepo,
    pr_number: ctx.prNumber,
    head_sha: ctx.prHeadSha,
    base_ref: ctx.prBaseRef,
    review_number: ctx.reviewNumber,
    previous_head_sha: ctx.previousHeadSha ?? null,
    diff_range: ctx.scope?.range ?? ctx.diffRange ?? null,
    changed_files: [...(ctx.scope?.changedFiles ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

function digestManifest<T>(manifest: T): BuiltManifest<T> {
  const bytes = TEXT.encode(canonicalJson(manifest));
  return { manifest, bytes, digest: sha256Sync(bytes) };
}

/**
 * attemptDigest is the stable content address an immutable review attempt
 * binds. It is the manifest's digest with the capture timestamp removed:
 * `captured_at` describes when a pod happened to look, not what the
 * attempt is allowed to resume. Two pods that capture the same frozen
 * inputs at different times therefore produce the same attempt digest.
 */
export function attemptDigest(manifest: { captured_at?: string }): string {
  const copy: Record<string, unknown> = { ...manifest };
  delete copy.captured_at;
  // Execution-local measurements are not inputs. The tokenade index
  // records how long its build took; a restarted pod rebuilds the same
  // index in a different number of milliseconds, and that must not read
  // as a changed input. Normalize the entry's value and re-digest it.
  if (Array.isArray(copy.entries)) {
    copy.entries = copy.entries.map((entry) => {
      if (!entry || typeof entry !== "object" || !("value" in entry)) return entry;
      const record = entry as Record<string, unknown>;
      const stable = stableAttemptValue(record.value);
      if (stable === record.value) return entry;
      const encoded = TEXT.encode(canonicalJson(stable ?? null));
      return {
        ...record,
        value: stable,
        sha256: sha256Sync(encoded),
        bytes: encoded.byteLength,
      };
    });
  }
  return sha256Sync(TEXT.encode(canonicalJson(copy)));
}

// Fields that measure an execution rather than describe an input.
const ATTEMPT_VOLATILE_FIELDS = new Set(["indexMs"]);

function stableAttemptValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => stableAttemptValue(item));
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      if (ATTEMPT_VOLATILE_FIELDS.has(key)) continue;
      out[key] = stableAttemptValue(source[key]);
    }
    return out;
  }
  return value;
}

/**
 * configurationManifestDigest is the attempt's stable configuration
 * address. It covers the resolved configuration only: the run coordinates
 * (notably the diff range, which is resolved after the first stage) are
 * input, not configuration, so they must not make the same configuration
 * hash differently before and after the freeze boundary.
 */
export function configurationManifestDigest(
  manifest: Pick<ConfigurationManifest, "configuration">,
): string {
  return sha256Sync(TEXT.encode(canonicalJson({ configuration: manifest.configuration })));
}

function sha256Sync(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function envOf(deps: Deps): Record<string, string | undefined> {
  return deps.env as unknown as Record<string, string | undefined>;
}

function expandEnvIds(id: string, env: Record<string, string | undefined>): string[] {
  const keys = Object.keys(env);
  if (!id.includes("<") && !id.includes("*")) return [id];
  const escaped = id.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const pattern = replaceAnglePlaceholders(escaped).replace(/\*/g, ".*");
  const re = new RegExp(`^${pattern}$`);
  const matched = keys.filter((key) => re.test(key)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return matched;
}

/**
 * replaceAnglePlaceholders is the linear equivalent of the regex
 * `/<[^>]+>/g` (replace each match with `.+`): one left-to-right pass,
 * so a long run without a `>` cannot backtrack from every position in
 * it. `<>` has no character between the brackets, so it is not a
 * placeholder; the regex retried at the `>` and kept scanning, and so
 * does this.
 */
function replaceAnglePlaceholders(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("<", i);
    if (open < 0) break;
    const close = text.indexOf(">", open + 1);
    if (close < 0) break;
    if (close === open + 1) {
      out += text.slice(i, open + 1);
      i = open + 1;
      continue;
    }
    out += text.slice(i, open) + ".+";
    i = close + 1;
  }
  return out + text.slice(i);
}

function providerRouting(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(env).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (key.startsWith("BOOP_OPENROUTER_PROVIDER_") && env[key] !== undefined) {
      out[key] = env[key] as string;
    }
  }
  return out;
}

function decisionSwitches(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(env).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!key.startsWith("BOOP_DECISION_")) continue;
    if (key === "BOOP_DECISION_MODEL" || key === "BOOP_DECISION_MIN_CONFIDENCE") continue;
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function joinPath(root: string, path: string): string {
  if (path.startsWith("/")) return path;
  // The lookbehind keeps the trailing-slash run to one attempt: without
  // it a long run with no match backtracks from every position in it.
  return `${root.replace(/(?<!\/)\/+$/, "")}/${path}`;
}
