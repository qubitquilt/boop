// Parsing helpers for the runner Dockerfile's build stages.
//
// The node and bun stages each pick a release asset per Docker
// architecture with a shell `case` block, and each is pinned by a
// test. The parsing lives here so a change to the Dockerfile's
// shape (stage rename, continuation style, `esac;` terminator) is
// fixed in one place instead of in a copy per stage.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** A stage, parsed into the three parts the asset tests pin. */
export interface ParsedStage {
  /** The stage body, with continuations unfolded. */
  body: string;
  /** The architecture `case` block inside the body. */
  architectureCase: string;
  /** The stage body with the case block removed: what uses the asset. */
  stageWithoutCase: string;
}

/** One `curl` command: what it fetches, and where it puts it. */
export interface Download {
  /** The URL the command fetches. */
  url: string;
  /** The file the command writes to, when it has an output target. */
  target?: string;
}

/** The runner Dockerfile that ships beside this script. */
export function readRunnerDockerfile(): string {
  return readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
}

/**
 * Unfolds the shell line continuations in a stage so it reads as
 * one flat script.
 */
export function unfoldContinuations(source: string): string {
  return source.replace(/\\\r?\n/g, "\n");
}

/**
 * Escapes the regex metacharacters in a name, so the name is
 * matched literally: a stage called `bun.base` must not match
 * `bunXbase`, and a name that is a valid regex must not select a
 * stage nobody asked for.
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The body of a named build stage, with continuations unfolded.
 * Fails loudly when the stage is gone: a renamed stage must not
 * degrade into a test that quietly asserts on an empty match.
 */
export function extractStageBody(dockerfile: string, stageName: string): string {
  const stage = dockerfile.match(
    new RegExp(`^FROM .+ AS ${escapeRegExp(stageName)}\n([\\s\\S]*?)(?=^FROM )`, "m"),
  )?.[1];
  assert.ok(stage, `the ${stageName} image stage must exist`);
  return unfoldContinuations(stage);
}

/**
 * The architecture `case` block inside an unfolded stage body: the
 * shell that picks the release asset for the build's architecture.
 */
export function extractArchitectureCase(stageBody: string): string {
  const architectureCase = stageBody.match(/case [\s\S]*?esac;/)?.[0];
  assert.ok(architectureCase, "the stage must map Docker architectures to a release asset");
  return architectureCase;
}

/**
 * The stage body with the architecture `case` block removed: what
 * the stage does with the asset the block picked. A stage that
 * reassigns the asset after the block, or stops consuming it, is
 * visible here.
 */
export function withoutArchitectureCase(stageBody: string, architectureCase: string): string {
  return stageBody.replace(architectureCase, "");
}

/**
 * A stage, parsed into the three parts the asset tests pin. The
 * shape every pin suite needs, so no suite rebuilds it by hand.
 */
export function parseStage(dockerfile: string, stageName: string): ParsedStage {
  const body = extractStageBody(dockerfile, stageName);
  const architectureCase = extractArchitectureCase(body);
  return { body, architectureCase, stageWithoutCase: withoutArchitectureCase(body, architectureCase) };
}

/**
 * Every download the stage makes whose URL the command names: for
 * each `curl` command, the URL it fetches and the file it writes
 * to. The URL is the command's first bare argument, or the value of
 * `--url`, so a quoted output target is not mistaken for it; the
 * target is the output option's value, whether it is written as
 * `-o PATH` or attached to a short-option group.
 *
 * A command whose URL comes from a config file (`-K`) names no URL
 * in the command itself, so it is not reported: there is nothing to
 * report about where it fetches from.
 */
export function extractDownloads(stageBody: string): Download[] {
  const downloads: Download[] = [];
  for (const statement of curlStatements(stageBody)) {
    const tokens = tokenize(statement);
    let url: string | undefined;
    let target: string | undefined;
    for (let index = 1; index < tokens.length; index++) {
      const token = tokens[index]!;
      if (token === "\\") continue; // a continuation marker, not an argument
      if (token.startsWith("-") && token.length > 1) {
        if (takesValue(token)) {
          const value = tokens[++index];
          if (value === undefined) continue;
          if (isOutputOption(token)) target = unquote(value);
          else if (token === "--url" && url === undefined) url = unquote(value);
        }
        continue;
      }
      if (url === undefined) url = unquote(token);
    }
    if (url !== undefined) downloads.push({ url, target });
  }
  return downloads;
}

/**
 * The file a checksum verification checks: the path in the line the
 * checksum is compared against. The path is a field of that line,
 * not a substring of it, so a stage that verified `archive.zip.sig`
 * does not read as verifying `archive.zip`.
 *
 * The text may be the verification itself or the stage around it:
 * the verification is found in it either way, so the helper cannot
 * be fed a stage and answer about the wrong line.
 */
