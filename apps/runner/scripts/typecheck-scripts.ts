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

/** Diagnostics from tsc output that are not covered by KNOWN_DEBT. */
export function unownedDiagnostics(output: string): string[] {
  return output
    .split("\n")
    .filter((line) => /error TS\d+:/.test(line))
    .filter((line) => {
      const file = /^([^(]+)\(\d+,\d+\): error/.exec(line)?.[1];
      return file === undefined || !(file in KNOWN_DEBT);
    });
}

if (import.meta.main) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const config = path.join(root, "tsconfig.scripts.json");
  const proc = spawnSync("bun", ["x", "tsc", "-p", config, "--pretty", "false"], {
    cwd: root,
    encoding: "utf8",
  });
  const output = `${proc.stdout}${proc.stderr}`;
  const bad = unownedDiagnostics(output);
  if (bad.length > 0 || (proc.status !== 0 && !output.includes("error TS"))) {
    console.error(bad.length > 0 ? bad.join("\n") : output);
    process.exit(1);
  }
  console.log("scripts typecheck passed");
}
