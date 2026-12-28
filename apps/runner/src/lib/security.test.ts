import { test } from "node:test";
import assert from "node:assert/strict";

import {
  safeRefCharsRegex,
  safeShaRegex,
  assertSafeRef,
  assertSafeSha,
  reviewRange,
  shortSha,
  readSecretFile,
} from "./security.ts";

// H1: every refname the runner passes to `git` must be validated
// against a strict regex. A branch named `--upload-pack=evil` would
// otherwise let git execute the attacker's command (CVE-2017-1000117).
// These cases pin the contract: empty, control chars, leading
// dashes, double-dots, slashes at the boundary, lock suffixes —
// all rejected; ordinary refs accepted unchanged.
test("safeRefCharsRegex and safeShaRegex expose the exact patterns", () => {
  assert.equal(safeRefCharsRegex.source, "^[A-Za-z0-9._/-]+$");
  assert.equal(safeShaRegex.source, "^[0-9a-f]{7,64}$");
});

test("assertSafeRef accepts ordinary refs", () => {
  for (const ref of ["main", "develop", "feature/foo-bar", "v1.2.3", "user/alice/branch_42"]) {
    assert.equal(assertSafeRef("ref", ref), ref);
  }
});

test("assertSafeRef rejects CVE-2017-1000117 shapes", () => {
  for (const ref of [
    "",
    "--upload-pack=evil",
    "-x",
    "-",
    "--",
    "../etc/passwd",
    "main --upload-pack=evil",
    "main\n",
    "main\revil",
    "main;rm -rf /",
    "main|cat /etc/passwd",
    "main$IFS",
    "main`evil`",
    "/main",
    "main/",
    "main..branch",
    "main.lock",
    "main\u0000branch",
    "main branch",
    "main*",
  ]) {
    assert.throws(
      () => assertSafeRef("ref", ref),
      /unsafe ref/,
      `expected reject: ${JSON.stringify(ref)}`,
    );
  }
});

test("assertSafeRef returns the input when safe (identity round-trip)", () => {
  assert.equal(assertSafeRef("base", "main"), "main");
  assert.equal(assertSafeRef("base", "feature/x.y_z-1"), "feature/x.y_z-1");
});

test("assertSafeSha accepts git SHAs only", () => {
  for (const sha of [
    "abc1234",
    "87bcc09abcdef0123456789abcdef0123456789a",
    "0123456789abcdef0123456789abcdef01234567",
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  ]) {
    assert.equal(assertSafeSha("sha", sha), sha);
  }
});

test("assertSafeSha rejects non-SHA input", () => {
  for (const sha of [
    "",
    "abc123",
    "not-a-sha",
    "ZZZ1234",
    "a".repeat(65),
    "A".repeat(64),
    "../etc/passwd",
    "main",
  ]) {
    assert.throws(
      () => assertSafeSha("sha", sha),
      /unsafe sha/,
      `expected reject: ${JSON.stringify(sha)}`,
    );
  }
});

test("shortSha preserves short and trims long", () => {
  assert.equal(shortSha(""), "");
  assert.equal(shortSha(null), "");
  assert.equal(shortSha("abc"), "abc");
  assert.equal(shortSha("abc1234"), "abc1234");
  assert.equal(shortSha("abc1234567890"), "abc1234");
});

// --- reviewRange ---------------------------------------------------------
// The one gate that resolves `git diff <range>` for every consumer
// (prompt text + git_diff tool). Pins base...head on first reviews,
// previousHead...head on re-reviews, undefined when the refs are
// absent, and a throw on any ref that fails the public asserts.
const VALID_HEAD = "0123456789abcdef0123456789abcdef01234567";
const VALID_PREV = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

test("reviewRange returns base...head on first reviews", () => {
  assert.equal(
    reviewRange({ reviewNumber: 1, prBaseRef: "main", prHeadSha: VALID_HEAD }),
    `main...${VALID_HEAD}`,
  );
});

