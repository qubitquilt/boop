// BOOP-297: deterministic file selection.
//
// A pure function that decides, per changed file, whether the review
// will look at it and why. It runs before any LLM call, so the model
// never spends tokens on a vendored bundle, a lockfile, a binary, or a
// secret path. The reasons are ordered the same way Open Code Review
// orders them (see docs/competitive-landscape.md §5.1):
//
//   binary -> secret -> user_exclude -> user_include (bypass) ->
//   unsupported_ext -> default_exclude
//
// then the two post-gates that "keep but never dispatch":
//
//   deleted (the file has no new-side content) -> too_large
//
// Two invariants are load-bearing and tested:
//   1. A secret path is NEVER re-admitted, not even by a user include
//      rule. The secret gate runs before the include bypass.
//   2. Selection is an optimization, never a gate. Any failure in the
//      collector (missing range, git error) degrades to "review
//      everything" — the pre-ticket behaviour. A selector bug must not
//      be able to erase a review.
//
// The same pure function backs both the real run and `--preview`, so
// the dry run and the review cannot drift.

import path from "node:path";
import type { ExecFileLike, FsLike, LogFn } from "../types.ts";

export type SelectionReason =
  | "review"
  | "binary"
  | "secret"
  | "user_exclude"
  | "user_include"
  | "unsupported_ext"
  | "default_exclude"
  | "deleted"
  | "too_large";

export type SelectionInput = {
  path: string;
  /** Added lines from `git diff --numstat`; 0 when binary. */
  added: number;
  /** Deleted lines from `git diff --numstat`; 0 when binary. */
  deleted: number;
  /** `git diff --numstat` reports `-\t-\t<path>` for a binary change. */
  binary: boolean;
  /** `git diff --name-status` letter: A, M, D, ... */
  status: string;
};

export type FileDecision = {
  path: string;
  willReview: boolean;
  reason: SelectionReason;
  /** The matched glob / secret rule, when a glob decided the file. */
  detail?: string;
};

export type SelectionOptions = {
  /** User globs that bypass the default gates (except secrets). */
  include: string[];
  /** User globs that drop a file before the default gates. */
  exclude: string[];
  /** Built-in default-exclude globs. Overridable; [] disables them. */
  defaultExclude?: string[];
  /** Extension allowlist (without the leading dot). */
  allowExtensions?: readonly string[];
  /** Deleted files are kept for context but never dispatched. */
  maxLinesPerFile?: number;
};

export type SelectionResult = {
  /** The git range the decisions were computed over. */
  range: string;
  decisions: FileDecision[];
  reviewed: string[];
  excluded: FileDecision[];
};

// --- defaults -----------------------------------------------------------

/**
 * Built-in default-exclude globs.
 *
 * Categories: generated code, derived/lock files, snapshots and
 * fixtures, vendored dependencies, and build-output caches. Tests are
 * deliberately NOT excluded — BoopPr dispatches a test lens and expects
 * to review test changes; a repo that wants tests skipped adds a
 * `review.yaml` exclude. `build/` and `bin/` are likewise kept out of
 * the list: they often hold hand-written sources (Open Code Review's
 * own note, docs/competitive-landscape.md §5.1).
 */
