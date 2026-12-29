// BOOP-1002: the prompt-input inventory and the freeze contract.
//
// A review's prompt, model choice, decision thresholds, and wall-clock
// budget are decided by inputs that live in four places: the Job
// environment, the tenant's feature flags, the repository at the PR
// head, and the runner-config mount. ADR-WORKFLOW-B-01 §6 identifies
// an unrecorded input as the blocker for attributable re-reviews:
// two runs over the same SHA can differ because one of those inputs
// moved, and nothing in the run says so.
//
// This module is the owned inventory. `prompt_inputs.test.ts` makes it
// executable in three directions:
//
//   1. Every environment read in the runner's source is classified
//      here, as a review input or as deliberately not one. A new
//      BOOP_* read that is not classified fails the suite. The scan
//      recognizes direct property reads and literal bracket keys;
//      computed-key reads are enumerated in `COMPUTED_ENV_ACCESS` and
//      fail the suite when one is not listed or its names are not
//      covered by the inventory.
//   2. Every feature flag the runner consumes is listed, and the list
//      is checked against `RUNNER_FEATURE_FLAG_KEYS`.
//   3. Every sub-stage after the freeze point (`scope`) declares the
//      inputs it may read. Its implementation is scanned for direct
//      environment reads and for calls to the helpers named in
//      `STAGE_ENV_READERS` / `STAGE_RESOURCE_READERS`; an input outside
//      the stage's manifest fails the suite. The scan does not follow a
//      helper's body, so a new reader must be added to those maps.
//
// "Frozen" means the value is captured before the review sub-workflow
// reaches `scope` (loadConfig, the handshake, or the fetch stage) and
// is threaded through `Ctx`/`State` afterwards. An input marked
// `frozen: false` is read live after the freeze; each one is a known
// gap in `KNOWN_GAPS`, with an owner. The inventory does not pretend
// those reads are attributable yet — it names them.

import { RUNNER_FEATURE_FLAG_KEYS } from "./flags.ts";

export type PromptInputSource =
  | "env"
  | "flag"
  | "repo-config"
  | "skill-resource"
  | "store";

export type PromptEffect = "prompt" | "model" | "decision" | "budget";

export type PromptInput = {
  /** The env name, `flag:<key>`, or a stable resource id. */
  id: string;
  source: PromptInputSource;
  effects: readonly PromptEffect[];
  /** Captured before the freeze and threaded through Ctx/State. */
  frozen: boolean;
  /** What reads it, in runner terms. */
  reader: string;
  /** How it reaches the prompt, model, decision, or budget. */
  effect: string;
};

/** The sub-stage after which prompt-feeding data is frozen. */
export const FREEZE_STAGE_ID = "scope";

/**
 * A computed-key environment access (`process.env[name]`,
 * `env[envModelKey(role)]`). The global scan cannot turn the expression
 * into a variable name, so these are enumerated here instead. The
 * contract test fails when a computed read is not listed, or when a
 * listed count no longer matches the source.
 */
export type ComputedEnvAccess = {
  /** Path relative to apps/runner/src. */
  file: string;
  /** The source expression between the brackets. */
  expression: string;
  /** How many read occurrences the source has. */
  count: number;
  /**
   * Whether the names this expression can produce are review inputs.
   * A prompt access must name PROMPT_INPUTS ids; a non-prompt access
   * must name NON_PROMPT_ENV ids.
   */
  kind: "prompt" | "not-prompt";
  /** The inventory ids or non-prompt families that cover the names. */
  covers: readonly string[];
  /** Why it cannot affect a review prompt, or which family covers it. */
  reason: string;
};

