// BOOP-568: what the runner's sandbox cannot do.
//
// The runner can run under gVisor, a userspace kernel. One thing does
// not work there: a nested container. A tenant's test may need a
// container runtime of its own (`docker run`, `podman`, a compose
// file), and under gVisor that test cannot run.
//
// The failure mode this module exists to prevent is silence. A test
// that fails under the sandbox looks exactly like a test that fails
// because the code is wrong, and the tenant reads the second one. So
// when the runner knows two things — it is under gVisor, and the
// tenant's setup manifest declares a test that needs a container
// runtime — it says so, in the block the narrator reads and the
// summary carries.
//
// The detection is deliberately cheap and never throws: a runner that
// cannot read /proc runs the review as it always did.

import { readFileSync } from "node:fs";

import type { SetupManifest } from "./setup.ts";

/**
 * The sandbox runtimes the runner knows about. The only question the
 * runner asks is "am I under gVisor": `/proc/version` reports the
 * host's kernel, so a runtime that is not gVisor cannot be told apart
 * from any other, and does not need to be.
 */
export type SandboxRuntime = "gvisor" | "other";

/** The commands that need a nested container runtime. */
const CONTAINER_RUNTIME_PATTERN =
  /\b(docker|podman|nerdctl|containerd|docker-compose|docker compose)\b/i;

/**
 * readProcVersion reads the kernel version string. The file access
 * lives here, behind this module's boundary: a caller asks what
 * runtime it is under, and the module owns the read. A path that
 * cannot be read is not an error: it means "not gVisor".
 */
export function readProcVersion(path = "/proc/version"): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * detectSandboxRuntime reads the runtime the process is running
 * under. gVisor's `runsc` reports itself in the kernel version
 * string, so `/proc/version` is the signal; every other kernel reads
 * as `other`, and both mean "not gVisor".
 *
 * The reader is a parameter so the rule can be tested without a
 * sandbox, and it defaults to this module's own read of /proc, so a
 * caller never has to reach for the filesystem itself.
 */
export function detectSandboxRuntime(
  readFile: (path: string) => string | undefined = readProcVersion,
): SandboxRuntime {
  const version = readFile("/proc/version");
  if (!version) return "other";
  if (/gvisor|runsc/i.test(version)) return "gvisor";
  return "other";
}

/**
 * testStepsNeedingContainerRuntime names the manifest's test steps
 * that need a nested container runtime. A step is named by its name
 * and its command, so the message can point at the exact step.
 */
export function testStepsNeedingContainerRuntime(
  manifest: SetupManifest,
): { name: string; run: string }[] {
  return manifest.test
    .filter((step) => CONTAINER_RUNTIME_PATTERN.test(step.run))
    .map((step) => ({ name: step.name, run: step.run }));
}

/**
 * sandboxTestPathWarning returns the line the runner adds to the
 * available-tests block when the sandbox cannot run one of the
 * tenant's tests. It returns an empty string when there is nothing
 * to say: no sandbox, no container-runtime test, or no manifest.
 */
export function sandboxTestPathWarning(
  runtime: SandboxRuntime,
  manifest: SetupManifest | undefined,
): string {
  if (runtime !== "gvisor" || !manifest) return "";
  const steps = testStepsNeedingContainerRuntime(manifest);
  if (steps.length === 0) return "";
  const names = steps.map((step) => step.name).join(", ");
  return [
    `<sandbox-note>`,
    `This review runs under gVisor, a userspace kernel. Nested containers do not work there, so the test step(s) "${names}" cannot run in this environment.`,
    `If such a test fails, the sandbox is the reason: report it as an environment limitation, not as a defect in the change.`,
    `</sandbox-note>`,
  ].join("\n");
}
