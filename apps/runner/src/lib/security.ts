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
// `reviewRange` and `reviewRangeCandidates` derive the diff range every
// consumer walks (BOOP-297 added the multi-range form). Keeping them
// here, beside the ref asserts they call, is deliberate: this is the
// single gate that keeps PR-controlled refs out of `git diff` argv.

import type { Ctx, FsLike } from "../types.ts";

// safeRefCharsRegex lists the characters allowed in a refname.
// Structural rules (no leading `-` or `/`, no `..`, no trailing
// `.lock`) are enforced by assertSafeRef itself; the regex catches
// everything else.
export const safeRefCharsRegex = /^[A-Za-z0-9._/-]+$/;

// Hex SHA, 7 to 40 chars. Mirrors the receiver's validatePreviousHeadSHA
// so a SHA in the 8-39 char range (legal git short SHAs) does not pass
// the receiver and fail the runner.
export const safeShaRegex = /^[0-9a-f]{7,40}$/;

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

// reviewRange is the single-range convenience over
// reviewRangeCandidates: the first candidate, which is the range the
// prompt text, the git_diff tool, and the decisions fingerprint all
// quote. Defining it as the first candidate — rather than re-deriving
// the coordinates — keeps precedence and ref validation structurally
// identical between the two: a caller-pinned `ctx.diffRange` leads in
// both, and an unsafe ref throws in both even on the pinned path.
//
// On a re-review (reviewNumber > 1 with a previousHeadSha) the range is
// `previousHeadSha...prHeadSha`; on a first review it is
// `prBaseRef...prHeadSha`. Returns undefined when nothing is pinned and
// the coordinates are absent; a non-empty caller-pinned
// `ctx.diffRange` is returned on its own.
export function reviewRange(ctx: Partial<Ctx> | undefined | null): string | undefined {
  return reviewRangeCandidates(ctx)[0];
}

// reviewRangeCandidates is the multi-range form of reviewRange, for the
// consumers that CAN fall back. The first entry is the same range every
// prompt and tool already quotes; the second is the two-dot direct
// compare, which resolves without a merge base and so survives a
// shallow clone. BOOP-297: the selection collector, the run-stats diff
// shape, and `bun run review --preview` all derive their range here, so
// a dry run cannot disagree with the real run about what was in scope.
// Every component passes through the public asserts — this is the
// single gate that keeps PR-controlled refs out of `git diff` argv.
//
// A caller-supplied `ctx.diffRange` leads when set (and non-empty).
export function reviewRangeCandidates(
  ctx: Partial<Ctx> | undefined | null,
): string[] {
  const { diffRange, reviewNumber, previousHeadSha, prBaseRef, prHeadSha, checkpointAllowsNarrowing } = ctx ?? {};
  // BOOP-301: only an explicit `true` from the checkpoint gate permits
  // narrowing. Absent is the fail-closed answer: a resumed pod whose
  // `checkpoint` sub-stage was already recorded skips the stage and
  // never sets the field, and an old caller that never ran the gate must
  // not inherit the pre-ticket delta either. Both review full.
  const narrowed = checkpointAllowsNarrowing === true;
  const fromCoords: string[] = [];
  if (prBaseRef && prHeadSha) {
    const baseRef = assertSafeRef("PR_BASE_REF", prBaseRef);
    assertSafeSha("PR_HEAD_SHA", prHeadSha);
    if (typeof reviewNumber === "number" && reviewNumber > 1 && previousHeadSha) {
      // Validate even when the gate refused to narrow: a PR-controlled
      // SHA must never reach git argv on any path, used or not.
      assertSafeSha("PR_PREVIOUS_HEAD_SHA", previousHeadSha);
      if (narrowed) {
        fromCoords.push(
          `${previousHeadSha}...${prHeadSha}`,
          `${previousHeadSha}..${prHeadSha}`,
        );
      } else {
        fromCoords.push(`${baseRef}...${prHeadSha}`, `${baseRef}..${prHeadSha}`);
      }
    } else {
      fromCoords.push(`${baseRef}...${prHeadSha}`, `${baseRef}..${prHeadSha}`);
    }
  }
  if (typeof diffRange === "string" && diffRange && diffRange !== fromCoords[0]) {
    return [diffRange, ...fromCoords];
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
  fs: FsLike,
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
  const trimmed = String(raw).replace(/\s+$/u, "");
  if (trimmed.length === 0) {
    throw new Error(`empty ${label} at ${path}`);
  }
  return trimmed;
}
