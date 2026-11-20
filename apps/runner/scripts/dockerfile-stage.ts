// Parsing helpers for the runner Dockerfile's build stages.
//
// The node and bun stages each pick a release asset per Docker
// architecture with a shell `case` block, and each is pinned by a
// test. The parsing lives here so a change to the Dockerfile's
// shape (stage rename, continuation style, `esac;` terminator) is
// fixed in one place instead of in a copy per stage.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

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
 * Escapes the regex metacharacters in a stage name, so the name is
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
 * The URL a stage's download command fetches: the first quoted
 * string in the statement that runs `curl`. Pinning the URL rather
 * than the line keeps the check honest when the URL is hard-coded
 * and the variable only appears somewhere else in the command, and
 * it survives a wrapped command.
 */
export function downloadUrl(stageBody: string): string | undefined {
  // `curl` as a command: at the start of a line, after a `;`, or
  // right after `RUN`. Not the word inside another command's
  // arguments.
  const match = stageBody.match(/(?:^|[;]\s*|\bRUN\s+)[ \t]*curl\b/m);
  if (!match || match.index === undefined) return undefined;
  const rest = stageBody.slice(match.index + match[0].length - "curl".length);
  const end = rest.indexOf(";");
  const command = end < 0 ? rest : rest.slice(0, end);
  return command.match(/"([^"]+)"/)?.[1];
}

/**
 * The statement that verifies a downloaded archive's checksum: the
 * text up to `sha256sum -c -`. Matching the statement rather than
 * the line keeps the check honest when the command is wrapped.
 */
export function checksumVerification(stageBody: string): string | undefined {
  return stageBody.match(/[^;]*sha256sum -c -/)?.[0].trim();
}

/**
 * The statement that assigns a variable: the text up to the next
 * `;`. A check on the assignment does not depend on how the command
 * is wrapped.
 */
export function assignment(stageBody: string, variable: string): string | undefined {
  return stageBody.match(new RegExp(`[^;]*\\b${variable}=[^;]*`))?.[0].trim();
}
