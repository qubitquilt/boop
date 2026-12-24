import { test } from "node:test";
import assert from "node:assert/strict";

// Import the internal helper through its exported surface:
// linkedLabel is private, but renderSummaryFooter uses it and
// is testable through the footer output.
import {
  pathLineMatches,
  renderSummaryFooter,
  type SummaryFooterCtx,
} from "./comments.ts";

// F4: the linkedLabel gate moved from artifacts to footer links,
// but no test covers the non-https plain-label fallback. If the
// check loosens, a misconfigured http URL renders as a live link
// in every public footer.
test("renderSummaryFooter falls back to plain label for non-https URL", () => {
  const ctx: SummaryFooterCtx = {
    prHeadSha: "f0674163ec69aefa32f4f0e85778bea42fd4df67",
    prUrl: "http://insecure.example.com/t/acme/prs/o/r/513",
    runUrl: null,
  };
  const footer = renderSummaryFooter(ctx, 1);
  // A non-https URL must NOT become a markdown link.
  assert.equal(footer.includes("[PR `f067416"), false, "non-https prUrl must not become a link");
  assert.ok(footer.includes("PR `f067416`"), "plain label must appear");
});

test("renderSummaryFooter keeps https URL as live link", () => {
  const ctx: SummaryFooterCtx = {
    prHeadSha: "f0674163ec69aefa32f4f0e85778bea42fd4df67",
    prUrl: "https://app.booppr.com/t/acme/prs/o/r/513",
    runUrl: "https://app.booppr.com/t/acme/runs/boop-1",
  };
  const footer = renderSummaryFooter(ctx, 1);
  assert.ok(footer.includes("[PR `f067416`](https://app.booppr.com"), "https prUrl must be a link");
  assert.ok(footer.includes("[review #1](https://app.booppr.com"), "https runUrl must be a link");
});

// --- pathLineMatches: differential pin ----------------------------------
//
// The sticky scanner replaced the global exec loop below. The
// reference is the old loop with the regex source copied here on
// purpose, so a future divergence fails this test instead of
// surviving on a comment.

/** The pre-rewrite reference: PATH_LINE_PATTERN run as a global loop. */
const PATH_LINE_PATTERN_REFERENCE =
  /(`[^`\n]+`[ \t]*:\d+|`[^`\n]+`[ \t]*:?line[ \t]*\d+|[a-zA-Z0-9_./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|go|py|rs|java|rb|md|yaml|yml|json|toml|sql|sh|bash|zsh):\d+)/g;

function pathLineMatchesReference(line: string): Array<[string, number]> {
  PATH_LINE_PATTERN_REFERENCE.lastIndex = 0;
  const out: Array<[string, number]> = [];
  let match: RegExpExecArray | null;
  while ((match = PATH_LINE_PATTERN_REFERENCE.exec(line)) !== null) {
    out.push([match[0], match.index]);
  }
  return out;
}

function pathLineMatchesAsPairs(line: string): Array<[string, number]> {
  return [...pathLineMatches(line)].map((match) => [match.text, match.index]);
}

/** A deterministic LCG (no Math.random) for the differential fuzz. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

test("pathLineMatches is exactly the global regex loop it replaced", () => {
  const curated = [
    "",
    "`src/a.ts:12`",
    "src/a.ts:12",
    "`src/a.ts`:12",
    "`src/a.ts` line 12",
    "`src/a.ts`:line12",
    "at src/a.ts:12.",
    "src/a.ts:12 then src/b.ts:7",
    "`a` `b`:1",
    "file.ts:",
    "file.ts:1x",
    "`unclosed.ts:1",
    "``:1",
    "a/b/c.md:9",
    "@@@a/b.go:3",
    "-".repeat(500) + "a.ts:1",
    "a".repeat(1000),
    "`" + "a".repeat(500) + "`:12",
    "go:1 bash:2 sh:3",
    "x.ts:12x.ts:13",
    "a.ts:12`b.md:3`",
    "`x`12",
    "`x`: line12",
    "`x`line12",
    "`x` :line 12",
    "`a.ts` :1",
    "..ts:1",
    ".ts:1",
    "a.ts.foo:1",
    "a.tsx:1",
  ];
  for (const line of curated) {
    assert.deepEqual(
      pathLineMatchesAsPairs(line),
      pathLineMatchesReference(line),
      JSON.stringify(line.slice(0, 120)),
    );
  }
  const random = lcg(0x1a2b3c);
  // Pattern-relevant fragments repeat so the fuzz produces matches and
  // near-misses rather than only noise.
  const alphabet = [
    "a", "b", "c", "t", "s", "1", "2", "0",
    ".", ".", "/", "/", ":", ":", "`", "`",
    " ", "@", "+", "-", "_", "<", ">", "=", "\n", "\t", "(", ")",
    "ts", "md", "line", "line ", "12",
  ];
  let matched = 0;
  for (let i = 0; i < 2000; i++) {
    const target = Math.floor(random() * 121);
    let line = "";
    while (line.length < target) {
      line += alphabet[Math.floor(random() * alphabet.length)]!;
    }
    line = line.slice(0, 120);
    if (pathLineMatchesReference(line).length > 0) matched += 1;
    assert.deepEqual(
      pathLineMatchesAsPairs(line),
      pathLineMatchesReference(line),
      JSON.stringify(line),
    );
  }
  assert.ok(matched > 0, "the fuzz must exercise at least one match");
});