const BASE_COMPUTED_ENV_ACCESS: readonly ComputedEnvAccess[] = [
  {
    file: "bench-adapter.ts",
    expression: "name",
    count: 2,
    kind: "not-prompt",
    covers: ["RB_*", "OPENROUTER_API_KEY"],
    reason:
      "The bench harness reads the RB_* contract variables and the OpenRouter credential; none is a product review input.",
  },
  {
    file: "lib/agents_config.ts",
    expression: "envModelKey(role)",
    count: 1,
    kind: "prompt",
    covers: ["BOOP_AGENT_<ROLE>_MODEL"],
    reason:
      "Reads BOOP_AGENT_<ROLE>_MODEL, covered by the BOOP_AGENT_* inventory family.",
  },
  {
    file: "lib/agents_config.ts",
    expression: "envTempKey(role)",
    count: 1,
    kind: "prompt",
    covers: ["BOOP_AGENT_<ROLE>_TEMPERATURE"],
    reason:
      "Reads BOOP_AGENT_<ROLE>_TEMPERATURE, covered by the BOOP_AGENT_* inventory family.",
  },
  {
    file: "lib/agents_config.ts",
    expression: "envExpertModelKey(name)",
    count: 1,
    kind: "prompt",
    covers: ["BOOP_AGENT_EXPERT_<NAME>_MODEL"],
    reason:
      "Reads BOOP_AGENT_EXPERT_<NAME>_MODEL, covered by the BOOP_AGENT_* inventory family.",
  },
  {
    file: "lib/agents_config.ts",
    expression: "envExpertTempKey(name)",
    count: 1,
    kind: "prompt",
    covers: ["BOOP_AGENT_EXPERT_<NAME>_TEMPERATURE"],
    reason:
      "Reads BOOP_AGENT_EXPERT_<NAME>_TEMPERATURE, covered by the BOOP_AGENT_* inventory family.",
  },
  {
    file: "lib/cache-prep.ts",
    expression: "name",
    count: 1,
    kind: "not-prompt",
    covers: [
      "GOCACHE",
      "GOPATH",
      "CARGO_HOME",
      "PIP_CACHE_HOME",
      "npm_config_cache",
    ],
    reason: "Toolchain cache-directory names; not a review input.",
  },
  {
    file: "lib/config.ts",
    expression: "name",
    count: 1,
    kind: "prompt",
    covers: ["PR_OWNER", "PR_REPO", "PR_NUMBER", "PR_HEAD_SHA", "PR_BASE_REF"],
    reason: "The required-env loop reads the PR coordinates, all prompt inputs.",
  },
  {
    file: "lib/decisions/policy.ts",
    expression: "decisionEnvKey(name)",
    count: 1,
    kind: "prompt",
    covers: ["BOOP_DECISION_<NAME>"],
    reason:
      "Reads BOOP_DECISION_<NAME>, covered by the BOOP_DECISION_<NAME> inventory entry.",
  },
  {
    file: "lib/llm/provider.ts",
    expression: "varName",
    count: 1,
    kind: "not-prompt",
    covers: ["OPENROUTER_API_KEY", "OPENCODE_API_KEY", "BOOP_LLM_API_KEY"],
    reason: "Provider credential lookup; not a review input.",
  },
  {
    file: "lib/opencode/global-dirs.ts",
    expression: "name",
    count: 1,
    kind: "not-prompt",
    covers: ["XDG_*"],
    reason: "XDG/OpenCode host directory defaults; not a review input.",
  },
  {
    file: "lib/tokenade_cli.ts",
    expression: "name",
    count: 1,
    kind: "not-prompt",
    covers: ["TOKENADE_*"],
    reason: "The child-process env allowlist (TOKENADE_* paths); not a review input.",
  },
  {
    file: "lib/tools.ts",
    expression: "name",
    count: 1,
    kind: "not-prompt",
    covers: [
      "GOCACHE",
      "GOPATH",
      "CARGO_HOME",
      "PIP_CACHE_HOME",
      "npm_config_cache",
      "JAVA_HOME",
    ],
    reason: "The toolchain cache env allowlist; not a review input.",
  },
];

const env = (
  id: string,
  effects: readonly PromptEffect[],
  frozen: boolean,
  reader: string,
  effect: string,
): PromptInput => ({ id, source: "env", effects, frozen, reader, effect });

const flag = (
  id: string,
  effects: readonly PromptEffect[],
  effect: string,
): PromptInput => ({
  id: `flag:${id}`,
  source: "flag",
  effects,
  frozen: true,
  reader: "loadConfig → parseFeatureFlags → ctx.featureFlags",
  effect,
});

const resource = (
  id: string,
  source: Exclude<PromptInputSource, "env" | "flag">,
  frozen: boolean,
  reader: string,
  effect: string,
): PromptInput => ({ id, source, effects: ["prompt"], frozen, reader, effect });