export const DEFAULT_EXCLUDE_GLOBS: readonly string[] = [
  // Generated code.
  "*.min.js",
  "*.min.css",
  "*.bundle.js",
  "*.map",
  "*.pb.go",
  "*_pb2.py",
  "*_pb2_grpc.py",
  "*_pb2.pyi",
  "*.gen.ts",
  "*.gen.tsx",
  "*.gen.go",
  "*.generated.*",
  "*_generated.go",
  "*.g.dart",
  "*.freezed.dart",
  "*.grpc.dart",
  "*.designer.cs",
  "*.meta",
  "*.ipynb",
  // Derived / lock files.
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "go.sum",
  "composer.lock",
  "Gemfile.lock",
  "poetry.lock",
  "Pipfile.lock",
  "packages.lock.json",
  "*.lock",
  // Snapshots and fixtures.
  "**/__snapshots__/**",
  "**/snapshots/**",
  "**/*.snap",
  "**/testdata/**",
  "**/fixtures/**",
  "**/__fixtures__/**",
  "**/*.golden",
  // Vendored dependencies.
  "**/vendor/**",
  "**/node_modules/**",
  "**/third_party/**",
  "**/thirdparty/**",
  "**/bower_components/**",
  "**/Pods/**",
  "**/Godeps/**",
  ".venv/**",
  "venv/**",
  "**/site-packages/**",
  // Build-output caches. Deliberately NOT build/ or bin/.
  "dist/**",
  "**/dist/**",
  "target/**",
  "**/target/**",
  "out/**",
  "**/out/**",
  ".next/**",
  "**/.next/**",
  "**/.nuxt/**",
  "**/.svelte-kit/**",
  "**/.output/**",
  "**/.turbo/**",
  "**/.cache/**",
  "**/.gradle/**",
  "coverage/**",
  "**/coverage/**",
  "**/__pycache__/**",
  "**/.pytest_cache/**",
  "**/.mypy_cache/**",
  "**/.ruff_cache/**",
  "**/obj/**",
  "*.pyc",
  "*.class",
];

/**
 * Secret path globs. These are checked BEFORE the user include bypass,
 * so no include rule can re-admit a credential file to the model. A
 * false positive costs one unreviewed config file; a false negative can
 * leak a live credential into a provider's logs.
 */
export const SECRET_GLOBS: readonly string[] = [
  ".env",
  ".env.*",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.p8",
  "*.jks",
  "*.keystore",
  "*.pkcs12",
  "*.ppk",
  "*.kdbx",
  "*.ovpn",
  "*.asc",
  "*.gpg",
  "*.tfvars",
  "*.tfstate",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  ".netrc",
  ".npmrc",
  ".pypirc",
  "credentials",
  "credentials.json",
  "*.secret",
  "*.secrets",
  "secrets/**",
  ".aws/**",
  ".ssh/**",
  "*service-account*.json",
];

/**
 * Extension allowlist. A file whose extension is not here is dropped
 * with `unsupported_ext`. The list is intentionally generous — the
 * point is to catch images, archives, and binaries that slipped past
 * the binary gate, not to second-guess a language. Re-admit an
 * extension per-repo with a `review.yaml` include.
 */
export const SUPPORTED_EXTENSIONS: readonly string[] = [
  // Code.
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts",
  "go", "py", "pyi", "rb", "java", "kt", "kts", "scala", "groovy",
  "rs", "c", "h", "cc", "cpp", "cxx", "hpp", "hxx", "cs", "fs", "fsx",
  "php", "swift", "m", "mm", "dart", "lua", "ex", "exs", "erl", "hrl",
  "clj", "cljs", "cljc", "edn", "r", "jl", "nim", "zig", "v", "hs",
  "ml", "mli", "elm", "vue", "svelte", "astro", "sol", "pl", "pm", "tcl",
  "sql", "graphql", "gql", "proto", "thrift", "avsc", "fbs",
  "sh", "bash", "zsh", "fish", "ksh", "ps1", "bat", "cmd",
  // Config / data / infra.
  "yaml", "yml", "json", "jsonc", "json5", "toml", "ini", "cfg", "conf",
  "xml", "plist", "properties", "gradle", "tf", "tfvars", "hcl", "nix",
  "cmake", "mk", "make", "dockerfile", "containerfile", "nomad", "bicep",
  "csv", "tsv", "ipynb",
  // Web / assets as text.
  "html", "htm", "css", "scss", "sass", "less", "styl", "svg",
  // Docs.
  "md", "mdx", "markdown", "txt", "rst", "adoc", "org",
];

