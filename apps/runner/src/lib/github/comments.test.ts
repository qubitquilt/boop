import { test } from "node:test";
import assert from "node:assert/strict";

// Import the internal helper through its exported surface:
// linkedLabel is private, but renderSummaryFooter uses it and
// is testable through the footer output.
import { renderSummaryFooter, type SummaryFooterCtx } from "./comments.ts";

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