export const PROMPT_INPUTS: readonly PromptInput[] = [
  // --- PR coordinates and narrative -------------------------------------
  env("PR_OWNER", ["prompt"], true, "loadConfig", "PR context block"),
  env("PR_REPO", ["prompt"], true, "loadConfig", "PR context block"),
  env("PR_NUMBER", ["prompt"], true, "loadConfig", "PR context block"),
  env("PR_HEAD_SHA", ["prompt"], true, "loadConfig", "PR context + diff range"),
  env("PR_BASE_REF", ["prompt"], true, "loadConfig", "PR context + diff range"),
  env("PR_PREVIOUS_HEAD_SHA", ["prompt"], true, "loadConfig", "re-review delta hint"),
  env("PR_TITLE", ["prompt"], true, "loadConfig", "PR context, walkthrough, classifier, and narrative"),
  env("PR_BODY", ["prompt"], true, "loadConfig", "PR narrative + intent signal"),
  env("BOOP_STACK_PLAN_JSON", ["prompt"], true, "loadConfig", "stacked PR chain and bottom PR intent"),
  env("BOOP_STACK_ANCESTOR_DELTA_JSON", ["prompt"], true, "loadConfig", "moved ancestor before->after delta context"),
  env("BOOP_PARENT_RUN_ID", ["prompt"], true, "loadConfig", "PRIOR_RUN_CONTEXT block"),
  env("BOOP_REVIEW_NUMBER", ["prompt"], true, "loadConfig", "re-review header"),
  env("BOOP_PR_META_DIR", ["prompt"], true, "loadConfig", "local PR narrative source"),

  // --- Tenant prompt documents -----------------------------------------
  env("BOOP_PERSONA_JSON", ["prompt"], true, "loadConfig → ctx.personaJson", "narrator persona"),
  env("BOOP_PERSONA_ADDENDUM_JSON", ["prompt"], true, "loadConfig", "persona addendum"),
  env("BOOP_PERSONA_SLUG", ["prompt"], true, "loadConfig", "persona identity"),
  env("BOOP_SKILLS_JSON", ["prompt"], true, "loadConfig", "dispatch menu + panel"),
  env("BOOP_SKILL_QUOTA", ["prompt"], true, "loadConfig", "dispatch ceiling"),
  env("BOOP_SKILLS_TIER_MIN", ["prompt"], true, "loadConfig", "tenant tier gate"),
  env("BOOP_PACKET_SET_JSON", ["prompt"], true, "loadConfig", "bundle menu + packet set"),
  env("BOOP_DEFAULT_SKILL_SET_JSON", ["prompt"], true, "loadConfig", "default skill set"),
  env("BOOP_CUSTOM_SKILLS_JSON", ["prompt"], true, "loadConfig", "custom lens panel"),
  env("BOOP_PR_TYPE_EXPERTS_JSON", ["prompt"], true, "loadConfig", "per-type classifier panel"),
  env("BOOP_MODELS_JSON", ["model", "prompt"], true, "loadConfig", "per-lens model/temperature"),

  // --- Model choice -----------------------------------------------------
  env("OPENROUTER_MODEL", ["model"], true, "loadConfig → ctx.openrouterModel", "run model"),
  env("BOOP_DECISION_MODEL", ["model", "decision"], true, "loadConfig", "Jev model pin"),
  env("BOOP_LLM_PROVIDER", ["model"], false, "llm/provider.ts", "provider selection"),
  env("BOOP_LLM_BASE_URL", ["model"], true, "llm/profile.ts at handshake", "provider base URL"),
  env("BOOP_LLM_PROTOCOL", ["model"], true, "llm/profile.ts at handshake", "provider protocol"),
  env("BOOP_PROVIDER_CONFIG_PATH", ["model"], false, "llm/profile.ts + apiKeyGate", "tenant provider profile"),
  env("BOOP_PROVIDER_KEY_PATH", ["model"], true, "llm/profile.ts at handshake", "tenant provider key"),
  env("BOOP_AGENT_<ROLE>_MODEL", ["model"], true, "loadConfig → loadAgentSettings", "per-role model"),
  env("BOOP_AGENT_<ROLE>_TEMPERATURE", ["model"], true, "loadConfig → loadAgentSettings", "per-role temperature"),
  env("BOOP_AGENT_EXPERT_<NAME>_MODEL", ["model"], true, "loadConfig → loadAgentSettings", "per-expert model"),
  env("BOOP_AGENT_EXPERT_<NAME>_TEMPERATURE", ["model"], true, "loadConfig → loadAgentSettings", "per-expert temperature"),
  env("BOOP_MODEL_ROUTING_JSON", ["model"], true, "fetch stage", "diff-size model bands"),
  env("BOOP_OPENROUTER_MODEL_FALLBACKS", ["model"], false, "llm/call.ts", "fallback model chain"),
  env("BOOP_OPENROUTER_PROVIDER_*", ["model"], false, "llm/call.ts", "provider routing preferences"),
  env("BOOP_OPENROUTER_RETRY_WINDOW_MS", ["budget"], true, "loadConfig", "retry wall clock"),
  env("BOOP_MAX_OUTPUT_TOKENS", ["budget", "prompt"], true, "loadConfig", "per-call output cap"),
  env("BOOP_STEP_CAP", ["budget"], true, "loadConfig", "agent-loop step cap"),

  // --- Decisions --------------------------------------------------------
  env("BOOP_DECISIONS_ENABLED", ["decision"], false, "decisions/policy.ts", "module brake"),
  env("BOOP_DECISION_<NAME>", ["decision"], false, "decisions/policy.ts", "per-decision switch"),
  env("BOOP_DECISION_MIN_CONFIDENCE", ["decision"], false, "decisions/policy.ts", "global threshold"),
  env("BOOP_VALIDATE_ENABLED", ["decision", "prompt"], true, "loadConfig", "validator pass"),
  env("BOOP_META_REVIEW_PASSES", ["decision", "budget"], true, "loadConfig", "challenge/refine cap"),
  env("BOOP_ADVERSARY_ENABLED", ["decision", "prompt"], false, "adversary.ts", "second-opinion pass"),
  env("BOOP_CHECKPOINT_ENABLED", ["prompt", "decision"], false, "checkpoint.ts", "re-review narrowing"),

  // --- Budget -----------------------------------------------------------
  env("BOOP_JOB_DEADLINE_SECS", ["budget"], true, "loadConfig → computeRunBudget", "run wall clock"),
  env("BOOP_RUNNER_CALL_TIMEOUT_MS", ["budget"], true, "loadConfig", "per-call ceiling"),
  env("BOOP_EXPERT_TIMEOUT_MS", ["budget"], true, "loadConfig", "expert call ceiling"),
  env("BOOP_EXPERT_CONCURRENCY", ["budget"], true, "loadConfig", "experts in flight per dispatch"),
  env("BOOP_WALKTHROUGH_TIMEOUT_MS", ["budget"], true, "loadConfig", "walkthrough ceiling"),
  env("BOOP_CHUNK_TIME_BUDGET_MS", ["budget", "prompt"], false, "chunking.ts", "chunked dispatch budget"),
  env("BOOP_CHUNK_MAX_FILES", ["budget", "prompt"], false, "chunking.ts", "files per chunk"),
  env("BOOP_CHUNK_MAX_LINES", ["budget", "prompt"], false, "chunking.ts", "changed lines per chunk"),
  env("BOOP_CHUNK_MAX_CHUNKS", ["budget", "prompt"], false, "chunking.ts", "chunks per run"),
  env("BOOP_AUTOFIX_DEADLINE_MS", ["budget", "prompt"], true, "loadConfig", "fixer slice"),
  env("BOOP_AUTOFIX_MAX_ITERATIONS", ["budget", "prompt"], true, "loadConfig", "fixer iterations"),
  env("BOOP_AUTOFIX_MAX_FILES", ["budget", "prompt"], true, "loadConfig", "fixer diff bounds"),
  env("BOOP_AUTOFIX_MAX_LINES", ["budget", "prompt"], true, "loadConfig", "fixer diff bounds"),
  env("BOOP_STE_LINT_ENABLED", ["budget", "prompt"], true, "loadConfig", "STE polisher loop"),
  env("BOOP_STE_MAX_DRIFT", ["prompt"], true, "loadConfig", "STE drift threshold"),
  env("BOOP_STE_MAX_ITERATIONS", ["budget", "prompt"], true, "loadConfig", "STE iteration cap"),
  env("BOOP_BENCH_WALL_CLOCK_MS", ["budget"], true, "bench-adapter.ts", "bench run budget"),
  env("BOOP_BENCH_EMISSION", ["prompt"], true, "loadConfig", "bench emission profile"),

  // --- Prompt shape and selection --------------------------------------
  env("BOOP_TOOLS_ENABLED", ["prompt"], true, "loadConfig", "tool-using prompt variant"),
  env("BOOP_SKIP_SKILL", ["prompt"], true, "loadConfig", "minimal-prompt smoke mode"),
  env("BOOP_REVIEW_MAX_DEPTH", ["prompt", "budget"], true, "loadConfig", "review depth cap"),
  env("BOOP_REVIEW_INCLUDE", ["prompt"], false, "selection_rules.ts", "run-level include override"),
  env("BOOP_REVIEW_EXCLUDE", ["prompt"], false, "selection_rules.ts", "run-level exclude override"),
  env("BOOP_SELECT_MAX_LINES", ["prompt"], false, "selection_rules.ts", "per-file size gate"),
  env("BOOP_CI_ARTIFACT_PATH", ["prompt"], true, "loadConfig", "CI artifact source path"),
  env("BOOP_LEARNINGS_FILE", ["prompt"], true, "loadConfig", "learnings document path"),

  // --- Feature flags (the receiver resolves, the runner reads) ----------
  env("BOOP_FEATURE_FLAGS_JSON", ["prompt", "model", "decision", "budget"], true, "loadConfig → parseFeatureFlags", "tenant flag set"),
  ...RUNNER_FEATURE_FLAG_KEYS.map((key) =>
    flag(
      key,
      key === "diff_size_routing"
        ? ["model", "prompt"]
        : key === "auto_fix" || key === "chunking" || key === "review_depth"
          ? ["prompt", "budget"]
          : ["prompt"],
      `gates the ${key} behavior`,
    ),
  ),

  // --- Repository configuration (pinned by the PR head clone) -----------
  resource("repo:.boop/review.yaml", "repo-config", true, "selection_rules.ts", "selection include/exclude"),
  resource("repo:AGENTS.md", "repo-config", true, "repo_context.ts", "repository conventions block"),
  resource("repo:SKILL.md", "repo-config", true, "repo_context.ts", "nested repository skill block"),
  resource("repo:.boop/skills", "repo-config", true, "repo_context.ts", "repository skill directory"),
  resource("repo:ci-artifact", "repo-config", true, "ci_artifact.ts", "CI artifact block"),
  resource("repo:.boop/setup.yaml", "repo-config", true, "setup.ts", "setup manifest / available tests"),

  // --- Runtime-mounted skill resources (ConfigMap) ----------------------
  resource("skill:SKILL.md", "skill-resource", false, "openrouter/prompt.ts", "narrator orchestrator prompt"),
  resource("skill:review/*.md", "skill-resource", false, "experts.ts", "expert lens prompts"),
  resource("skill:review/_contract.md", "skill-resource", false, "experts.ts", "shared expert contract"),
  resource("skill:resources/persona.md", "skill-resource", false, "openrouter/prompt.ts", "default persona"),
  resource("skill:agents.yaml", "skill-resource", false, "agents_config.ts", "per-role model/temperature"),
  resource("skill:agents/ste-polisher.md", "skill-resource", false, "ste-lint-runner.ts", "STE polisher system prompt"),
  resource("skill:agents/auto-fixer.md", "skill-resource", false, "autofix.ts", "fixer system prompt"),
  resource("skill:agents/retro.md", "skill-resource", false, "retro/run.ts", "retrospective rubric"),
  resource("skill:rules/*.md", "skill-resource", false, "rules/rules.ts", "per-language rule checklists"),

  // --- Durable stores read after the freeze -----------------------------
  resource("pr:narrative", "store", false, "pr_narrative.ts", "grounding narrative"),
  resource("store:pr-summary", "store", false, "pr_narrative.ts", "receiver PR summary"),
  resource("store:prior-findings", "store", false, "prior_findings.ts", "prior findings / adjudications"),
  resource("store:mined-rules", "store", false, "mined_rules.ts", "approved mined rules"),
  resource("store:risk-areas", "store", false, "risk_areas.ts", "overlapping risk areas"),
  resource("store:provenance", "store", false, "relevance_provenance.ts", "accepted/rejected provenance"),
  resource("learnings:document", "store", false, "learnings.ts", "rolling repo learnings"),
  resource("index:tokenade", "store", true, "tokenade_index.ts", "structural index built at fetch"),
  resource("git:history", "store", true, "cochange.ts", "co-change edges from the clone"),
  resource("git:base-tree", "store", true, "preexisting.ts", "base-commit file content"),
  resource("github:linked-issue", "store", true, "context_gathering.ts", "linked GitHub issue text frozen for ticket-completion evaluation"),
];

