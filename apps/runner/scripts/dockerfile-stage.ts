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