test("reviewRange returns previousHead...head on re-reviews", () => {
  assert.equal(
    reviewRange({
      reviewNumber: 2,
      previousHeadSha: VALID_PREV,
      prBaseRef: "main",
      prHeadSha: VALID_HEAD,
      checkpointAllowsNarrowing: true,
    }),
    `${VALID_PREV}...${VALID_HEAD}`,
  );
});

test("reviewRange reviews full when previousHeadSha equals prHeadSha (BOOP-1128)", () => {
  // A same-SHA re-review of an unchanged commit would otherwise walk an
  // empty previous...head diff and post a false all-clear. Defense in
  // depth for the receiver's anchor skip: any caller must get full range.
  assert.equal(
    reviewRange({
      reviewNumber: 2,
      previousHeadSha: VALID_HEAD,
      prBaseRef: "main",
      prHeadSha: VALID_HEAD,
      checkpointAllowsNarrowing: true,
    }),
    `main...${VALID_HEAD}`,
  );
  // Also when the checkpoint gate refused to narrow (same answer).
  assert.equal(
    reviewRange({
      reviewNumber: 3,
      previousHeadSha: VALID_HEAD,
      prBaseRef: "main",
      prHeadSha: VALID_HEAD,
      checkpointAllowsNarrowing: false,
    }),
    `main...${VALID_HEAD}`,
  );
});

test("reviewRange ignores previousHeadSha below reviewNumber 2", () => {
  assert.equal(
    reviewRange({ reviewNumber: 1, previousHeadSha: VALID_PREV, prBaseRef: "main", prHeadSha: VALID_HEAD }),
    `main...${VALID_HEAD}`,
  );
});

test("reviewRange reviews full when the BOOP-301 checkpoint gate refused to narrow", () => {
  assert.equal(
    reviewRange({
      reviewNumber: 2,
      previousHeadSha: VALID_PREV,
      prBaseRef: "main",
      prHeadSha: VALID_HEAD,
      checkpointAllowsNarrowing: false,
    }),
    `main...${VALID_HEAD}`,
  );
});

test("an absent checkpoint verdict narrows nothing (resume path)", () => {
  // A resumed pod restores state.sub, not ctx, so the checkpoint stage
  // is skipped and the field stays unset. That must review full.
  const resumed = {
    reviewNumber: 2,
    previousHeadSha: VALID_PREV,
    prBaseRef: "main",
    prHeadSha: VALID_HEAD,
  };
  assert.equal(reviewRange(resumed), `main...${VALID_HEAD}`);
});

test("reviewRange never produces the two-dot form (BOOP-358)", () => {
  // The two-dot form is a tree compare, not a diff against the common
  // ancestor. On a clone that cannot find the merge base it turned a
  // one-file PR into 8,900 changed files, and the review that
  // followed reviewed all of them. A base that cannot be established
  // refuses the run instead (ADR-RETRO-C-01).
  for (const ctx of [
    { reviewNumber: 1, prBaseRef: "main", prHeadSha: VALID_HEAD },
    { reviewNumber: 2, previousHeadSha: VALID_PREV, prBaseRef: "main", prHeadSha: VALID_HEAD, checkpointAllowsNarrowing: true },
    { reviewNumber: 2, previousHeadSha: VALID_PREV, prBaseRef: "main", prHeadSha: VALID_HEAD, checkpointAllowsNarrowing: false },
  ]) {
    const range = reviewRange(ctx);
    assert.ok(range, "the range must be derivable");
    const sides = range.split("...");
    assert.equal(sides.length, 2, `the range must have one three-dot separator: ${range}`);
    for (const side of sides) {
      assert.ok(!side.includes(".."), `the range must not be two-dot: ${range}`);
    }
  }
});

test("reviewRange returns undefined without baseRef or prHeadSha", () => {
  assert.equal(reviewRange({}), undefined);
  assert.equal(reviewRange({ prBaseRef: "main" }), undefined);
  assert.equal(reviewRange({ prHeadSha: VALID_HEAD }), undefined);
  assert.equal(reviewRange(undefined), undefined);
  assert.equal(reviewRange(null), undefined);
});

