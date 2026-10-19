import { test } from "node:test";
import assert from "node:assert/strict";

import {
  safeRefCharsRegex,
  safeShaRegex,
  assertSafeRef,
  assertSafeSha,
  reviewRange,
  reviewRangeCandidates,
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
  assert.equal(safeShaRegex.source, "^[0-9a-f]{7,40}$");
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
  ]) {
    assert.equal(assertSafeSha("sha", sha), sha);
  }
});

test("assertSafeSha rejects non-SHA input", () => {
  for (const sha of [
    "",
    "not-a-sha",
    "ZZZ1234",
    "20cd521abcdef0123456789abcdef012345678900",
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
  // Both candidates widen, so a shallow-clone fallback cannot quietly
  // re-narrow the scope the gate rejected.
  assert.deepEqual(
    reviewRangeCandidates({
      reviewNumber: 2,
      previousHeadSha: VALID_PREV,
      prBaseRef: "main",
      prHeadSha: VALID_HEAD,
      checkpointAllowsNarrowing: false,
    }),
    [`main...${VALID_HEAD}`, `main..${VALID_HEAD}`],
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
  assert.deepEqual(reviewRangeCandidates(resumed), [
    `main...${VALID_HEAD}`,
    `main..${VALID_HEAD}`,
  ]);
});

test("reviewRange returns undefined without baseRef or prHeadSha", () => {
  assert.equal(reviewRange({}), undefined);
  assert.equal(reviewRange({ prBaseRef: "main" }), undefined);
  assert.equal(reviewRange({ prHeadSha: VALID_HEAD }), undefined);
  assert.equal(reviewRange(undefined), undefined);
  assert.equal(reviewRange(null), undefined);
});

test("reviewRange and reviewRangeCandidates share diffRange precedence", () => {
  // The prompt builder calls reviewRange, the selection scope calls
  // reviewRangeCandidates. A caller-pinned diffRange must win in both,
  // or the prompt would quote a different range than selection scoped.
  const ctx = {
    reviewNumber: 2,
    previousHeadSha: VALID_PREV,
    prBaseRef: "main",
    prHeadSha: VALID_HEAD,
    diffRange: "pinned..range",
  };
  assert.equal(reviewRange(ctx), "pinned..range");
  assert.equal(reviewRangeCandidates(ctx)[0], "pinned..range");

  // Boundary: an empty-string diffRange is not a pin, so both fall
  // through to the coordinate range. A refactor that dropped the
  // truthiness check would return "" here and pass the suite without
  // this case.
  const empty = { reviewNumber: 1, prBaseRef: "main", prHeadSha: VALID_HEAD, diffRange: "" };
  assert.equal(reviewRange(empty), `main...${VALID_HEAD}`);
  assert.equal(reviewRangeCandidates(empty)[0], `main...${VALID_HEAD}`);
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
    () => reviewRangeCandidates({ prBaseRef: "main", prHeadSha: "not-a-sha", diffRange: "pinned..range" }),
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

// --- reviewRangeCandidates (BOOP-297) --------------------
// The shared derivation the select stage, run stats, and --preview all
// read. Pinning the ORDER matters: the first entry is what the prompt
// quotes, the second is the fallback that survives a shallow clone.

test("reviewRangeCandidates: base-ref-first on a first review", () => {
  assert.deepEqual(
    reviewRangeCandidates({ reviewNumber: 1, prBaseRef: "main", prHeadSha: VALID_HEAD }),
    [`main...${VALID_HEAD}`, `main..${VALID_HEAD}`],
  );
});

test("reviewRangeCandidates: previous-head-first on a re-review", () => {
  assert.deepEqual(
    reviewRangeCandidates({
      reviewNumber: 2,
      previousHeadSha: VALID_PREV,
      prBaseRef: "main",
      prHeadSha: VALID_HEAD,
      checkpointAllowsNarrowing: true,
    }),
    [`${VALID_PREV}...${VALID_HEAD}`, `${VALID_PREV}..${VALID_HEAD}`],
  );
});

test("reviewRangeCandidates: an explicit diffRange leads", () => {
  assert.deepEqual(
    reviewRangeCandidates({
      reviewNumber: 1,
      prBaseRef: "main",
      prHeadSha: VALID_HEAD,
      diffRange: `base..${VALID_HEAD}`,
    }),
    [`base..${VALID_HEAD}`, `main...${VALID_HEAD}`, `main..${VALID_HEAD}`],
  );
});

test("reviewRangeCandidates: a diffRange equal to the coordinate range is not duplicated", () => {
  assert.deepEqual(
    reviewRangeCandidates({
      reviewNumber: 1,
      prBaseRef: "main",
      prHeadSha: VALID_HEAD,
      diffRange: `main...${VALID_HEAD}`,
    }),
    [`main...${VALID_HEAD}`, `main..${VALID_HEAD}`],
  );
});

test("reviewRangeCandidates: empty without baseRef or prHeadSha", () => {
  assert.deepEqual(reviewRangeCandidates({}), []);
  assert.deepEqual(reviewRangeCandidates(undefined), []);
  assert.deepEqual(reviewRangeCandidates(null), []);
});

test("reviewRangeCandidates rejects unsafe refs before they reach git argv", () => {
  assert.throws(
    () => reviewRangeCandidates({ prBaseRef: "--upload-pack=evil", prHeadSha: VALID_HEAD }),
    /unsafe PR_BASE_REF/,
  );
  assert.throws(
    () => reviewRangeCandidates({ prBaseRef: "main", prHeadSha: "not-a-sha" }),
    /unsafe PR_HEAD_SHA/,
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