export function extractVerifiedFile(text: string): string | undefined {
  const line = extractChecksumVerification(text)?.match(/"([^"]*)"/)?.[1];
  if (!line) return undefined;
  const fields = line.trim().split(/\s+/);
  return fields[fields.length - 1];
}

/**
 * The file a grep reads: the path argument of the grep command in a
 * statement. The pattern comes before it, so the path is the second
 * bare argument, and the command stops at the pipe that follows it.
 */
export function extractGrepFile(statement: string): string | undefined {
  // The command substitution holds the command; the assignment
  // around it is not part of it.
  const command = statement.match(/\$\(([^)]*)\)/)?.[1] ?? statement;
  const tokens = tokenize(command);
  const start = tokens.indexOf("grep");
  if (start < 0) return undefined;
  const bare: string[] = [];
  for (let index = start + 1; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === "\\") continue;
    if (token === "|" || token === ";" || token === "&&") break;
    if (token.startsWith("-") && token.length > 1) {
      if (takesValue(token)) index++;
      continue;
    }
    bare.push(unquote(token));
  }
  return bare[1];
}

/**
 * The command that verifies a downloaded archive's checksum: the
 * text up to `sha256sum -c -`. The text is bounded by the
 * statement's `;`, so the result is the command and not the run of
 * commands before it. These RUN bodies chain their commands with
 * `;`, which is where the boundary is.
 */
export function extractChecksumVerification(stageBody: string): string | undefined {
  // The lookbehind makes only a segment start attempt the scan, so a
  // long `;`-free body cannot backtrack from every position in it.
  return stageBody.match(/(?<![^;])[^;]*sha256sum -c -/)?.[0].trim();
}

/**
 * The command that assigns a variable: the text up to the next
 * `;`. The name is matched literally, so a variable name that
 * happens to be a regex selects nothing.
 */
export function extractAssignment(stageBody: string, variable: string): string | undefined {
  return stageBody.match(new RegExp(`[^;]*\\b${escapeRegExp(variable)}=[^;]*`))?.[0].trim();
}

/** The `curl` statements of a stage, each bounded by its `;`. */
function curlStatements(stageBody: string): string[] {
  const statements: string[] = [];
  // `curl` as a command: at the start of a line, after a `;`, or
  // right after `RUN`. Not the word inside another command's
  // arguments. The whitespace after each anchor is folded into the
  // anchor so no two quantifiers compete for the same spaces.
  const command = /(?:^[ \t]*|[;]\s*|\bRUN\s+)curl\b/gm;
  for (const match of stageBody.matchAll(command)) {
    const start = (match.index ?? 0) + match[0].length - "curl".length;
    const rest = stageBody.slice(start);
    const end = rest.indexOf(";");
    statements.push(end < 0 ? rest : rest.slice(0, end));
  }
  return statements;
}

/** Splits a command into tokens, keeping the quotes a token carried. */
function tokenize(statement: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  for (const char of statement) {
    if (char === '"') {
      quoted = !quoted;
      current += char;
      continue;
    }
    if (!quoted && /\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** Strips the quotes a token carried. */
function unquote(token: string): string {
  return token.startsWith('"') && token.endsWith('"') ? token.slice(1, -1) : token;
}

/** The options whose value is the next argument. */
const VALUE_OPTIONS = new Set([
  "-o", "--output", "--output-document", "--url",
  "-H", "--header", "-d", "--data", "--data-raw", "--data-binary", "--data-urlencode",
  "-X", "--request", "-A", "--user-agent", "-e", "--referer", "-T", "--upload-file",
  "-w", "--write-out", "-c", "--cookie-jar", "-b", "--cookie", "--cert", "--key",
  "-x", "--proxy", "--connect-timeout", "--max-time", "--retry", "--resolve",
  "--cacert", "--capath", "-E", "-K", "--limit-rate", "--interface", "--config",
  "-F", "--form",
]);

/** Whether the option's value is the file the download is written to. */
function isOutputOption(option: string): boolean {
  if (option === "-o" || option === "--output" || option === "--output-document") return true;
  // A short-option group whose last letter is the output option, as
  // in `-fsSLo PATH`.
  return /^-[A-Za-z]+$/.test(option) && option.endsWith("o");
}

/** Whether the option takes the next argument as its value. */
function takesValue(option: string): boolean {
  if (VALUE_OPTIONS.has(option)) return true;
  return /^-[A-Za-z]+$/.test(option) && option.endsWith("o");
}
