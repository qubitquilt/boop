// BOOP-320: the verification runner.
//
// A finding can carry a script the expert wrote to check it. The
// runner executes the script under the same guard the `run_command`
// tool uses, and records the outcome as a receipt on the finding.
//
// The script is PR-derived content: the expert wrote it after reading
// the diff. The guard is the containment — the same denylist, the
// same cwd, the same timeout, the same output cap — so a script is
// strictly less capable than the `run_command` tool the model already
// holds. The pod's egress remains the outer containment.
//
// The script never rides on the finding. What survives is the
// receipt: what the script checked, whether it passed, and a capped
// excerpt of what it printed. The excerpt never reaches a prompt —
// it lives in the findings artifact.

import path from "node:path";
import {
  assertSafeScript,
  runGuardedShellCommand,
  VERIFICATION_OUTPUT_CAP_BYTES,
  VERIFICATION_RECEIPT_OUTPUT_CHARS,
  VERIFICATION_TIMEOUT_MS,
} from "./tools.ts";
import type {
  Ctx,
  Deps,
  Finding,
  Verification,
} from "../types.ts";

/**
 * The interpreters a verification script may run under, and how each
 * is invoked. A closed set: the command line is never model-chosen,
 * only the script's body is. An interpreter outside the set leaves
 * the finding unverified.
 */
export const VERIFICATION_INTERPRETERS: Record<string, string> = {
  sh: "sh",
  python3: "python3",
};

/**
 * verificationScratchDir is where a script is written.
 *
 * A sibling of the work tree, never inside it: the auto-fixer stages
 * with `git add -A`, so a script left in the work tree would be
 * committed with the fix. The pod's root filesystem is read-only, so
 * the writable area is the one the work tree lives in.
 */
export function verificationScratchDir(repoDir: string): string {
  return path.join(path.dirname(path.resolve(repoDir)), ".boop", "verify");
}

/**
 * runVerification executes one script and returns the receipt.
 *
 * Never throws: a refusal, a timeout, a missing interpreter, or a
 * write failure all produce an "unverified" receipt with a reason. A
 * finding that was not confirmed is not trusted as Blocking, so the
 * failure modes must be visible rather than fatal.
 */
export async function runVerification(
  finding: Finding,
  ctx: Ctx,
  deps: Deps,
): Promise<Verification> {
  const pending = finding.verification;
  const description = pending?.description ?? "";
  const interpreter = pending?.interpreter ?? "sh";
  const script = pending?.script ?? "";
  const receipt: Verification = { description, interpreter, status: "unverified" };

  if (!script) {
    return { ...receipt, reason: "the expert supplied no script" };
  }
  const runner = VERIFICATION_INTERPRETERS[interpreter];
  if (!runner) {
    return {
      ...receipt,
      reason: `the interpreter '${interpreter}' is outside the allowed set`,
    };
  }
  const repoDir = deps.paths?.repoDir || ctx.repoDir;
  if (!repoDir) {
    return { ...receipt, reason: "no work tree to run in" };
  }
  try {
    assertSafeScript(script);
  } catch (err) {
    return {
      ...receipt,
      reason: String(err instanceof Error ? err.message : err).slice(0, 200),
    };
  }
  if (!deps.fs || !deps.execFile) {
    return { ...receipt, reason: "no filesystem or shell to run the script" };
  }

  const scratch = verificationScratchDir(repoDir);
  const scriptPath = path.join(scratch, `${sanitizeFileName(finding.id)}.script`);
  try {
    await deps.fs.mkdir(scratch, { recursive: true });
    await deps.fs.writeFile(scriptPath, script, { mode: 0o700 });
  } catch (err) {
    return {
      ...receipt,
      reason: `the script could not be written: ${String(err instanceof Error ? err.message : err).slice(0, 120)}`,
    };
  }

  let result: Awaited<ReturnType<typeof runGuardedShellCommand>>;
  try {
    result = await runGuardedShellCommand(
      deps.execFile,
      repoDir,
      `${runner} ${scriptPath}`,
      { timeoutMs: VERIFICATION_TIMEOUT_MS, outputCapBytes: VERIFICATION_OUTPUT_CAP_BYTES },
      "review",
    );
  } catch (err) {
    return {
      ...receipt,
      reason: `the script could not be run: ${String(err instanceof Error ? err.message : err).slice(0, 120)}`,
    };
  } finally {
    // The script is not part of the receipt and must not be left in
    // the tree.
    try {
      await deps.fs.unlink(scriptPath);
    } catch {
      // A leftover file in the scratch directory is harmless: it is
      // outside the work tree, so the auto-fixer never stages it.
    }
  }

  const output = `${result.stdout}${result.stderr}`.slice(
    0,
    VERIFICATION_RECEIPT_OUTPUT_CHARS,
  );
  if (result.errorName === "timeout") {
    return {
      ...receipt,
      exitCode: result.exitCode,
      reason: "the script timed out",
      output,
    };
  }
  if (result.exitCode === 0) {
    return { ...receipt, status: "confirmed", exitCode: 0, output };
  }
  return {
    ...receipt,
    exitCode: result.exitCode,
    reason: `the script exited ${result.exitCode}`,
    output,
  };
}

/**
 * How many scripts one expert pass may run. A pass is a model call
 * with its own timeout, and each script has its own; without a cap a
 * chatty expert could spend the whole budget on verification.
 */
export const VERIFICATION_MAX_PER_EXPERT = 3;

/**
 * verifyFindings runs the verification script every finding carries
 * and returns the findings with their receipts attached.
 *
 * The script is dropped once it has run: the receipt is what the
 * finding keeps.
 */
export async function verifyFindings(
  findings: Finding[],
  ctx: Ctx,
  deps: Deps,
): Promise<Finding[]> {
  const out: Finding[] = [];
  let ran = 0;
  for (const f of findings) {
    if (!f.verification?.script) {
      out.push(f);
      continue;
    }
    if (ran >= VERIFICATION_MAX_PER_EXPERT) {
      const { script: _script, ...rest } = f.verification;
      out.push({
        ...f,
        verification: {
          ...rest,
          status: "unverified",
          reason: `the per-expert budget of ${VERIFICATION_MAX_PER_EXPERT} verification scripts was spent`,
        },
      });
      continue;
    }
    ran++;
    const receipt = await runVerification(f, ctx, deps);
    const { script: _script, ...rest } = receipt;
    out.push({ ...f, verification: rest });
  }
  return out;
}

/** A finding id is model-written, so it is not a safe file name. */
function sanitizeFileName(id: string): string {
  return (
    String(id)
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .slice(0, 64) || "finding"
  );
}