/** Every env id in the inventory, used as the cover set for the freeze read. */
const PROMPT_ENV_IDS: readonly string[] = PROMPT_INPUTS
  .filter((input) => input.source === "env")
  .map((input) => input.id);

/**
 * The full computed-read enumeration. The base entries are the access
 * sites that predate the freeze recording; the freeze entries are #1003's
 * manifest readers. `readEnvEntry` takes an id from the inventory, and the
 * configuration manifest scans the two dynamic families by prefix.
 */
export const COMPUTED_ENV_ACCESS: readonly ComputedEnvAccess[] = [
  ...BASE_COMPUTED_ENV_ACCESS,
  {
    file: "lib/freeze.ts",
    expression: "id",
    count: 1,
    kind: "prompt",
    covers: PROMPT_ENV_IDS,
    reason:
      "The input manifest reads the value of each inventory env id it records; every id comes from PROMPT_INPUTS, including the BOOP_AGENT_* and BOOP_OPENROUTER_PROVIDER_* families.",
  },
  {
    file: "lib/freeze.ts",
    expression: "key",
    count: 3,
    kind: "prompt",
    covers: ["BOOP_OPENROUTER_PROVIDER_*", "BOOP_DECISION_<NAME>"],
    reason:
      "The configuration manifest's prefix scans read the provider routing preferences and the per-decision switches; both families are prompt inputs.",
  },
];