/** Extensionless files that are real sources or project config. */
export const SUPPORTED_BASENAMES: readonly string[] = [
  "dockerfile", "containerfile", "makefile", "gnumakefile", "rakefile",
  "gemfile", "brewfile", "procfile", "vagrantfile", "justfile",
  "license", "licence", "readme", "changelog", "contributing",
  "codeowners", "notice", "authors", "maintainers", "todo",
  "go.mod", "go.work", "cargo.toml", "cargo.lock",
  ".gitignore", ".dockerignore", ".editorconfig", ".gitattributes",
  ".eslintrc", ".prettierrc", ".babelrc", ".npmrc", ".nvmrc",
];

/**
 * Default per-file diff-size ceiling for the `too_large` gate. Open Code
 * Review gates on raw diff bytes against 80% of the token budget; the
 * runner has no per-review diff-token budget, so this is the line-count
 * proxy over `--numstat` — the same signal the runner already collects,
 * with no extra subprocess. A generated 40k-line file is the case this
 * catches. Operators tune it with BOOP_SELECT_MAX_LINES.
 */
export const DEFAULT_MAX_LINES_PER_FILE = 1500;

// --- glob matching ------------------------------------------------------

/** Expand `{a,b}` alternations into separate globs. */
export function expandBraces(glob: string): string[] {
  const open = glob.indexOf("{");
  if (open < 0) return [glob];
  let depth = 0;
  let close = -1;
  for (let i = open; i < glob.length; i++) {
    if (glob[i] === "{") depth++;
    else if (glob[i] === "}") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return [glob];
  const prefix = glob.slice(0, open);
  const suffix = glob.slice(close + 1);
  const body = glob.slice(open + 1, close);
  const parts: string[] = [];
  let level = 0;
  let start = 0;
  for (let i = 0; i <= body.length; i++) {
    const c = body[i];
    if (c === "{" && i < body.length) level++;
    else if (c === "}" && i < body.length) level--;
    else if ((c === "," && level === 0) || i === body.length) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  const out: string[] = [];
  for (const part of parts) {
    for (const sub of expandBraces(prefix + part + suffix)) out.push(sub);
  }
  return out;
}

const REGEX_SPECIAL = /[.+^$|()[\]\\]/;

/**
 * Translate a single (brace-expanded) glob to an anchored, case-
 * insensitive RegExp over a POSIX relative path.
 *
 *   `**\/` matches zero or more directories, so `**\/fixtures/**`
 *   matches `fixtures/a` and `src/fixtures/a`.
 *   A glob with no `/` matches the basename at any depth, matching
 *   gitignore intuition (`*.lock` catches `sub/Cargo.lock`).
 */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  const anchored = glob.includes("/") ? glob : `**/${glob}`;
  let i = 0;
  while (i < anchored.length) {
    const c = anchored[i]!;
    if (c === "*") {
      if (anchored[i + 1] === "*") {
        if (anchored[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
          continue;
        }
        re += ".*";
        i += 2;
        continue;
      }
      re += "[^/]*";
      i++;
      continue;
    }
    if (c === "?") {
      re += "[^/]";
      i++;
      continue;
    }
    if (c === "/") {
      re += "/";
      i++;
      continue;
    }
    re += REGEX_SPECIAL.test(c) ? `\\${c}` : c;
    i++;
  }
  return new RegExp(`^(?:${re})$`, "i");
}

/** Return the first glob that matches `filePath`, or null. */
export function matchGlobs(
  filePath: string,
  globs: readonly string[],
): string | null {
  const p = filePath.replace(/^\.\//, "");
  for (const glob of globs) {
    for (const expanded of expandBraces(glob)) {
      if (globToRegExp(expanded).test(p)) return glob;
    }
  }
  return null;
}

// --- the pure selector --------------------------------------------------

function isSupportedPath(filePath: string, allow: readonly string[]): boolean {
  const base = path.posix.basename(filePath).toLowerCase();
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1) : "";
  if (ext) return allow.includes(ext);
  return SUPPORTED_BASENAMES.includes(base);
}

/**
 * selectFiles is the pure decision function: same inputs, same output,
 * always. Ordering is the contract (see the file header).
 */
export function selectFiles(
  inputs: readonly SelectionInput[],
  options: SelectionOptions,
): FileDecision[] {
  const allow = options.allowExtensions ?? SUPPORTED_EXTENSIONS;
  const defaults = options.defaultExclude ?? DEFAULT_EXCLUDE_GLOBS;
  const maxLines = options.maxLinesPerFile ?? DEFAULT_MAX_LINES_PER_FILE;

  return inputs.map((input): FileDecision => {
    const p = input.path;
    // 1. Binary — cheapest and most certain; a binary diff is unusable.
    if (input.binary) {
      return { path: p, willReview: false, reason: "binary" };
    }
    // 2. Secret — before the include bypass so secrets are never
    //    re-admitted by any rule.
    const secret = matchGlobs(p, SECRET_GLOBS);
    if (secret) {
      return { path: p, willReview: false, reason: "secret", detail: secret };
    }
    // 3. User exclude.
    const userExclude = matchGlobs(p, options.exclude);
    if (userExclude) {
      return { path: p, willReview: false, reason: "user_exclude", detail: userExclude };
    }
    // 4. User include — a bypass: review immediately.
    const userInclude = matchGlobs(p, options.include);
    if (userInclude) {
      // A deleted file still has no new-side content to review, so the
      // deleted post-gate outranks even an explicit include.
      if (isDeleted(input.status)) {
        return { path: p, willReview: false, reason: "deleted" };
      }
      return { path: p, willReview: true, reason: "user_include", detail: userInclude };
    }
    // 5. Unsupported extension.
    if (!isSupportedPath(p, allow)) {
      return { path: p, willReview: false, reason: "unsupported_ext" };
    }
    // 6. Default-exclude globs.
    const defaultMatch = matchGlobs(p, defaults);
    if (defaultMatch) {
      return { path: p, willReview: false, reason: "default_exclude", detail: defaultMatch };
    }
    // Post-gates.
    if (isDeleted(input.status)) {
      return { path: p, willReview: false, reason: "deleted" };
    }
    if (input.added + input.deleted > maxLines) {
      return { path: p, willReview: false, reason: "too_large" };
    }
    return { path: p, willReview: true, reason: "review" };
  });
}

function isDeleted(status: string | undefined): boolean {
  return typeof status === "string" && status.toUpperCase().startsWith("D");
}

// --- rendering ----------------------------------------------------------

const REASON_LABEL: Record<SelectionReason, string> = {
  review: "reviewed",
  binary: "binary file",
  secret: "secret path (never reviewed)",
  user_exclude: "excluded by .boop/review.yaml",
  user_include: "included by .boop/review.yaml",
  unsupported_ext: "unsupported file type",
  default_exclude: "default-excluded (generated, vendored, or build output)",
  deleted: "deleted file (no new code)",
  too_large: "diff too large",
};

export function reasonLabel(reason: SelectionReason): string {
  return REASON_LABEL[reason] ?? reason;
}

const FOOTER_MAX_FILES = 25;

/**
 * renderSelectionFooter builds the summary's coverage footer: what was
 * not reviewed and why. Appended mechanically by the summary stage, so
 * it survives every narrator path including the placeholder.
 */
export function renderSelectionFooter(result: SelectionResult): string {
  const excluded = result.excluded;
  const total = result.decisions.length;
  if (excluded.length === 0 || total === 0) return "";
  const reviewed = result.reviewed.length;
  const shown = excluded.slice(0, FOOTER_MAX_FILES);
  const lines: string[] = [
    "---",
    "",
    `> **Coverage:** ${reviewed} of ${total} changed file${total === 1 ? "" : "s"} reviewed` +
      ` before the model ran; ${excluded.length} skipped by deterministic selection.`,
    ">",
  ];
  for (const d of shown) {
    const why = d.detail ? `${reasonLabel(d.reason)} (${d.detail})` : reasonLabel(d.reason);
    lines.push(`> - \`${d.path}\` — ${why}`);
  }
  if (excluded.length > shown.length) {
    lines.push(`> - …and ${excluded.length - shown.length} more.`);
  }
  return lines.join("\n");
}

const SCOPE_MAX_FILES = 60;

/**
 * renderSelectionBlock is the prompt block that tells the walkthrough,
 * experts, and narrator what is in scope. It does not narrow the
 * git_diff tool range — the model can still read anything — it scopes
 * *findings* to the selected files so excluded noise cannot become a
 * comment.
 */
export function renderSelectionBlock(result: SelectionResult): string {
  const total = result.decisions.length;
  if (total === 0) return "";
  const reviewed = result.reviewed;
  // Every changed file was excluded (a lockfile-only or generated-only
  // PR). Tell the model explicitly, rather than omitting the block and
  // leaving the whole diff to be reviewed by default.
  if (reviewed.length === 0) {
    return [
      "## Review scope (deterministic selection)",
      "",
      `All ${total} changed file${total === 1 ? "" : "s"} were skipped by deterministic selection` +
        " (binary, secret, generated, vendored, build output, deleted, or too large).",
      "Report no findings for this PR unless a file is genuinely reviewable; if so, say why selection was wrong.",
    ].join("\n");
  }
  const shown = reviewed.slice(0, SCOPE_MAX_FILES);
  const lines: string[] = [
    "## Review scope (deterministic selection)",
    "",
    "A deterministic selector chose which changed files this review",
    "covers. Report findings only on these files:",
    "",
  ];
  for (const p of shown) lines.push(`- ${p}`);
  if (reviewed.length > shown.length) {
    lines.push(`- …and ${reviewed.length - shown.length} more.`);
  }
  if (result.excluded.length > 0) {
    lines.push(
      "",
      `${result.excluded.length} other changed file${result.excluded.length === 1 ? " was" : "s were"} skipped` +
        " (binary, secret, generated, vendored, build output, deleted, or too large).",
      "Do not report findings on the skipped files even though `git diff` can show them.",
    );
  }
  lines.push(
    "",
    "If a finding genuinely requires an excluded file as context, read it, but keep the finding anchored to an in-scope file.",
  );
  return lines.join("\n");
}

/**
 * renderPreviewTable is the human-facing `--preview` output. One line
 * per file, aligned, with the reason. `[x]` = will review.
 */
export function renderPreviewTable(result: SelectionResult): string {
  const rows = result.decisions
    .slice()
    .sort((a, b) => a.path.localeCompare(b.path));
  if (rows.length === 0) return "(no changed files in range)";
  const width = Math.min(
    60,
    rows.reduce((m, r) => Math.max(m, r.path.length), 0),
  );
  const lines = [`Selection over ${result.range}`, ""];
  for (const r of rows) {
    const mark = r.willReview ? "[x]" : "[ ]";
    const p = r.path.length > width ? `…${r.path.slice(-(width - 1))}` : r.path.padEnd(width);
    const why = r.detail ? `${reasonLabel(r.reason)} (${r.detail})` : reasonLabel(r.reason);
    lines.push(`${mark} ${p}  ${why}`);
  }
  lines.push(
    "",
    `${result.reviewed.length} of ${rows.length} file${rows.length === 1 ? "" : "s"} will be reviewed.`,
  );
  return lines.join("\n");
}

// --- collection ---------------------------------------------------------

const SELECTION_OUTPUT_CAP = 8 * 1024 * 1024;

function parseNumstat(stdout: string): Map<string, { added: number; deleted: number; binary: boolean }> {
  const map = new Map<string, { added: number; deleted: number; binary: boolean }>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const addedRaw = parts[0]!;
    const deletedRaw = parts[1]!;
    const p = parts.slice(2).join("\t");
    const binary = addedRaw === "-" || deletedRaw === "-";
    map.set(p, {
      added: binary ? 0 : Number.parseInt(addedRaw, 10) || 0,
      deleted: binary ? 0 : Number.parseInt(deletedRaw, 10) || 0,
      binary,
    });
  }
  return map;
}

function parseNameStatus(stdout: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const status = line.slice(0, tab).trim();
    const p = line.slice(tab + 1).trim();
    if (p) map.set(p, status);
  }
  return map;
}

