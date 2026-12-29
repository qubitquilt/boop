// Type-check the local CLI surface without widening the gate to every
// legacy script in apps/runner/scripts.
//
// The repository's main tsconfig intentionally excludes scripts/. The
// local CLI now owns enough logic there that a scope error there must
// still fail CI. This wrapper runs the targeted TypeScript project and
// fails only for diagnostics in the local CLI's own files. Existing
// diagnostics in older imported script helpers remain outside this gate.

import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const config = path.join(root, "tsconfig.local-cli.json");
const proc = Bun.spawn(
  ["bun", "x", "tsc", "-p", config, "--pretty", "false"],
  { cwd: root, stdout: "pipe", stderr: "pipe" },
);
const [stdout, stderr] = await Promise.all([
  new Response(proc.stdout).text(),
  new Response(proc.stderr).text(),
]);
const output = `${stdout}${stderr}`;
const ownedDiagnostic = output
  .split("\n")
  .some((line) => /^(scripts\/review\.ts|src\/local-cli\/|src\/cli\/)/.test(line));

const globalDiagnostic = output
  .split("\n")
  .some((line) => /^error TS\d+:/.test(line));
if (ownedDiagnostic || globalDiagnostic) {
  console.error(output);
  process.exit(1);
}
if (proc.exitCode !== 0 && !output.includes("error TS")) {
  console.error(output);
  process.exit(proc.exitCode || 1);
}

console.log("local CLI typecheck passed");