/**
 * Env names read through a table or a dynamic key, so the literal
 * `env.NAME` scan cannot see them. Each one is still an inventory
 * input, and the stage reader mapping names it.
 */
export const INDIRECT_ENV_READS: readonly string[] = [
  "BOOP_CHUNK_MAX_FILES",
  "BOOP_CHUNK_MAX_LINES",
  "BOOP_CHUNK_MAX_CHUNKS",
];

/** Inputs that are read but cannot change a review prompt. */
export type NonPromptEnv =
  | { ids: readonly string[]; reason: string; computedOnly?: boolean }
  | { prefix: string; reason: string; computedOnly?: boolean };

export const NON_PROMPT_ENV: readonly NonPromptEnv[] = [
  {
    ids: [
      "BOOP_BOT_LOGIN",
      "BOOP_JOB_NAME",
      "BOOP_REACTION_COMMENT_ID",
      "BOOP_REVIEW_ID",
      "BOOP_RUN_URL",
      "BOOP_PR_URL",
      "BOOP_SENDER_LOGIN",
      "BOOP_STATUS_COMMENT_ID",
      "BOOP_STREAMS_DIR",
      "BOOP_DISPATCH_SNAPSHOT_PATH",
      "BOOP_DEBUG",
      "BOOP_CACHE_CAP_MB",
      "BOOP_CONFIG_DIR",
      "BOOP_CONFIG_SRC",
      "BOOP_GITHUB_TOKEN_PATH",
      "BOOP_PROFILE",
      "BOOP_RUNNER_PROFILE",
      "BOOP_WORKFLOW_NAME",
      "BOOP_TICKET_ID",
      "BOOP_TICKET_BODY_DIGEST",
      "BOOP_TICKET_THEME_ID",
      "BOOP_GOAL_ID",
      "BOOP_THEMES_JSON",
      "BOOP_PLAN_ITEMS_JSON",
      "BOOP_PLAN_DISPATCH_DOWNSTREAM",
      "BOOP_CODING_PLAN_ITEM_JSON",
      "BOOP_FOREMAN_SLICE_JSON",
    "BOOP_LEARNING_CONTEXT_JSON",
      "BOOP_CODING_TEST_COMMAND",
      "BOOP_DEFAULT_BRANCH",
      "BOOP_PROTECTED_BRANCHES",
      "BOOP_ISSUE_NUMBER",
      "BOOP_ISSUE_TITLE",
      "BOOP_ISSUE_BODY",
      "BOOP_ISSUE_LABELS",
      "BOOP_ISSUE_URL",
      "BOOP_REPO_OWNER",
      "BOOP_REPO_NAME",
      "BOOP_REPO_REF",
      "BOOP_REPO_SHA",
      "BOOP_INIT_MODE",
      "BOOP_INSTALLATION_TOKEN",
      "BOOP_LOCAL_INSTALLATION_TOKEN",
      "BOOP_LOCAL_REVIEW",
      "BOOP_OPENROUTER_API_KEY_PATH",
      "BOOP_REPO_DIR",
      "BOOP_REPO_MOUNT_PATH",
      "BOOP_RETRIGGER_SCOPE",
      "BOOP_RETRIGGER_STAGE",
      "BOOP_STACK_VECTOR_JSON",
      "BOOP_TENANT_ID",
      "BOOP_TENANT_REPO",
      // BOOP-551: the shared git cache the review borrows objects
      // from and the directory its structural index lives in. Both
      // are paths: they locate a mount, they cannot change what the
      // reviewer is asked.
      "BOOP_TENANT_CACHE_DIR",
      "BOOP_TOKENADE_DIR",
      "BOOP_VERIFICATION_SCRATCH_DIR",
      "BOOP_WORKDIR",
      // BOOP-533: the definition's content address and mount path are
      // read at boot to select the stage list. Neither is a prompt
      // input: the digest pins bytes, the path locates the mount.
      "BOOP_WORKFLOW_DEFINITION_PATH",
      "BOOP_WORKFLOW_DIGEST",
      // Wave 1a: image-baked build stamp; logged at boot, never a
      // prompt input.
      "BOOP_VERSION",
      "BOOP_COMMIT",
      "BOOP_BENCH_KEY_PATH",
      // BOOP-1380: where the bench run writes its cost accounting. A
      // directory name, like the other bench plumbing: it cannot change
      // a review prompt.
      "BOOP_BENCH_USAGE_DIR",
      // The retired App-identity names: nothing reads them for
      // behaviour; the bench adapter scrubs them from the env it
      // hands the child runner, so they must stay classified.
      "GITHUB_APP_ID",
      "GITHUB_APP_INSTALLATION_ID",
      "BOOP_GITHUB_APP_PRIVATE_KEY_PATH",
      "OPENROUTER_API_KEY",
      "OPENROUTER_APP_CATEGORIES",
      "OPENROUTER_APP_TITLE",
      "OPENROUTER_HTTP_REFERER",
    ],
    reason:
      "Credentials, status/telemetry ids, filesystem locations, retro/init/bench plumbing. None can change a review prompt, model choice, decision threshold, or review budget.",
  },
  {
    ids: ["OPENCODE_API_KEY", "BOOP_LLM_API_KEY"],
    computedOnly: true,
    reason: "Provider credentials read through credentialEnvName; not review inputs.",
  },
  {
    ids: [
      "BOOP_OFFLINE",
      "BOOP_API_URL",
      "BOOP_SESSION_FILE",
      "BOOP_USE_KEYCHAIN",
      "BOOP_RULES_DIR",
      "BOOP_LOCAL_LEARNINGS_JSON",
      "BOOP_LOCAL_MINED_RULES_JSON",
    ],
    reason:
      "Unified boop CLI configuration, session/transport plumbing, and local preload envelopes for hosted review context.",
  },
  {
    ids: [
      "GOCACHE",
      "GOPATH",
      "CARGO_HOME",
      "PIP_CACHE_HOME",
      "npm_config_cache",
      "JAVA_HOME",
    ],
    computedOnly: true,
    reason: "Toolchain cache paths read through a computed allowlist; not review inputs.",
  },
  {
    prefix: "RB_",
    computedOnly: true,
    reason: "Bench contract coordinates read through requireEnv; not review inputs.",
  },
  {
    prefix: "XDG_",
    computedOnly: true,
    reason: "OpenCode host directory defaults read through a computed key; not review inputs.",
  },
  {
    prefix: "TOKENADE_",
    computedOnly: true,
    reason: "Tokenade child-process paths read through a computed allowlist; not review inputs.",
  },
  { prefix: "BOOP_DASHBOARD_", reason: "Dashboard telemetry endpoint and token." },
  { prefix: "BOOP_OPENCODE_", reason: "Embedded OpenCode host storage locations." },
  { prefix: "BOOP_RETRO_", reason: "Retrospective mode coordinates; not the review pipeline." },
];

