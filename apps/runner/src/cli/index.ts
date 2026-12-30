// Unified `boop` CLI entrypoint.
//
// Consolidates the former Go receiver CLI (`apps/cli`) and the Bun local
// reviewer (`boop-local` / `boop-review`) into one standalone binary that
// runs local reviews (with remote tenant rules/config/learnings or offline)
// and covers both app.booppr.com and admin.booppr.com APIs.

import { cmdAdmin, cmdInstallations, cmdRetros, cmdReviews, cmdStats } from "./commands/admin.ts";
import { cmdAudit, cmdKpis, cmdReports } from "./commands/analytics.ts";
import { cmdAuth } from "./commands/auth.ts";
import { cmdConfig, cmdHealth, cmdVersionRemote } from "./commands/config.ts";
import { cmdKnowledge, cmdRules } from "./commands/knowledge.ts";
import { cmdGoals, cmdInitiatives, cmdPlans, cmdThemes, cmdTickets } from "./commands/planning.ts";
import { cmdFeedback, cmdPRs } from "./commands/prs.ts";
import { cmdDoctor, cmdPrompt, cmdReview, cmdSelfCheck } from "./commands/review.ts";
import { cmdRuns } from "./commands/runs.ts";
import {
  cmdMembers,
  cmdPersonas,
  cmdProfiles,
  cmdProviders,
  cmdRepos,
  cmdRouting,
  cmdSecrets,
  cmdSkills,
} from "./commands/settings.ts";
import { cmdTenant } from "./commands/tenant.ts";
import { ApiError } from "./client.ts";
import { parseDurationMs, UsageError, type CliContext } from "./ctx.ts";

export const CLI_VERSION = process.env.BOOP_VERSION || "dev";

export function shortVersion(v: string): string {
  if (v.startsWith("dev-") && v.length > 4) return v.slice(4);
  const idx = v.lastIndexOf("-g");
  if (idx >= 0) {
    const tail = v.slice(idx + 1);
    const dash = tail.indexOf("-");
    const sha = dash >= 0 ? tail.slice(0, dash) : tail;
    if (sha) return sha;
  }
  return v;
}

export const USAGE = `boop — unified BoopPr CLI (local reviews, app.booppr.com, admin.booppr.com)

Usage:
  boop <command> [subcommand] [flags]

Local & Hybrid Review:
  review          Review a PR or local git diff (uses remote rules unless --offline)
  prompt          Render an agent fix prompt from a local review artifact
  rules check     Resolve the winning per-language rule file for a path
  doctor          Verify local review prerequisites and booppr.com session
  self-check      Verify bundled skill catalog and runtime assets

Auth & Config:
  auth            login | logout | whoami
  config          show | path | set
  tenant          list | use | show | info | billing | config | models | logout
  health          Check receiver liveness
  version         Print CLI and receiver versions

Tenant Operations (app.booppr.com):
  runs            list | get | findings | telemetry | events | event-detail | lifecycle | summary | prompt | rerun
  prs             list | get | review | prompt
  feedback        post
  repos           list | resync | delete
  members         list | set-role | remove
  secrets         list | set | delete
  providers       list | get | set | delete
  routing         list | set | delete
  skills          list [--global]
  personas        list
  profiles        list
  knowledge       learnings | rules | risk-areas
  goals           list | get | create | update | delete | plan
  plans           approve
  initiatives     list | get | create | update | delete
  themes          list | get | confirm | archive | knowledge
  tickets         list | get | adopt
  reports         <dimension> [--from T] [--to T]
  audit           list [--action A] [--from T] [--to T]
  kpis            [--from T] [--to T]

Platform Admin (admin.booppr.com):
  admin           system | metrics | billing | audit | tenants | runs | retros | flags | admins | personas | profiles | skills | tiers | pr-type-experts | secret-rotation
  reviews         Alias for admin active/recent review jobs snapshot
  installations   Alias for GitHub App installations list
  stats           Alias for platform stats
  retros          Alias for boop admin retros

Global flags (accepted in any position):
  --json          Output structured JSON (errors use {"error":{"status":N,"body":"..."}})
  --offline       Do not contact booppr.com during local review
  --timeout <dur> Request timeout (default 30s)
  --version       Print CLI version (--short for SHA only)
  --help, -h      Show help
`;

export function printError(
  stderr: (chunk: string) => void,
  err: unknown,
  asJSON: boolean,
): void {
  const body = err instanceof Error ? err.message : String(err);
  const status = err instanceof ApiError ? err.status : 0;
  if (asJSON) {
    stderr(`${JSON.stringify({ error: { status, body } })}\n`);
    return;
  }
  stderr(`${body}\n`);
  if (err instanceof UsageError) {
    stderr("run `boop --help` for usage\n");
  }
}

export function normalizeArgv(argv: readonly string[]): string[] {
  const first = argv[1];
  if (!first) return [];
  if (
    /\.tsx?$/.test(first) ||
    first.startsWith("compiled://") ||
    first.includes("/$bunfs/")
  ) {
    return argv.slice(2);
  }
  return argv.slice(1);
}