/**
 * collectSelectionInputs reads the diff metadata over the first range
 * that git accepts. Callers pass candidates in preference order — a
 * three-dot range first, a two-dot direct compare as the fallback that
 * survives a shallow clone without a merge base. Returns [] on any
 * failure; the select stage treats that as "review everything".
 */
export async function collectSelectionInputs(
  execFile: ExecFileLike,
  repoDir: string,
  ranges: string | readonly string[],
): Promise<{ range: string; inputs: SelectionInput[] }> {
  const candidates = typeof ranges === "string" ? [ranges] : ranges;
  for (const range of candidates) {
    try {
      const base = ["-c", "core.quotePath=false", "diff", "--no-renames"];
      const numstat = await execFile(
        "git",
        [...base, "--numstat", range],
        { cwd: repoDir, timeout: 30_000, maxBuffer: SELECTION_OUTPUT_CAP },
      );
      if (typeof numstat?.exitCode === "number" && numstat.exitCode !== 0) continue;
      const nameStatus = await execFile(
        "git",
        [...base, "--name-status", range],
        { cwd: repoDir, timeout: 30_000, maxBuffer: SELECTION_OUTPUT_CAP },
      );
      if (typeof nameStatus?.exitCode === "number" && nameStatus.exitCode !== 0) continue;
      const stats = parseNumstat(String(numstat?.stdout ?? ""));
      const statuses = parseNameStatus(String(nameStatus?.stdout ?? ""));
      const inputs: SelectionInput[] = [];
      for (const [p, status] of statuses) {
        const s = stats.get(p);
        inputs.push({
          path: p,
          added: s?.added ?? 0,
          deleted: s?.deleted ?? 0,
          binary: s?.binary ?? false,
          status,
        });
      }
      // A path in numstat but not name-status is unusual; include it so
      // the review never silently loses a changed file.
      for (const [p, s] of stats) {
        if (!statuses.has(p)) {
          inputs.push({ path: p, added: s.added, deleted: s.deleted, binary: s.binary, status: "M" });
        }
      }
      return { range, inputs };
    } catch {
      continue;
    }
  }
  return { range: candidates[candidates.length - 1] ?? "", inputs: [] };
}