/**
 * The model inputs the LLM adapter reads at call time, whoever the
 * caller is. A stage that makes a model call inherits them.
 */
const MODEL_CALL_INPUTS = [
  "BOOP_OPENROUTER_MODEL_FALLBACKS",
  "BOOP_OPENROUTER_PROVIDER_*",
] as const;

/**
 * Helpers that read the environment at stage time. A stage body that
 * calls one of these inherits its env inputs. A new helper that
 * receives `deps.env` from a stage body must be added here, or the
 * contract test fails with the helper's name. A helper that reads
 * `process.env` without receiving it from the stage is not visible to
 * the stage scan. Without a reader entry the read is not required in
 * the stage's manifest. It does not escape the gap assertion when the
 * input is marked live: every `PROMPT_INPUTS` entry with `frozen:
 * false` needs a `KNOWN_GAPS` entry. Mark an input live when a helper
 * reads it after the freeze.
 */
export const STAGE_ENV_READERS: Readonly<Record<string, readonly string[]>> = {
  authorOrAmendLocalNarrative: MODEL_CALL_INPUTS,
  runObligationsPass: MODEL_CALL_INPUTS,
  runAdversary: MODEL_CALL_INPUTS,
  runTrapsPass: MODEL_CALL_INPUTS,
  dispatchChunked: MODEL_CALL_INPUTS,
  prepareNarrateReview: MODEL_CALL_INPUTS,
  produceNarrateReview: MODEL_CALL_INPUTS,
  runSteLintFn: MODEL_CALL_INPUTS,
  runAutoFixFn: MODEL_CALL_INPUTS,
  checkpointEnabled: ["BOOP_CHECKPOINT_ENABLED"],
  defaultRunContractSurvey: MODEL_CALL_INPUTS,
  defaultRunBundleAssignment: [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
  ],
  skillDispatchSubStage: [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
    "BOOP_CHUNK_MAX_FILES",
    "BOOP_CHUNK_MAX_LINES",
    "BOOP_CHUNK_MAX_CHUNKS",
    "BOOP_CHUNK_TIME_BUDGET_MS",
    "BOOP_SKILLS_JSON",
    "BOOP_CUSTOM_SKILLS_JSON",
    "BOOP_DEFAULT_SKILL_SET_JSON",
    ...MODEL_CALL_INPUTS,
  ],
  packetDispatchSubStage: [...MODEL_CALL_INPUTS],
  orchestratorSubStage: [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
    ...MODEL_CALL_INPUTS,
  ],
  runSelection: [
    "BOOP_REVIEW_INCLUDE",
    "BOOP_REVIEW_EXCLUDE",
    "BOOP_SELECT_MAX_LINES",
  ],
  chunkOptionsFromEnv: [
    "BOOP_CHUNK_MAX_FILES",
    "BOOP_CHUNK_MAX_LINES",
    "BOOP_CHUNK_MAX_CHUNKS",
  ],
  chunkTimeBudgetMs: ["BOOP_CHUNK_TIME_BUDGET_MS"],
  isDecisionEnabled: [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
  ],
  applyDispatchDecisions: [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
  ],
  adversaryEnabled: [
    "BOOP_ADVERSARY_ENABLED",
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
  ],
  adversaryThreshold: [
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
  ],
  stePolisherAttemptMs: [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
  ],
  stePolisherFinalGateMs: [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
  ],
  escalateFindingsWithDecision: [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
  ],
  runLegacyMetaReview: [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
    ...MODEL_CALL_INPUTS,
  ],
  runMinedRulesMiner: [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
    ...MODEL_CALL_INPUTS,
  ],
};

