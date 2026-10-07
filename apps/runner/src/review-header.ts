// Summary comment H2 for a Boop review run.
// Must stay identical to github.ReviewSummaryHeader in the receiver
// (apps/receiver/internal/github/client.go). Tests pin both sides.
// Copy contract (2026-10-07): plain H2, no mascot — see the status
// comment copy contract in lib/config.ts.

export function reviewHeader(n: number | null | undefined): string {
  if (!n || n <= 1) return "## Boop review";
  return `## Boop re-review #${n}`;
}