/**
 * loadReviewRules reads `<repoDir>/.boop/review.yaml` and applies the
 * env override. The env var wins when it is SET (even to the empty
 * string), so an operator can clear a repo's rules without editing the
 * PR. A missing file is normal; a corrupt one logs and is ignored.
 *
 *   version: 1
 *   include:
 *     - src/legacy/**
 *   exclude:
 *     - "*.min.js"
 *   max_lines_per_file: 1500
 */
export const REVIEW_RULES_PATH = ".boop/review.yaml";

function stringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((s): s is string => typeof s === "string" && s.trim() !== "");
}

function splitGlobs(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function loadReviewRules(
  fs: FsLike,
  repoDir: string,
  env: Record<string, string | undefined>,
  errlog?: LogFn,
): Promise<SelectionOptions> {
  let include: string[] = [];
  let exclude: string[] = [];
  let maxLinesPerFile = DEFAULT_MAX_LINES_PER_FILE;
  try {
    const raw = await fs.readFile(path.join(repoDir, REVIEW_RULES_PATH), "utf8");
    const parsed = parseRulesYaml(String(raw));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      include = stringArray(obj.include);
      exclude = stringArray(obj.exclude);
      if (typeof obj.max_lines_per_file === "number" && obj.max_lines_per_file > 0) {
        maxLinesPerFile = Math.floor(obj.max_lines_per_file);
      }
    }
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code !== "ENOENT") {
      errlog?.("select", "review.yaml read failed (ignored)", {
        path: REVIEW_RULES_PATH,
        code,
        err: String(err instanceof Error ? err.message : err),
      });
    }
  }
  if (env.BOOP_REVIEW_INCLUDE !== undefined) {
    include = splitGlobs(env.BOOP_REVIEW_INCLUDE);
  }
  if (env.BOOP_REVIEW_EXCLUDE !== undefined) {
    exclude = splitGlobs(env.BOOP_REVIEW_EXCLUDE);
  }
  const envMax = env.BOOP_SELECT_MAX_LINES;
  if (envMax !== undefined && envMax !== "") {
    const n = Number.parseInt(envMax, 10);
    if (Number.isFinite(n) && n > 0) maxLinesPerFile = n;
  }
  return { include, exclude, maxLinesPerFile };
}