/**
 * Helpers that read a prompt-feeding resource at stage time. The stage
 * manifest names the resource ids the helper consumes.
 */
export const STAGE_RESOURCE_READERS: Readonly<Record<string, readonly string[]>> = {
  runSelection: ["repo:.boop/review.yaml"],
  loadRepoContext: ["repo:AGENTS.md", "repo:SKILL.md", "repo:.boop/skills"],
  loadCiArtifact: ["repo:ci-artifact"],
  resolveCiArtifactPath: ["repo:ci-artifact"],
  attachSharedUntrustedBlocks: [
    "repo:AGENTS.md",
    "repo:SKILL.md",
    "repo:ci-artifact",
    "PR_TITLE",
    "PR_BODY",
    "BOOP_STACK_PLAN_JSON",
  ],
  loadRuleCatalog: ["skill:rules/*.md"],
  authorOrAmendLocalNarrative: ["pr:narrative"],
  loadProductionNarrative: ["store:pr-summary"],
  readNarrative: ["pr:narrative"],
  reuseNarrative: ["pr:narrative"],
  buildTokenadeBriefing: ["index:tokenade"],
  mineCoChanges: ["git:history"],
  tokenadeAffectedTests: ["index:tokenade"],
  fetchRepoLearnings: ["learnings:document"],
  seedLearningsFile: ["learnings:document"],
  buildLearningsBlock: ["learnings:document"],
  fetchApprovedMinedRules: ["store:mined-rules"],
  buildMinedRulesBlock: ["store:mined-rules"],
  fetchRiskAreasForRepo: ["store:risk-areas"],
  buildRiskAreaBlock: ["store:risk-areas"],
  fetchPriorFindings: ["store:prior-findings"],
  readPriorFindingsFromMetaDir: ["store:prior-findings"],
  dispatchChunked: ["skill:review/*.md", "skill:review/_contract.md", "skill:agents.yaml"],
  applyTenantSkillSet: ["skill:review/*.md"],
  gatePreExistingFindings: ["git:base-tree"],
  readRepoFileText: ["git:base-tree"],
  fetchAddressedSignal: ["store:prior-findings"],
  fetchRelevanceProvenance: ["store:provenance"],
  prepareNarrateReview: [
    "skill:SKILL.md",
    "skill:resources/persona.md",
    "BOOP_PERSONA_JSON",
    "BOOP_BENCH_EMISSION",
  ],
  produceNarrateReview: [
    "skill:SKILL.md",
    "skill:resources/persona.md",
    "BOOP_PERSONA_JSON",
    "BOOP_BENCH_EMISSION",
  ],
  runSteLintFn: ["skill:agents/ste-polisher.md"],
  runAutoFixFn: ["skill:agents/auto-fixer.md"],
};

/**
 * The inputs each post-freeze stage may read. A stage not listed here
 * and not in the post-freeze set is a pre-freeze stage and is out of
 * the manifest check's scope.
 *
 * The manifest may name a frozen input the stage consumes from
 * `Ctx`/`State`, and must name every live read. A live input is
 * allowed only because it is an owned gap in `KNOWN_GAPS`.
 */
export const FREEZE_MANIFEST: Readonly<Record<string, readonly string[]>> = {
  // sub-stages after `scope`
  select: [
    "BOOP_REVIEW_INCLUDE",
    "BOOP_REVIEW_EXCLUDE",
    "BOOP_SELECT_MAX_LINES",
    "repo:.boop/review.yaml",
  ],
  "repo-context": ["repo:AGENTS.md", "repo:SKILL.md", "repo:.boop/skills"],
  "ci-artifact": ["repo:ci-artifact"],
  rules: ["skill:rules/*.md"],
  "pr-narrative": [
    "BOOP_PROVIDER_CONFIG_PATH",
    "BOOP_PR_META_DIR",
    ...MODEL_CALL_INPUTS,
    "pr:narrative",
    "store:pr-summary",
  ],
  walkthrough: [
    "BOOP_PROVIDER_CONFIG_PATH",
    "PR_TITLE",
    "PR_BODY",
    "BOOP_STACK_PLAN_JSON",
    "repo:AGENTS.md",
    "repo:SKILL.md",
    "repo:ci-artifact",
  ],
  "code-graph": ["index:tokenade", "git:history"],
  learnings: ["learnings:document"],
  "mined-rules": ["store:mined-rules"],
  "risk-areas": ["store:risk-areas"],
  "prior-adjudications": ["store:prior-findings"],
  survey: [
    "BOOP_PROVIDER_CONFIG_PATH",
    ...MODEL_CALL_INPUTS,
  ],
  assignment: [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
  ],
  plan: [],
  "packet-dispatch": [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
    "BOOP_CHUNK_MAX_FILES",
    "BOOP_CHUNK_MAX_LINES",
    "BOOP_CHUNK_MAX_CHUNKS",
    "BOOP_CHUNK_TIME_BUDGET_MS",
    "BOOP_SKILLS_JSON",
    "BOOP_CUSTOM_SKILLS_JSON",
    "BOOP_DEFAULT_SKILL_SET_JSON",
    ...MODEL_CALL_INPUTS,
    "skill:review/*.md",
    "skill:review/_contract.md",
    "skill:agents.yaml",
  ],
  orchestrator: [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
    ...MODEL_CALL_INPUTS,
  ],
  gather: [],
  obligations: [...MODEL_CALL_INPUTS],
  "static-analysis": [],
  "kill-filter": [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
  ],
  "pre-existing-gate": ["git:base-tree"],
  "prior-findings": ["store:prior-findings"],
  "relevance-provenance": ["store:provenance"],
  "meta-review": [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
    ...MODEL_CALL_INPUTS,
  ],
  adversary: [
    "BOOP_ADVERSARY_ENABLED",
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
    ...MODEL_CALL_INPUTS,
  ],
  "adversary-traps": [
    "BOOP_ADVERSARY_ENABLED",
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
    ...MODEL_CALL_INPUTS,
  ],
  narrate: [
    "BOOP_PROVIDER_CONFIG_PATH",
    "BOOP_PERSONA_JSON",
    "BOOP_BENCH_EMISSION",
    "PR_TITLE",
    "BOOP_STACK_PLAN_JSON",
    ...MODEL_CALL_INPUTS,
    "skill:SKILL.md",
    "skill:resources/persona.md",
  ],
  "ste-lint-mechanical": [],
  "ste-lint-polisher": [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
    ...MODEL_CALL_INPUTS,
    "skill:agents/ste-polisher.md",
  ],
  reflection: ["learnings:document"],
  "mined-rules-miner": [
    "BOOP_DECISIONS_ENABLED",
    "BOOP_DECISION_<NAME>",
    "BOOP_DECISION_MIN_CONFIDENCE",
    "BOOP_LLM_PROVIDER",
    ...MODEL_CALL_INPUTS,
    "store:mined-rules",
  ],
  "record-provenance": ["store:provenance"],
  "record-risk-areas": ["store:risk-areas"],

  // macro stages after `sniff`
  summary: [],
  inlines: [],
  fix: [
    "BOOP_AUTOFIX_DEADLINE_MS",
    "BOOP_AUTOFIX_MAX_ITERATIONS",
    "BOOP_AUTOFIX_MAX_FILES",
    "BOOP_AUTOFIX_MAX_LINES",
    ...MODEL_CALL_INPUTS,
    "skill:agents/auto-fixer.md",
  ],
  cleanup: [],
};

