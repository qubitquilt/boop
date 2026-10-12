# BOOP-412: runners — fix commit + push + fix-summary comment

## Goal

Ship the bounded diff: exactly one commit with the right identity and
trailers, pushed to the PR's head branch, closed out with one fix-summary
comment — and three skip paths that talk instead of fail.

## Background

The runner already clones through a netrc-authed installation token
(`NETRC_PATH`, `lib/git.ts`); pushing reuses that credential and the git
binary already in the image. The App's Contents permission is read today
(`docs/deployment.md`), so the push 403s until BOOP-414's console change —
the fail-soft path below is therefore the default behavior at merge time,
not an edge case.

Two contracts make details here load-bearing:

- **The trailer is the trigger.** BOOP-413 fires a re-review on
  `synchronize` only when the pushed commit carries `Auto-fix: boop`. The
  commit message is a machine-readable wire format, not prose.
- **The head-sha marker steers the next diff.** The re-review's
  `PR_PREVIOUS_HEAD_SHA` comes from the most recent Boop summary carrying
  `<!-- boop-head-sha: … -->` (`lib/github/markers.ts`). The fix summary
  must not match that pattern, so the re-review's delta resolves to the
  original review's sha — exactly the fix diff, nothing else.

## Design

### Commit

- `git add -A` → `git diff --staged --numstat` → `enforceDiffBounds` (387).
  Over bounds → no commit; skip comment.
- Identity: `-c user.name=BoopPr[bot]
  -c user.email=BoopPr[bot]@users.noreply.github.com` (the `-c` flags avoid
  writing config anywhere — HOME is read-only anyway). The `<id>+<login>`
  noreply form needs the bot's numeric user id; if attribution renders wrong
  in the dogfood, fetch it once and add `BOOP_BOT_USER_ID`.
- Subject: `fix: apply Boop review fixes (O1, B2)` — the applied finding
  IDs.
- Body: one line per finding — what changed and why (voice contract).
- Trailers: `Auto-fix: boop` and `Generated with BoopPr` (GitHub's
  generated-content policy).

### Push

Plain `git push origin HEAD:refs/heads/<head-ref>` — no force, no new
branch, ever. The head ref comes from the PR (the clone may be a detached
checkout at `PR_HEAD_SHA`; fetch `head.ref` once via the octokit the runner
already holds, `ctx.prNumber`).

### Skip paths — one comment shape, three reasons

| Reason | Detection | Comment body |
|---|---|---|
| Race | push rejected, non-fast-forward | the branch moved while the fixer worked; `@BoopPr review` restarts |
| Over-bounds | `enforceDiffBounds` | the structured cap reason |
| Permission | push 414 | the App cannot push yet; Contents write is not enabled |

Header: `## 🐾 Boop applied N fixes` (or the skip variant), table of finding
ID → file:line → what changed. Deliberately not matching the
summary-comment pattern and carrying no marker, per the contract above.

### Zero-diff

Selection empty or the agent changed nothing → no commit, no comment. The
review spoke; silence is correct.

### Fail-soft

Every path above leaves the run's status at `done`. The fix summary is a
comment; the review is the product.

## Non-goals

- No force-push, no branch creation, no multi-commit "fix series".
- No new status emoji / timeline stage.
- No thread resolution of fixed findings (PR entity wave, BOOP-376).

## Acceptance

- Fake bare remote integration: exactly one commit; committer, subject, body
  and both trailers asserted.
- Race: the remote advances between checkout and push → skip comment (race),
  exit 0.
- Bounds: a diff over the caps → skip comment (over-bounds with the
  structured reason).
- 414: skip comment (permission), exit 0.
- Zero-diff → no commit, no comment.
- The fix summary does not match the head-sha-marker search (unit test
  against the marker parser).
- Real exit: a local-run against a test PR on an App with Contents write —
  static checks cannot prove the push path.

## Effort

~250 lines including tests. The git plumbing is routine; the trailer and
marker contracts are the part a reviewer must read twice.

## Related

- BOOP-409 / 411 — inputs
- BOOP-413 — the trailer's consumer
- BOOP-414 — the permission the 414 path waits for
- `lib/github/markers.ts` — the head-sha contract this ticket must not
  disturb