/**
 * runSelection is the one-shot convenience the stage and `--preview`
 * both call, so the two cannot drift. It never throws: a collector
 * failure yields an empty decision list, which the callers read as
 * "no selection this run; review the whole diff".
 */
export async function runSelection(opts: {
  execFile: ExecFileLike;
  fs: FsLike;
  repoDir: string;
  ranges: string | readonly string[];
  env: Record<string, string | undefined>;
  errlog?: LogFn;
}): Promise<SelectionResult> {
  const rules = await loadReviewRules(opts.fs, opts.repoDir, opts.env, opts.errlog);
  const { range, inputs } = await collectSelectionInputs(opts.execFile, opts.repoDir, opts.ranges);
  const decisions = selectFiles(inputs, rules);
  return {
    range,
    decisions,
    reviewed: decisions.filter((d) => d.willReview).map((d) => d.path),
    excluded: decisions.filter((d) => !d.willReview),
  };
}

// parseRulesYaml is a minimal parser for the `.boop/review.yaml`
// schema: a flat mapping whose values are scalars or scalar lists. It
// is deliberately separate from setup.ts's parser (which is unexported
// and scoped to the richer setup schema) so this module stays
// dependency-free.
function parseRulesYaml(raw: string): unknown {
  const lines = raw.split(/\r?\n/).map((l) => {
    const hash = l.indexOf("#");
    return hash >= 0 ? l.slice(0, hash) : l;
  });
  const result: Record<string, unknown> = {};
  let currentKey: string | null = null;
  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;
    const indent = rawLine.match(/^(\s*)/)?.[1]?.length ?? 0;
    const content = rawLine.trim();
    if (content.startsWith("- ")) {
      if (currentKey) {
        const arr = (result[currentKey] as unknown[]) ?? [];
        arr.push(unquote(content.slice(2).trim()));
        result[currentKey] = arr;
      }
      continue;
    }
    if (indent === 0) {
      const colon = content.indexOf(":");
      if (colon < 0) {
        currentKey = null;
        continue;
      }
      const key = content.slice(0, colon).trim();
      const value = content.slice(colon + 1).trim();
      if (!value) {
        currentKey = key;
        result[key] = result[key] ?? [];
      } else {
        currentKey = null;
        result[key] = parseScalar(value);
      }
    }
  }
  return result;
}

function parseScalar(v: string): unknown {
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "[]") return [];
  if (/^-?\d+$/.test(v)) return parseInt(v, 10);
  return unquote(v);
}

function unquote(v: string): string {
  if (
    (v.startsWith('"') && v.endsWith('"')) ||
    (v.startsWith("'") && v.endsWith("'"))
  ) {
    return v.slice(1, -1);
  }
  return v;
}