/**
 * A known gap: an input read live after the freeze, with the owner who
 * makes it attributable (or deliberately keeps it live).
 */
export type KnownGap = {
  ids: readonly string[];
  reason: string;
  owner: string;
};

export const KNOWN_GAPS: readonly KnownGap[] = [
  {
    ids: [
      "BOOP_REVIEW_INCLUDE",
      "BOOP_REVIEW_EXCLUDE",
      "BOOP_SELECT_MAX_LINES",
    ],
    reason:
      "Run-level selection overrides are read at the `select` sub-stage, after the freeze; a re-review of the same SHA with a different Job env selects a different file set.",
    owner: "runner maintainers",
  },
  {
    ids: [
      "BOOP_CHUNK_MAX_FILES",
      "BOOP_CHUNK_MAX_LINES",
      "BOOP_CHUNK_MAX_CHUNKS",
      "BOOP_CHUNK_TIME_BUDGET_MS",
    ],
    reason:
      "Chunk budgets are read at the `packet-dispatch` sub-stage, so a re-review can split the same diff differently.",
    owner: "runner maintainers",
  },
  {
    ids: [
      "BOOP_DECISIONS_ENABLED",
      "BOOP_DECISION_<NAME>",
      "BOOP_DECISION_MIN_CONFIDENCE",
      "BOOP_LLM_PROVIDER",
    ],
    reason:
      "The decision gate reads the module brake, per-decision switch, threshold, and provider at request time; the same SHA can route differently after an env change.",
    owner: "runner maintainers",
  },
  {
    ids: ["BOOP_ADVERSARY_ENABLED"],
    reason:
      "The adversary switch is read when the pass runs, not captured at the freeze.",
    owner: "runner maintainers",
  },
  {
    ids: ["BOOP_CHECKPOINT_ENABLED"],
    reason:
      "The narrowing kill switch is read at the checkpoint gate; it decides the review range for a re-review.",
    owner: "runner maintainers",
  },
  {
    ids: ["BOOP_PROVIDER_CONFIG_PATH"],
    reason:
      "The API-key gate checks for a mounted provider profile after the freeze; the profile also rewrites the model at handshake.",
    owner: "runner maintainers",
  },
  {
    ids: ["BOOP_OPENROUTER_MODEL_FALLBACKS", "BOOP_OPENROUTER_PROVIDER_*"],
    reason:
      "Fallback chain and routing preferences are read at call time by the LLM adapter, so the model that serves a review can change between runs on the same SHA.",
    owner: "runner maintainers",
  },
  {
    ids: [
      "skill:SKILL.md",
      "skill:review/*.md",
      "skill:review/_contract.md",
      "skill:resources/persona.md",
      "skill:agents.yaml",
      "skill:agents/ste-polisher.md",
      "skill:agents/auto-fixer.md",
      "skill:agents/retro.md",
      "skill:rules/*.md",
    ],
    reason:
      "The runner-config ConfigMap is mounted at pod start and read at run time; the manifest records the mount path, not a content digest.",
    owner: "runner maintainers",
  },
  {
    ids: ["learnings:document"],
    reason:
      "The rolling learnings document is read and rewritten during the run; its bytes are not part of the frozen input set.",
    owner: "runner maintainers",
  },
  {
    ids: [
      "pr:narrative",
      "store:pr-summary",
      "store:prior-findings",
      "store:mined-rules",
      "store:risk-areas",
      "store:provenance",
    ],
    reason:
      "Prior-run and tenant stores are read after the freeze and evolve between reviews; the run records what it used but not a replayable snapshot.",
    owner: "runner and receiver maintainers",
  },
];