export async function runCli(
  rawArgs: readonly string[],
  io: {
    stdout?: (chunk: string) => void;
    stderr?: (chunk: string) => void;
    env?: NodeJS.ProcessEnv;
    version?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<number> {
  const stdout = io.stdout ?? ((chunk) => process.stdout.write(chunk));
  const stderr = io.stderr ?? ((chunk) => process.stderr.write(chunk));
  const env = io.env ?? process.env;
  const version = io.version ?? CLI_VERSION;

  // Position-independent pre-scan for global flags.
  const filtered: string[] = [];
  let asJSON = false;
  let offline = env.BOOP_OFFLINE === "1" || env.BOOP_OFFLINE === "true";
  let versionSeen = false;
  let shortSeen = false;
  let timeoutMs = 30_000;

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i] ?? "";
    if (a === "--json") {
      asJSON = true;
    } else if (a === "--offline") {
      offline = true;
    } else if (a === "--version") {
      versionSeen = true;
    } else if (a === "--short") {
      shortSeen = true;
    } else if (a === "--timeout") {
      const val = rawArgs[++i];
      if (!val) {
        printError(stderr, new UsageError("boop: --timeout requires a duration"), asJSON);
        return 1;
      }
      try {
        timeoutMs = parseDurationMs(val);
      } catch (err) {
        printError(stderr, err, asJSON);
        return 1;
      }
    } else if (a.startsWith("--timeout=")) {
      try {
        timeoutMs = parseDurationMs(a.slice("--timeout=".length));
      } catch (err) {
        printError(stderr, err, asJSON);
        return 1;
      }
    } else {
      filtered.push(a);
    }
  }

  if (versionSeen) {
    stdout(`${shortSeen ? shortVersion(version) : version}\n`);
    return 0;
  }

  const cmd = filtered[0];
  if (!cmd) {
    printError(stderr, new UsageError("boop: no command given (try --help)"), asJSON);
    return 1;
  }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    stdout(USAGE);
    return 0;
  }

  const ctx: CliContext = {
    stdout,
    stderr,
    asJSON,
    offline,
    timeoutMs,
    env,
    version,
    fetchImpl: io.fetchImpl,
  };
  const rest = filtered.slice(1);

  try {
    switch (cmd) {
      case "review":
        await cmdReview(ctx, offline ? ["--offline", ...rest] : rest);
        break;
      case "prompt":
        await cmdPrompt(ctx, rest);
        break;
      case "doctor":
        await cmdDoctor(ctx);
        break;
      case "self-check":
        await cmdSelfCheck(ctx);
        break;
      case "auth":
        await cmdAuth(ctx, rest);
        break;
      case "config":
        await cmdConfig(ctx, rest);
        break;
      case "health":
        await cmdHealth(ctx, rest);
        break;
      case "version":
        await cmdVersionRemote(ctx, rest);
        break;
      case "tenant":
        await cmdTenant(ctx, rest);
        break;
      case "runs":
        await cmdRuns(ctx, rest);
        break;
      case "prs":
        await cmdPRs(ctx, rest);
        break;
      case "feedback":
        await cmdFeedback(ctx, rest);
        break;
      case "repos":
        await cmdRepos(ctx, rest);
        break;
      case "members":
        await cmdMembers(ctx, rest);
        break;
      case "secrets":
        await cmdSecrets(ctx, rest);
        break;
      case "providers":
        await cmdProviders(ctx, rest);
        break;
      case "routing":
        await cmdRouting(ctx, rest);
        break;
      case "skills":
        await cmdSkills(ctx, rest);
        break;
      case "personas":
        await cmdPersonas(ctx, rest);
        break;
      case "profiles":
        await cmdProfiles(ctx, rest);
        break;
      case "knowledge":
        await cmdKnowledge(ctx, rest);
        break;
      case "rules":
        await cmdRules(ctx, rest);
        break;
      case "goals":
        await cmdGoals(ctx, rest);
        break;
      case "plans":
        await cmdPlans(ctx, rest);
        break;
      case "initiatives":
        await cmdInitiatives(ctx, rest);
        break;
      case "themes":
        await cmdThemes(ctx, rest);
        break;
      case "tickets":
        await cmdTickets(ctx, rest);
        break;
      case "reports":
        await cmdReports(ctx, rest);
        break;
      case "audit":
        await cmdAudit(ctx, rest);
        break;
      case "kpis":
        await cmdKpis(ctx, rest);
        break;
      case "admin":
        await cmdAdmin(ctx, rest);
        break;
      case "retros":
        await cmdRetros(ctx, rest);
        break;
      case "reviews":
        await cmdReviews(ctx);
        break;
      case "installations":
        await cmdInstallations(ctx);
        break;
      case "stats":
        await cmdStats(ctx, rest);
        break;
      default:
        throw new UsageError(`boop: unknown command ${JSON.stringify(cmd)} (try --help)`);
    }
    return 0;
  } catch (err) {
    printError(stderr, err, asJSON);
    return 1;
  }
}

if (import.meta.main) {
  runCli(normalizeArgv(process.argv)).then((code) => {
    if (code !== 0) process.exit(code);
  });
}