test("reviewRange honours a caller-pinned diffRange", () => {
  // A caller-pinned diffRange is the caller's own range. It wins, or
  // the prompt would quote a different range than the caller scoped.
  const ctx = {
    reviewNumber: 2,
    previousHeadSha: VALID_PREV,
    prBaseRef: "main",
    prHeadSha: VALID_HEAD,
    diffRange: "pinned..range",
  };
  assert.equal(reviewRange(ctx), "pinned..range");

  // Boundary: an empty-string diffRange is not a pin, so it falls
  // through to the coordinate range. A refactor that dropped the
  // truthiness check would return "" here and pass the suite without
  // this case.
  const empty = { reviewNumber: 1, prBaseRef: "main", prHeadSha: VALID_HEAD, diffRange: "" };
  assert.equal(reviewRange(empty), `main...${VALID_HEAD}`);
});

test("a pinned diffRange does not skip ref validation", () => {
  // The gate must stay armed on the pinned path: a pinned range plus an
  // unsafe base ref has to throw here exactly as it does for the
  // selection collector, or the prompt builder would succeed on a
  // context selection refuses.
  assert.throws(
    () => reviewRange({ prBaseRef: "--upload-pack=evil", prHeadSha: VALID_HEAD, diffRange: "pinned..range" }),
    /unsafe PR_BASE_REF/,
  );
  assert.throws(
    () => reviewRange({ prBaseRef: "main", prHeadSha: "not-a-sha", diffRange: "pinned..range" }),
    /unsafe PR_HEAD_SHA/,
  );
});

test("reviewRange rejects unsafe refs before they reach git argv", () => {
  assert.throws(
    () => reviewRange({ reviewNumber: 1, prBaseRef: "--upload-pack=evil", prHeadSha: VALID_HEAD }),
    /unsafe PR_BASE_REF/,
  );
  assert.throws(
    () => reviewRange({ reviewNumber: 1, prBaseRef: "main", prHeadSha: "not-a-sha" }),
    /unsafe PR_HEAD_SHA/,
  );
  assert.throws(
    () => reviewRange({ reviewNumber: 2, previousHeadSha: "../etc/passwd", prBaseRef: "main", prHeadSha: VALID_HEAD }),
    /unsafe PR_PREVIOUS_HEAD_SHA/,
  );
});

// --- readSecretFile -----------------------------------------------------

test("readSecretFile trims trailing whitespace", async () => {
  const fakeFs = { readFile: async () => "  abc\n\n" };
  const v = await readSecretFile("X", "/p", fakeFs);
  // Leading whitespace is preserved (the mount is mode 0400; we
  // never want to silently swallow a leading whitespace difference
  // that might be intentional). Trailing whitespace is stripped.
  assert.equal(v, "  abc");
});

test("readSecretFile rejects whitespace-only file", async () => {
  const fakeFs = { readFile: async () => "\n\n" };
  await assert.rejects(
    () => readSecretFile("X", "/p", fakeFs),
    /empty X at \/p/,
  );
});

test("readSecretFile rejects missing path", async () => {
  await assert.rejects(
    () => readSecretFile("X", "", {}),
    /missing secret mount path/,
  );
});

test("readSecretFile wraps ENOENT with stable label", async () => {
  const fakeFs = { readFile: async () => { throw new Error("ENOENT"); } };
  await assert.rejects(
    () => readSecretFile("X", "/secrets/x", fakeFs),
    /read X at \/secrets\/x: ENOENT/,
  );
});

test("readSecretFile passes through non-Error throws", async () => {
  const fakeFs = { readFile: async () => { throw "string-error"; } };
  await assert.rejects(
    () => readSecretFile("X", "/secrets/x", fakeFs),
    /string-error/,
  );
});
