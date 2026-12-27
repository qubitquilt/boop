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
  VerificationReceipt,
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
 *
 * `override` is the configured scratch directory. It wins when it is
 * set, so a local run can put the scripts somewhere writable on a
 * workstation instead of beside the checkout.
 */
export function verificationScratchDir(repoDir: string, override?: string): string {
  if (override && override.trim()) {
    const resolved = path.resolve(override.trim());
    // The auto-fixer stages with `git add -A`, so a script written
    // INSIDE the work tree would be committed with the fix. An
    // override that points there is refused: the default is the only
    // place a script may be written.
    const root = path.resolve(repoDir);
    if (resolved === root || resolved.startsWith(root + path.sep)) {
      throw new Error(
        `verification script: the scratch directory must not be inside the work tree: ${resolved}`,
      );
    }
    return resolved;
  }
  return path.join(path.dirname(path.resolve(repoDir)), ".boop", "verify");
}

/**
 * shellQuote renders a path as ONE shell word.
 *
 * The script path carries the repo directory, and a repo directory
 * with a space in it split the command line into three words: the
 * script never ran, and the receipt said the script exited 127.
 */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * refused is the receipt for a script the runner never ran, and the
 * log line that says so.
 *
 * The receipt carries the reason into the artifact. The log carries
 * it to the operator: a script the guard refused, an interpreter
 * outside the allowed set, a write that failed — none of them is
 * visible in the run log otherwise, and a check that silently did
 * not happen looks like a check that passed.
 */
function refused(
  receipt: VerificationReceipt,
  deps: Deps,
  reason: string,
): VerificationReceipt {
  deps.errlog?.("verify", "the script was not run", { reason });
  return { ...receipt, reason };
}

/**
 * isExitCodeName reports whether an error name IS the command's exit
 * code.
 *
 * The shell runner reports a failing command's exit code as the error
 * name (the production execFile rejects with the numeric code on
 * `error.code`), so a name that is all digits means the command RAN
 * and exited. Every other name means it did not run to completion.
 */
function isExitCodeName(errorName: string): boolean {
  return /^\d+$/.test(errorName);
}

/**
 * runVerification executes one script and returns the receipt.
 *
 * The return type is the receipt the finding keeps — a
 * `VerificationReceipt`, which by type carries no script. The script
 * is dropped here, at the boundary where it stops being useful, so
 * no caller has to strip it.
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
): Promise<VerificationReceipt> {
  const pending = finding.verification;
  const description = pending?.description ?? "";
  const interpreter = pending?.interpreter ?? "sh";
  const script = pending?.script ?? "";
  const receipt: VerificationReceipt = { description, interpreter, status: "unverified" };

  if (!script) {
    return { ...receipt, reason: "the expert supplied no script" };
  }
  const runner = VERIFICATION_INTERPRETERS[interpreter];
  if (!runner) {
    return refused(
      receipt,
      deps,
      `the interpreter '${interpreter}' is outside the allowed set`,
    );
  }
  const repoDir = deps.paths?.repoDir || ctx.repoDir;
  if (!repoDir) {
    return { ...receipt, reason: "no work tree to run in" };
  }
  try {
    assertSafeScript(script);
  } catch (err) {
    return refused(
      receipt,
      deps,
      String(err instanceof Error ? err.message : err).slice(0, 200),
    );
  }
  if (!deps.fs || !deps.execFile) {
    return refused(receipt, deps, "no filesystem or shell to run the script");
  }

  let scratch: string;
  try {
    scratch = verificationScratchDir(repoDir, ctx.verificationScratchDir);
  } catch (err) {
    // A scratch directory inside the work tree is refused, and the
    // refusal is a receipt, not a throw: the runner never throws out
    // of a verification.
    return refused(
      receipt,
      deps,
      String(err instanceof Error ? err.message : err).slice(0, 200),
    );
  }
  // The id alone is not a unique name: two experts can both call a
  // finding "F1", and the second script would overwrite the first.
  const scriptPath = path.join(
    scratch,
    `${sanitizeFileName(finding.expert || "expert")}-${sanitizeFileName(finding.id)}.script`,
  );
  try {
    await deps.fs.mkdir(scratch, { recursive: true });
    await deps.fs.writeFile(scriptPath, script, { mode: 0o700 });
  } catch (err) {
    return refused(
      receipt,
      deps,
      `the script could not be written: ${String(err instanceof Error ? err.message : err).slice(0, 120)}`,
    );
  }

  let result: Awaited<ReturnType<typeof runGuardedShellCommand>>;
  try {
    result = await runGuardedShellCommand(
      deps.execFile,
      repoDir,
      `${runner} ${shellQuote(scriptPath)}`,
      { timeoutMs: VERIFICATION_TIMEOUT_MS, outputCapBytes: VERIFICATION_OUTPUT_CAP_BYTES },
      "review",
    );
  } catch (err) {
    return refused(
      receipt,
      deps,
      `the script could not be run: ${String(err instanceof Error ? err.message : err).slice(0, 120)}`,
    );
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
  if (result.errorName !== null && !isExitCodeName(result.errorName)) {
    deps.errlog?.("verify", "the script did not run to completion", {
      id: finding.id,
      reason: result.errorName,
    });
    // The command did not run to completion. A script killed for
    // printing more than the output cap reports exit code 0, so the
    // exit code alone would read as a pass — and a receipt that says
    // "confirmed" for a check that never finished is the one outcome
    // the receipt must never carry.
    return {
      ...receipt,
      exitCode: result.exitCode,
      reason: `the script could not complete: ${result.errorName}`,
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
      deps.errlog?.("verify", "the per-expert verification budget was spent", {
        id: f.id,
        budget: VERIFICATION_MAX_PER_EXPERT,
      });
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
    // Every receipt is logged like every other stage outcome: a
    // script that ran and confirmed leaves no errlog line, and
    // without this the run log cannot tell "checked and passed"
    // from "never asked" (the #677 live-run gap). The message is
    // status-neutral on purpose: refusal paths also land here, and
    // the fields carry the distinction (exitCode present means the
    // script ran; reason says why it did not confirm).
    deps.log?.("verify", "verification script outcome", {
      id: f.id,
      status: receipt.status,
      ...(receipt.exitCode !== undefined ? { exitCode: receipt.exitCode } : {}),
      ...(receipt.reason ? { reason: receipt.reason } : {}),
    });
    // The receipt is a VerificationReceipt: the script is already
    // gone at the type, not stripped here.
    out.push({ ...f, verification: receipt });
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
