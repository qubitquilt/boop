// #1309: type-check scripts/ so a type error in a script that CI or a
// runbook runs fails the gate. The test runner strips types without
// checking them, and tsconfig.json excludes scripts/, so before this a
// scope error in scripts/gvisor-compat.ts reached main with CI green.
//
// Every non-test script is in tsconfig.scripts.json. The files below
// still carry type errors that predate the gate (96 across the scripts
// project when measured, mostly strictness). They are the only files
// whose diagnostics are tolerated. A diagnostic anywhere else, or one
// with no file, fails. Fixing a file means deleting its entry.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const KNOWN_DEBT: Record<string, string> = {
  "scripts/artifact-octokit.ts": "test double typed with unknown args; imported by review.ts",
  "scripts/artifact-writer.ts": "never-narrowing and spread typing in the writer",
  "scripts/build-local-cli.ts": "uses Bun globals; @types/bun is not installed",
  "scripts/gen-skill-index.ts": "noUncheckedIndexedAccess strictness",
  "scripts/retro-offline.ts": "optional env values passed as string",
  "scripts/review-all.ts": "noUncheckedIndexedAccess strictness",
  "scripts/typecheck-local-cli.ts": "uses Bun globals; @types/bun is not installed",
};

/** Diagnostics from tsc output that are not covered by knownDebt. */
export function unownedDiagnostics(
  output: string,
  knownDebt: Record<string, string> = KNOWN_DEBT,
): string[] {
  return output
    .split("\n")
    .filter((line) => /error TS\d+:/.test(line))
    .filter((line) => {
      const file = /^([^(]+)\(\d+,\d+\): error/.exec(line)?.[1];
      return file === undefined || !(file in knownDebt);
    });
}

/**
 * The gate's verdict over tsc's exit status and output. It fails on any
 * diagnostic outside knownDebt, and on a non-zero exit that printed no
 * diagnostic at all (a crashed or unspawnable tsc must not read as a pass).
 */
export function gateVerdict(
  status: number | null,
  output: string,
  options?: { spawnError?: string; knownDebt?: Record<string, string> },
): { ok: boolean; report: string } {
  const bad = unownedDiagnostics(output, options?.knownDebt);
  if (bad.length > 0) return { ok: false, report: bad.join("\n") };
  if (status !== 0 && !output.includes("error TS")) {
    return {
      ok: false,
      report: options?.spawnError || output || `tsc exited with status ${status}`,
    };
  }
  return { ok: true, report: "" };
}

if (import.meta.main) {
  // An optional config path lets the test check a copy of a script in
  // a temp directory instead of editing the checked-in source.
  const config = process.argv[2]
    ? path.resolve(process.argv[2])
    : path.join(fileURLToPath(new URL("..", import.meta.url)), "tsconfig.scripts.json");
  // Spawn this script's own runtime (an absolute path) rather than
  // resolving "bun" through the ambient PATH.
  const proc = spawnSync(process.execPath, ["x", "tsc", "-p", config, "--pretty", "false"], {
    cwd: path.dirname(config),
    encoding: "utf8",
    timeout: 120_000,
  });
  const verdict = gateVerdict(proc.status, `${proc.stdout ?? ""}${proc.stderr ?? ""}`, {
    spawnError: proc.error?.message,
  });
  if (!verdict.ok) {
    console.error(verdict.report);
    process.exit(1);
  }
  console.log("scripts typecheck passed");
}
