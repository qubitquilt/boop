# Product Surface

> The product surface. BoopPr is a code-intelligence platform. PR review
> is its first shipped surface. This page states what tenants and PR
> authors get from each surface.

BoopPr is a multi-tenant GitHub App. Each tenant onboards its own GitHub
App, and every run executes in a sandboxed Kubernetes Job. Under the
review sits a code-intelligence layer that persists across PRs: a
findings ledger keyed by fingerprint, a stored summary per run, and a
Tokenade structural index of the checkout when the `code_graph` flag is
on. A re-review reads that layer before it posts, so findings carry over
instead of starting cold. Everything inside `boop` is implementation;
this page is the surface.

## Platform and code-intelligence surfaces

BoopPr ships four surfaces today. PR review is the one described in
detail below. The other three sit under it and read the same stored
runs, findings, and summaries.

1. **PR review.** On PR open or on `@BoopPr review`, a staged
   multi-expert review runs in a sandboxed Job. It posts a status
   comment, one summary, and up to eight inline comments. Behind the
   tenant `auto_fix` flag, the fixer commits a bounded patch instead,
   and the fix push triggers one depth-of-one re-review. Auto-fix is
   also a tier property (#465): only paid tiers (Team and up) may
   dispatch the write profile - a Free tenant's `auto_fix` flag is
   stripped at submit and the run goes out as a plain review. See
   [Triggers](#triggers) and
   [What the author sees on the PR](#what-the-author-sees-on-the-pr).
2. **Cross-PR persistence.** Each finding lands in a ledger
   (`pr_findings`, one row per PR and fingerprint). On the next run the
   ledger states each finding as fixed, still open, or not verifiable.
   Each run also stores its summary (`pr_summaries`). A re-review diffs
   only the delta since the last reviewed commit and reads the ledger
   first, so an addressed finding stays addressed.
3. **Structural index.** When the `code_graph` flag is on, Tokenade
   indexes the checkout. The index feeds the structural briefing, the
   affected-test list, and the `code_search` tool during the run. File
   reads stay plain file reads.
4. **Tenant console, API, and CLI.** Tenants work in the tenant console
   over runs, pull requests, reports, audit, billing, and settings,
   behind session and RBAC gates. The `boop` CLI reads the same
   receiver API for agents and humans.

## Triggers

BoopPr reviews in two ways:

1. **Automatic on first open.** When a PR is first opened, Boop sees it,
   posts a status comment, and starts a review. Subsequent pushes
   (`synchronize`), reopens, and "ready for review" transitions do **not**
   re-trigger — a fresh review on every push would race with the
   in-flight one. The one carve-out (BOOP-162): Boop's own auto-fix
   push — a bot-authored commit carrying the `Auto-fix: boop` trailer,
   gated on the tenant's `auto_fix` flag (BOOP-156–BOOP-141) — triggers an
   automatic re-review whose delta is exactly the fix diff. The runner's
   depth-of-one check stops the chain there: a re-review of a fix commit
   can post findings but never commit again.
2. **On demand.** Comment on any PR (the issue, a review, the conversation
   tab) with `@BoopPr review` (and a small set of natural phrasings). Boop
   re-runs against the current head SHA. See the [request grammar](./webhook-contract.md#request-grammar)
   for the full set.

   Bare mentions (`@BoopPr hi`, `@BoopPr look at this code review`) do
   **not** trigger a run.

## What the author sees on the PR

A typical review produces three things on the PR's conversation tab, in order:

### 1. Status comment (the "reviewing…" thread)

Created by the runner when the run starts (or PATCHed on a resumed
run), and updated as the review advances. It is a checkbox list, not
a timeline — no timestamps, no per-stage event lines. Looks like:

> **Reviewing `a1b2c3d`** (review)
>
> Triggered by @alice
>
> Updates appear here as the run progresses.
>
> ### Progress
>
> - [x] Prepare the repository — commit a1b2c3d
> - [x] Read the diff and context — reviewing 7 of 11 changed files
> - [x] Classify the change — feature (medium confidence)
> - [x] Run review lenses — assertion-intent, api-surface
> - [x] Check prior findings — none (first review)
> - [ ] Verify findings — running
> - [ ] Write the review
> - [ ] Post the review summary
> - [ ] Post inline findings
> - [ ] ~~Auto-fix findings~~ — skipped (not enabled)
> - [ ] ~~Retire prior review~~ — skipped (first review)

The header carries the review label so users can tell at a glance which
run produced which comments. Each re-review gets its own status
comment.

If the review fails, the remaining rows are swept to
`~~row~~ — skipped (run failed)` and a collapsed error block carries
the runner's error tail.

#### Comment-triggered re-reviews

When a re-review is triggered by a PR comment (`@BoopPr review`), the
receiver reacts 👀 on the trigger comment and the runner posts a
status comment like any other run. The eyes reaction is the only
reaction; there is no terminal 🎉/👎 on the trigger comment, and the
checklist is what tells the author when the run finishes.

### 2. Summary comment (the headline)

One comment, H2 header `## Boop review` (or `## Boop re-review #N`
for runs after the first), with a fixed structure:

```markdown
## TL;DR

[1-3 sentences: what the PR does, the one area most worth attention, the
merge-readiness signal.]

![Confidence: High](...) ![Verdict: Changes requested](...)

## Findings

- ![B1 Blocking](...) **Off-by-one in cursor**
  <sub>`src/foo.ts:42`</sub>
- ![F1 Follow-up](...) **Coupled invariant unverified**
  <sub>`src/bar.ts:88`</sub>
- ![O1 Optional](...) **`d` → `document`**
  <sub>`src/baz.ts:14`</sub>

## Inline comments

[1-2 sentences highlighting the most important inline comment IDs.]

## What this PR does well

[1-3 specific positives. Named files, named lines, no padding.]

<details>
<summary>Non-Issues (explicitly verified)</summary>

[Bullet list: what Boop checked and confirmed is not broken.]
</details>
```

The confidence and verdict render as shieldcn badge images. Both answer
one question, whether the change is safe to merge against its intended
behavior, and both derive from the same facts:

- **Open blocking findings.** Any open Blocking finding → confidence
  **Low** and verdict **Changes requested**. A passed check (a
  non-issue) never counts, whatever severity it carries. A Blocking
  finding from a previous review still counts while the current head
  leaves it open. A finding the pre-existing gate labeled as a note
  (labeled `unchanged at the base commit` on standalone PRs, or
  `unchanged before this stack` when a verified stack base is used)
  does not count; the note stays visible in the body. On stacked pull
  requests, findings positively attributed to lines introduced by an
  earlier PR in the stack render in the runner-owned **Findings in
  earlier stack PRs** section naming the owning ancestor PR (`#N`),
  post no inline comment on the current PR, and do not count against
  the current PR's merge signal.
- **Coverage.** The run covered the change → **High** and **Approved**
  (when nothing is blocking). The run covered it in part (an expert or
  chunk failed but substantive findings came back, classification
  degraded) → **Medium** and **Commented**. The audit did not run
  (narrator failed, no chunk ran, or a failed expert left no
  substantive findings) → **Low** and **Changes requested**.

Follow-ups and Optional findings are listed for the author and do not
hold the verdict back. A not-verifiable prior finding is carried as a
note, not re-raised as new. The summary states what changed since the
last review, and it names any carried blocker, so a blocker that holds
the verdict is always visible in the body. The findings render as a
two-column table: the finding ID and tier as one joined badge image,
then the finding with the file:line as a sub line under it. The
unanchorable findings render as the same table, with the file as the
sub line. Non-Issues is collapsed and sits after
"What this PR does well". No comment body uses emoji.

A footer (added by the runner, not by the skill) reads:

> <sub>Posted by [BoopPr](https://booppr.com) ·
> [PR `a1b2c3d`](https://app.booppr.com/t/acme/prs/acme/boop/42) ·
> [review #2](https://app.booppr.com/t/acme/runs/boop-review-acme-boop-a1b2c3d5e) ·
> good boy powered</sub>

The PR label links the tenant PR view and the review label links the
tenant run view; when the operator has not set `PUBLIC_API_URL` (or on
a tenant-less legacy run) both render as plain, unlinked labels.

### Coverage footer (what was _not_ reviewed)

When a changed file is skipped before the model runs, the summary carries a
deterministic coverage footer naming it and why:

```markdown
***

> **Coverage:** 7 of 11 changed files reviewed before the model ran; 4 skipped by deterministic selection.
>
> - `dist/app.min.js` — default-excluded (generated, vendored, or build output) (dist/app.min.js)
> - `pnpm-lock.yaml` — default-excluded (generated, vendored, or build output) (pnpm-lock.yaml)
> - `assets/logo.png` — binary file
> - `src/legacy/old.ts` — deleted file (no new code)
```

The footer is mechanical, not model-written, so it is present on every run
including a degraded or placeholder summary. When the selector itself could
not run (git refused the diff range), the summary says so in one line instead
of staying silent — a full-diff run never masquerades as a full-coverage one.
The same selection backs the `bun run review <PR> --preview` dry run, which
prints one line per changed file with its will-review decision and reason and
exits without an LLM call.

The selector drops binary files, secret paths (never re-admitted, not even by
an include rule), paths a repo excludes in `.boop/review.yaml` (or via
`BOOP_REVIEW_INCLUDE` / `BOOP_REVIEW_EXCLUDE`), unsupported file types,
generated code, lockfiles, snapshots, fixtures, vendored dependencies, and
build output — plus deleted files and diffs over the size ceiling. Tests are
not excluded; a repo can add its own exclude rule. A file an `include` rule
names is reviewed even when a default rule would skip it.

### 3. Inline comments (line-specific)

0-8 review comments, each pinned to a line on the diff's right-hand side
(after the change is applied). Format: a tier badge line, then plain prose,
1-3 sentences, no formula, no emoji. They render as native GitHub review
comments on the file diff.

Boop only comments on lines that were **added or modified** in the PR. No
comments on unchanged code.

## Tier system (what Blocking / Follow-up / Optional mean)

| Tier      | Badge      | What it signals                                                                                                                        | Author action                                                 |
| --------- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Blocking  | `B1` red   | Correctness bug, silent failure, security issue, missing test for a real failure mode, silent fallback that re-introduces a bug shape. | Address before merge.                                         |
| Follow-up | `F1` amber | Missing error path, coupled invariant unverified, mis-shaped test fixture, suspicious fallback.                                        | Worth addressing soon; fine to merge with a follow-up ticket. |
| Optional  | `O1` green | Naming preference, minor cleanup, low-urgency improvement.                                                                             | Consider; the author may legitimately ignore these.           |

Every finding gets a stable, globally-numbered ID (`B1`, `F1`, `O1`…). The
author can write `fix B1` in a commit message and trace it back to the review.

## Voice contract (what Boop will never say)

The text Boop puts on a PR is what the author sees — there is no human
edit step. The voice contract enforces:

- **No slop.** No "seamless", "robust", "powerful", "cutting-edge",
  "effortless", "world-class", "next-generation", "revolutionary". No
  marketing adjectives.
- **Plain verbs.** "start" (not "begin"), "use" (not "utilize"), "make
  sure" (not "ensure"), "before" (not "prior to"), "get" (not "obtain").
- **No semicolons, no em-dash chains.**
- **No contractions in posted comments.** "do not", not "don't".
- **American spelling.**
- **No emoji anywhere.** Tiers, verdict, and confidence render as badge
  images; finding bodies stay plain prose so they read as serious.
- **One idea per sentence.** ≤20 words, hard cap, no exceptions.
- **No "Observation / Impact / Suggestion" formula.** Real prose, varied
  openers, sometimes one sentence.
- **No "definitely will break."** "Probably…" is right; "definitely…"
  is rarely true.
- **Persona is for the summary only.** The narrator samples
  one light pug flourish from
  [`resources/persona.md`](../apps/k8s/base/runner-config/skills/boop/resources/persona.md)
  per review. It lives in the TL;DR opener, "What this PR does
  well" opener, or the line after the closing `Approving | Changes
requested | Commented` token. Never in inline comment bodies, and
  not stacked on a single-line review.

The narrator writes good prose. The runner's dedicated STE polisher
agent (`apps/k8s/base/runner-config/skills/boop/agents/ste-polisher.md`)
then drives the two-pass STE80 rules to the threshold in an adaptive
loop. Pass 1 removes AI tells (`§n`), and Pass 2 fixes the structure
that is left: sentence and paragraph length, semicolons, contractions
(`Sn`). Hard rules count toward the threshold. Advisory rules, the
method's "weak alone", are listed but never hold the draft back.
Drift count is logged on every run; the dashboard's STE polish panel
shows iterations + final drift so an operator can spot a noisy model.

Full list with rationale:
[`apps/k8s/base/runner-config/skills/boop/SKILL.md`](../apps/k8s/base/runner-config/skills/boop/SKILL.md).

## What Boop will not do

- **Write the fix.** Findings carry rationale and a suggested approach. The
  author writes the patch — they have context Boop does not.
- **Comment on every line.** A nitpick on every line is noise. 3-8 of the
  most important findings, max.
- **Catch optional cleanups as follow-ups.** Optional is its own bucket;
  the author may ignore it.
- **Overclaim certainty.** "Probably re-introduces the same bug shape" is
  right; "definitely will break" erodes trust when wrong.
- **Approve or block the PR.** Boop posts a review; humans decide merge.

## Re-review semantics

A re-review (push a new commit, or comment `@BoopPr review` on the same PR)
is a fresh run. Findings get a new review number (`review #2`,
`re-review #3`). Each re-review:

- Counts as a new `## Boop re-review #N` summary.
- Posts its own status comment with a "re-review #N" label.
- Does not edit or delete prior reviews.
- Diffs the **delta from the previously reviewed commit**, not the
  full PR. The receiver pulls the head SHA of the most recent prior
  Boop summary (a hidden `<!-- boop-head-sha: … -->` marker in the
  comment footer) and passes it to the runner as `PR_PREVIOUS_HEAD_SHA`.
  The runner then tells the LLM to `git diff <previous>...<head>` so
  it reviews only what changed since the last review — no re-reviewing
  lines the author already addressed. Summaries posted before this
  feature shipped carry no marker, so the first re-review after
  upgrade still diffs vs the base ref; subsequent ones get the delta.
- Is deduped at the head-SHA level — pushing the same SHA twice
  (`@BoopPr review` on a SHA that already has a `succeeded` Job) gets a
  short "Already sniffed `a1b2c3d`" reply instead of a new run.
- Retires prior review artifacts once the new review posts. Every
  review thread Boop opened on a line that's no longer in the diff
  (`isOutdated === true`) is auto-resolved, and every other prior
  Boop issue comment (status threads, prior `## Boop review`
  summaries) is minimized so the PR UI is dominated by the active
  review. The CURRENT run's own artifacts (status comment, summary,
  fix summary, inline threads) are excluded by comment id and
  review-id marker, so cleanup never retires the review it just
  posted. Bodies are preserved in the API so the `boop-head-sha`
  marker still drives the next re-review's diff range. Cleanup is
  best-effort: any error is logged and the review still posts.
  Requires `BOOP_BOT_LOGIN` to be set on the receiver (same value
  as `BOT_LOGIN`).

## How to ask for a re-review

Anything that matches the [request grammar](./webhook-contract.md#request-grammar)
works. The canonical form is:

> @BoopPr review

Also accepted (case-insensitive): `@BoopPr please review`, `@BoopPr, can
you review this`, `@BoopPr re-review`, `@BoopPr to review`.

The receiver reacts 👀 on the comment that asked for the review; that
is the only reaction. The runner posts a status comment like any other
run, so the checklist shows progress and completion.

## Limits

- **Comment body ≤ 65,000 chars** (GitHub hard limit on issue comments).
  The runner trims the summary if it goes over.
- **Inline comment count ≤ 8.** The skill prunes to the most important
  findings beyond that.
- **Active deadline: 30 min** per Job. A hung model call is hard-killed at
  25 min; post-review work has 5 min of headroom.
- **Backoff: no retry (backoffLimit: 0).** A failed Job stays
  failed; re-run via `boop runs rerun` or push a new SHA.
- **Job TTL after finish: 1 hour.** The Job (and its pod) is GC'd an hour
  after completion so the namespace does not fill up.

## What the author should _not_ expect

- Boop does not look at the deployment target. It reviews the code on the
  PR head; production behavior is the author's responsibility.
- Boop does not run tests or build the code. It reads the diff. A test
  suite that has not been run is out of scope.
- Boop does not fetch CI results from GitHub. An operator can point
  `BOOP_CI_ARTIFACT_PATH` at a repo-relative artifact (a build log or
  test report committed or written into the checkout); the runner
  injects it as **untrusted data**. The summary's "merge readiness"
  signal still reflects code review plus that artifact, never a live
  CI status check.
- Boop does not see private comments, draft PRs, or PRs the App has not
  been installed on. Each tenant onboards its own GitHub App (BOOP-23);
  reviews only run in repos that tenant's App is installed on.

## If something goes wrong

- **No status comment appeared.** Boop is not installed, the
  webhook is misconfigured, or the receiver is down. Check the
  receiver logs.
- **Status comment but no review.** The Job is queued, running, or failed.
  Read the Job's pod logs
  (`kubectl logs -n dev-tools -l app=boop,pr-number=N`).
- **Review is wrong / overclaims / rude.** File an issue. The voice
  contract and tier definitions in
  [`apps/k8s/base/runner-config/skills/boop/SKILL.md`](../apps/k8s/base/runner-config/skills/boop/SKILL.md)
  are the source of truth; we tune the model to match.
- **Boop reviewed the wrong SHA / stale code.** Re-push or comment
  `@BoopPr review` on the latest head.

## Persona picker + addendum editor (BOOP-48)

The tenant settings persona page is two panels. The picker lists
the platform voices tier-filtered to the tenant's plan, one
description under each. The addendum editor is structured:
vocabulary override pairs, a forbidden-terms chip input, tone
sliders (humor 0-2, formality/verbosity -2..2), naming
conventions, and a notes textarea with a live 2000-char count.
The legacy freeform persona editor retired with the v21 data
migration — old blobs live on as addendum notes.

Admins preview a voice on the platform settings persona-preview
page: a fake walkthrough + diff summary under the proposed
persona, one model-produced finding back (BOOP-44's pane).

## Skills page rework (BOOP-49)

The tenant settings skills page reads the resolved list: each
row shows the display name, description, and a tier badge for
`team`+ skills; the header reads "N of M enabled · ceiling C
for <Tier>". Toggles PATCH `default_skill_set` with skill
names; a null allow-list means the classifier decides from
the eligible menu. Custom skills stay on
`tenant_config.custom_skills` (the "Add custom lens" removal
in the ticket applies to platform lenses only).

**Custom lenses (BOOP-341).** The same field is now the
tenant-authored lens surface: `{name, prompt}` plus an optional
per-lens `model` and `temperature`, with the prompt required and
the lens count, name length, and unknown keys bounded. The page
warns when the authored lenses meet the plan's dispatch ceiling,
because lenses share that ceiling with the catalog panel and
dispatch last — one review costs one predictable number of
expert calls.
