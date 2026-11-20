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
  /** The stage without the case block: what the build does with the asset. */
  consumer: string;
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
  return { body, architectureCase, consumer: withoutArchitectureCase(body, architectureCase) };
}

/**
 * Every URL the stage's `curl` commands fetch: the quoted string
 * of each command that runs curl. The list, not the first entry:
 * a stage that downloads an archive and a checksum file has two,
 * and which one comes first is not a property worth pinning.
 */
export function extractDownloadUrls(stageBody: string): string[] {
  const urls: string[] = [];
  // `curl` as a command: at the start of a line, after a `;`, or
  // right after `RUN`. Not the word inside another command's
  // arguments.
  const command = /(^|[;]\s*|\bRUN\s+)[ \t]*curl\b/gm;
  for (const match of stageBody.matchAll(command)) {
    const start = (match.index ?? 0) + match[0].length - "curl".length;
    const rest = stageBody.slice(start);
    const end = rest.indexOf(";");
    const statement = end < 0 ? rest : rest.slice(0, end);
    const url = statement.match(/"([^"]+)"/)?.[1];
    if (url) urls.push(url);
  }
  return urls;
}

/**
 * The command that verifies a downloaded archive's checksum: the
 * text up to `sha256sum -c -`. The text is bounded by the
 * statement's `;`, so the result is the command and not the run of
 * commands before it. These RUN bodies chain their commands with
 * `;`, which is where the boundary is.
 */
export function extractChecksumVerification(stageBody: string): string | undefined {
  return stageBody.match(/[^;]*sha256sum -c -/)?.[0].trim();
}

/**
 * The command that assigns a variable: the text up to the next
 * `;`. The name is matched literally, so a variable name that
 * happens to be a regex selects nothing.
 */
export function extractAssignment(stageBody: string, variable: string): string | undefined {
  return stageBody.match(new RegExp(`[^;]*\\b${escapeRegExp(variable)}=[^;]*`))?.[0].trim();
}
