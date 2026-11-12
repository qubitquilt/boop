// BOOP-297: selection policy — the built-in gates and the repo rule
// loader.
//
// This module owns WHAT the selector excludes by default and HOW a repo
// overrides it. The pure decision function lives in `selection.ts`; the
// git collector lives in `selection_collect.ts`. Keeping the policy
// tables here means the lists an operator reads about in the docs are
// the lists the code ships, in one place.
//
// Two invariants are load-bearing and tested:
//   1. Secret paths are checked BEFORE any include rule, so no include
//      can re-admit a credential file to the model.
//   2. A missing or corrupt `.boop/review.yaml` is a normal state, not
//      an error — the run proceeds with the built-in defaults.

import path from "node:path";
import type { FsLike, LogFn } from "../types.ts";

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
): Promise<{
  include: string[];
  exclude: string[];
  maxLinesPerFile: number;
}> {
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
  if (/^-?\d+$/.test(v)) return Number.parseInt(v, 10);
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
