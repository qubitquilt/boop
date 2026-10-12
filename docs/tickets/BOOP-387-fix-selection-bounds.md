# BOOP-387: runners — fixable-finding selection + diff bounds

## Goal

The trust-critical core as pure functions: which findings may be auto-fixed,
and what diff may ship. No I/O, no agent, no git — the module the rest of the
wave leans on, and the one whose tests must read like a contract.

## Background

The maintainer set the scope on 2026-10-11: confident/mechanical fixes only.
Auto-committing a wrong "fix" to someone's branch is the trust risk, so the
selection is deliberately conservative. Findings arrive as `state.findings`
(`types.ts`) with the B/F/O tier system (`docs/product.md`), each carrying
path + line. The write-side path denylist mirrors the read-side one
`tools.ts` already applies to `read_file` — same shape, opposite direction.

## Design

### `selectFixableFindings(findings, caps)`

- **Optional tier: always in.** Nits and cleanup are what auto-fix is for.
- **Follow-up: never.** These need judgment by definition.
- **Blocking: not structurally selected.** v1 lets BOOP-389's agent-level
  gate decide per finding (fix only when mechanical and provable by the
  suite). A structural `fixable` marker in the findings contract is the
  follow-up if the dogfood shows the agent gate over- or under-selects. This
  keeps the selection structural and honest: tier + denylist + caps here,
  semantics in the prompt.
- **Path denylist drops the finding, not the run:** `.github/workflows/`,
  lockfiles (`*lock*`, `go.sum`), `.env*`, vendored dirs (`vendor/`,
  `third_party/`), secrets-shaped paths (`*.pem`, `id_rsa*`, `credentials*`,
  `*secret*`). A finding on a denied path is reported as skipped-with-reason
  in the fix summary, not silently dropped.
- Dedupe by (path, line) — overlapping findings collapse to one fix task.

### `enforceDiffBounds(numstat, caps)`

File count ≤ `BOOP_AUTOFIX_MAX_FILES`, changed lines ≤
`BOOP_AUTOFIX_MAX_LINES`. Returns ok, or over-bounds with a machine-readable
reason (`{"cap": "max_files", "limit": 10, "actual": 14}`) the fix summary
quotes verbatim. The caps exist so a runaway fix attempt degrades into a
comment, not a surprise diff.

Both functions take data and return data. No fs, no exec, no env — the tests
need no seams.

## Non-goals

- No agent judgment (389's prompt owns the mechanical gate).
- No diff computation (the caller hands in numstat).
- No skill-file change (that is 389's `auto-fixer.md`).

## Acceptance

- Unit tests pin: Optional selected; Follow-up never; a denied path drops
  only that finding; overlapping findings dedupe; caps produce the
  structured reason with cap name, limit, actual; empty input → empty
  selection.
- The module imports nothing that touches fs, exec, or env (a test-side
  import audit makes that mechanical).

## Effort

~120 lines including tests. Small by design: this module's value is that the
person deciding whether to enable the flag can read it in one sitting.

## Related

- BOOP-386 — the stage that calls this
- BOOP-389 — the agent-level mechanical gate that complements the tier rule
- BOOP-390 — the consumer of `enforceDiffBounds` at commit time
- `tools.ts` read denylist — the precedent for path-based refusals
