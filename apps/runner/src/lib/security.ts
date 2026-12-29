// Input validators, secret readers, and diff-range derivation.
//
// All inputs that flow into `git` argv or a subprocess env must pass
// through `assertSafeRef` / `assertSafeSha` first. CVE-2017-1000117
// (and friends) lets a branch named `--upload-pack=evil` execute the
// attacker's command on the runner host; the regex below is the
// defense-in-depth gate even though the receiver validates too.
//
// `readSecretFile` reads a Secret-mounted file with mode 0400 and
// returns the trimmed contents. Errors are wrapped with a stable label
// so log triage can distinguish "mount missing" from "permission
// denied" from "empty file".
//
// `reviewRange` derives the diff range every consumer walks. Keeping
// it here, beside the ref asserts it calls, is deliberate: this is the
// single gate that keeps PR-controlled refs out of `git diff` argv.

import type { Ctx, FsLike } from "../types.ts";

// safeRefCharsRegex lists the characters allowed in a refname.
// Structural rules (no leading `-` or `/`, no `..`, no trailing
// `.lock`) are enforced by assertSafeRef itself; the regex catches
// everything else.
export const safeRefCharsRegex = /^[A-Za-z0-9._/-]+$/;

// Hex SHA, 7 to 64 chars (covering SHA-1 and SHA-256). Mirrors the
// receiver's validatePreviousHeadSHA so a SHA in the 8-63 char range
// (legal git short SHAs) does not pass the receiver and fail the runner.
export const safeShaRegex = /^[0-9a-f]{7,64}$/;

// assertSafeRef returns the ref unchanged if it matches the safe
// character set and is at least one character long, otherwise it
// throws. Use this on every PR-controlled string before it reaches
// `git` so a malicious refname becomes a 4xx-shaped runner failure
// instead of a CVE-shaped RCE.
export function assertSafeRef(name: string, value: unknown): string {
  if (typeof value !== "string" || !safeRefCharsRegex.test(value)) {
    throw new Error(`unsafe ${name}: ${JSON.stringify(value)}`);
  }
  // Leading `-` is a flag-injection vector: `git fetch origin
  // --upload-pack=evil` would execute the attacker's command. The
  // regex permits `-` anywhere except the very first character, so
  // we explicitly reject leading `-` here. `^` inside the regex
  // class excludes `-`.
  if (value.startsWith("-")) {
    throw new Error(`unsafe ${name} (leading '-'): ${JSON.stringify(value)}`);
  }
  // Git refnames cannot contain "..", cannot end with ".lock",
  // and cannot have a leading or trailing "/". These are also
  // shape-preserving for git CLI args, so we enforce them at the
  // gate.
  if (value.startsWith("/") || value.endsWith("/")) {
    throw new Error(`unsafe ${name} (leading/trailing '/'): ${JSON.stringify(value)}`);
  }
  if (value.includes("..")) {
    throw new Error(`unsafe ${name} ('..' segment): ${JSON.stringify(value)}`);
  }
  if (value.endsWith(".lock")) {
    throw new Error(`unsafe ${name} ('.lock' suffix): ${JSON.stringify(value)}`);
  }
  return value;
}

// assertSafeSha is the SHA-shaped variant. Used for previousHeadSHA
// before passing to `git fetch origin <sha>`.
export function assertSafeSha(name: string, value: unknown): string {
  if (typeof value !== "string" || !safeShaRegex.test(value)) {
    throw new Error(`unsafe ${name}: ${JSON.stringify(value)}`);
  }
  return value;
}

// reviewRange derives the diff range the review walks. It is the
// coordinate every consumer reads: `base...head` on a first review
// (and on a same-SHA re-review, BOOP-1128), `previousHead...head`
// on a re-review the checkpoint gate permitted to narrow.
//
// BOOP-358: there is exactly one range now. The two-dot form
// (`base..head`) is gone — it is a tree compare, not a diff against
// the common ancestor, so it reports every divergence between the two
// tips. On a clone that cannot find the merge base it turned a
// one-file PR into 8,900 changed files, and the review that followed
// reviewed all of them. A base that cannot be established now refuses
// the run (ADR-RETRO-C-01) instead of widening it.
//
// The asserts stay armed on every path, including a caller-pinned
// `ctx.diffRange`: a pinned range plus an unsafe base ref must still
// throw, or the scope would be built from a ref that never reached
// the assert.
//
// This is the single gate that keeps PR-controlled refs out of
// `git diff` argv. The scope that CONSUMES this range lives in
// `diff_scope.ts`.
export function reviewRange(ctx: Partial<Ctx> | undefined | null): string | undefined {
  const { diffRange, reviewNumber, previousHeadSha, prBaseRef, prHeadSha, checkpointAllowsNarrowing } = ctx ?? {};
  // BOOP-301: only an explicit `true` from the checkpoint gate permits
  // narrowing. Absent is the fail-closed answer: a resumed pod whose
  // `checkpoint` sub-stage was already recorded skips the stage and
  // never sets the field, and an old caller that never ran the gate must
  // not inherit the pre-ticket delta either. Both review full.
  const narrowed = checkpointAllowsNarrowing === true;
  let fromCoords: string | undefined;
  if (prBaseRef && prHeadSha) {
    const baseRef = assertSafeRef("PR_BASE_REF", prBaseRef);
    assertSafeSha("PR_HEAD_SHA", prHeadSha);
    // BOOP-1128: a same-SHA anchor would produce an empty
    // `previousHead...head` diff on a re-review of an unchanged
    // commit, which the summary then reads as a clean all-clear.
    // Review the full base...head range instead.
    if (
      typeof reviewNumber === "number" &&
      reviewNumber > 1 &&
      previousHeadSha &&
      previousHeadSha !== prHeadSha
    ) {
      // Validate even when the gate refused to narrow: a PR-controlled
      // SHA must never reach git argv on any path, used or not.
      assertSafeSha("PR_PREVIOUS_HEAD_SHA", previousHeadSha);
      fromCoords = narrowed
        ? `${previousHeadSha}...${prHeadSha}`
        : `${baseRef}...${prHeadSha}`;
    } else {
      fromCoords = `${baseRef}...${prHeadSha}`;
    }
  }
  if (typeof diffRange === "string" && diffRange) {
    return diffRange;
  }
  return fromCoords;
}

export function shortSha(s: string | null | undefined): string {
  return s && s.length >= 7 ? s.slice(0, 7) : (s || "");
}

// readSecretFile reads a Secret-mounted file with mode 0400 and
// returns the trimmed contents. Errors are wrapped with a stable
// label so log triage can distinguish "mount missing" from
// "permission denied" from "empty file".
export async function readSecretFile(
  label: string,
  path: string,
  fs: Pick<FsLike, "readFile">,
): Promise<string> {
  if (!path) {
    throw new Error(`missing secret mount path for ${label}`);
  }
  let raw: string | Buffer;
  try {
    raw = await fs.readFile(path, "utf8");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`read ${label} at ${path}: ${msg}`);
  }
  // Secrets must be non-empty. A zero-byte file usually means the
  // mount is broken (SubPath typo, missing Secret, wrong key name)
  // — better to fail loud than to authenticate with an empty key.
  const trimmed = String(raw).trimEnd();
  if (trimmed.length === 0) {
    throw new Error(`empty ${label} at ${path}`);
  }
  return trimmed;
}
