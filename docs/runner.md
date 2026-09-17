# boop-runner

One-shot Node.js worker. The half of BoopPr that does the work.

See also: [README](../apps/runner/README.md), [architecture](./architecture.md),
[skills](./skills.md), [output format](./webhook-contract.md#output-format).

## What it does

1. Mints a GitHub App installation token.
2. PATCHes the pre-created status comment to "🤝 paw-shaken in".
3. Clones the PR at `PR_HEAD_SHA` into `/work/repo`.
4. PATCHes the status comment to "🥎 fetched".
5. Builds the boop prompt (orchestrator; the narrate stage sees the walkthrough, the skill findings, and only the dispatched skills' checklists).
6. PATCHes the status comment to "👃 sniffing".
7. Calls the OpenRouter SDK in-process with the prompt (25-min hard
   timeout).
8. Parses the `=== SUMMARY === … === INLINE COMMENTS === … === END ===`
   block from the assistant text.
9. PATCHes the status comment to "🦴 bone delivered" (or "❌ lost the bone" on
    failure). On reaction-mode runs (issue_comment triggers, `BOOP_NO_STATUS_COMMENT=1`) the runner does not PATCH or post a status comment; it adds a single terminal reaction (🎉 on done, 👎 on failed) on the trigger comment.
10. Posts the summary as a single PR comment and the inline comments as
    line-pinned review comments.

## Review pipeline (sub-workflow)

The `sniff` macro-stage walks this sub-workflow:

walkthrough → classify → dispatch → gather → kill-filter →
prior-findings → meta-review → narrate → ste-lint-*.

Three pieces shape the multi-expert dispatch:

- **Skill catalog + top-3 selection** — the classifier (one
  cheap LLM call) emits both a PR type and a ranked list of
  skills, e.g. `{"type": "bug-fix", "experts": ["silent-fallbacks",
  "scenario-walk", "test-gap-taxonomy"]}`. The menu it ranks from
  is the full catalog of ~28 narrow skills (one markdown file
  each under `skills/boop/review/`, frontmatter metadata: name,
  description, effort, bucket). The dispatcher runs the **top 3**
  ranked skills sequentially. Effort (1–3) is prompt emphasis in
  the per-skill brief, never a token or wall-clock cap. On any
  classifier failure the run falls back to the PR-type default
  ranking in `classify.ts` — fail-forward. A degraded
  classification is surfaced to the author: the narrate stage
  adds a coverage gap naming the fallback panel and caps review
  confidence at `medium`.

- **Per-skill brief** — each dispatched skill gets a
  deterministic, facet-specific handoff (zero extra LLM
  calls): a one-line tap (the skill's registry description),
  its priority in the panel, and a walkthrough excerpt capped
  at ~1200 chars. The diff stays the ground truth;
  `buildExpertBrief` in `apps/runner/src/lib/experts.ts` is
  the hook to swap in an LLM-distilled brief if quality
  demands it. The skill's system prompt is the shared review
  contract (`review/_contract.md`) + the skill's own
  checklist.
- **Challenge/refine loop** — the meta-review sub-stage
  challenges every finding before narration
  (`apps/runner/src/lib/validate.ts`): a mechanical pass
  rejects findings citing a path outside the diff, then one
  LLM pass issues per-finding verdicts
  (`confirmed | rejected | revised`). Rejected findings move
  to `state.rejectedFindings` (never reach the narrator);
  `revised` severities fold in with a visible note. When a
  pass rejects or revises anything, the affected experts get
  one bounded refine re-pass and the merged set is challenged
   again. The loop is capped by `BOOP_META_REVIEW_PASSES`
   (default 2) and is **fail-forward**: on any validator
   failure everything is confirmed with reason "validator
   unavailable", and after the pass budget is spent the run
   posts whatever survived — a possibly-imperfect review beats
   no review.

- **Prior-findings deltas, local mode** — on a re-review the
  `prior-findings` stage classifies each prior finding as
  `fixed | still-open | not-verifiable` against the new HEAD and
  the narrator opens with the triage. In production the data
  comes from the receiver's `/api/runs/{job}/prior-findings`
  endpoint. Local reviews (`bun run review`) have no dashboard
  and pin `BOOP_REVIEW_NUMBER=1`, which used to skip the stage
  every time — the 2026-09-16 retro watched four local reviews
  of one PR re-derive the same findings three times. The stage
  now seeds from the per-PR run index when it exists:
  `$BOOP_HOME/reviews/<org>-<repo>/<pr#>/meta/runs.jsonl` names
  the previous runs; the newest prior run with a readable
  `output/findings.json` ledger feeds the same classifier (one
  ledger — not the union of all of them, which would resurrect
  findings the newest review dropped — and rows at the current
  head SHA are skipped, so re-running an unchanged commit does
  not seed from itself). The
  index also supplies `PR_PREVIOUS_HEAD_SHA`, which turns the
  classifier's diff check from "skipped" into a real
  fixed/still-open call. Best-effort: a missing index or ledger
  degrades to the old skip. The index itself now records a
  `started` row before each run (with `status`, and real
  `expertsCompleted`/`expertsFailed` on the final row), so a
  crashed run leaves exactly one dangling row as evidence
  instead of a silent gap.

## File layout

```
apps/runner/
├── src/
│   ├── index.ts                    # thin orchestrator: loadConfig + run() with injected deps
│   ├── review-header.ts            # reviewHeader(n) — mirror of Go side
│   ├── review-header.test.ts       # node:test fixtures
│   ├── types.ts                    # shared State / Deps / Ctx / Overrides / Stage<Id> types
│   └── lib/
│       ├── config.ts               # loadConfig(env), path constants, STATUS constants
│       ├── log.ts                  # makeLogger(ctx) — JSON logger with pr/sha stamped
│       ├── security.ts             # assertSafeRef, assertSafeSha, readSecretFile, shortSha
│       ├── git.ts                  # writeNetrc, writeGitconfig, cloneRepo, createCleanupRegistry
│       ├── openrouter.ts          # callOpenRouter, runNarrator, buildBoopPrompt, parseReviewOutput, buildTelemetry, …
│       ├── dashboard.ts            # postTelemetry, postDashboardStatus — data-layer hooks
│       ├── classify.ts             # PR classifier (QUB-94 sub-workflow): type + attention budget
│       ├── experts.ts              # multi-expert review (QUB-95), meta-review (QUB-96), challenge/refine loop
│       ├── validate.ts             # findings validator: challenge / confirm / reject / revise verdicts
│       ├── ste-lint.ts             # mechanical STE linter (drift detection)
│       ├── ste-lint-agent.ts       # dedicated polisher prompt builder
│       ├── ste-lint-runner.ts      # adaptive loop driver for the polisher
│       ├── rtk.ts                  # rtk adapter (QUB-85) — readFile with rtk + raw fallback
│       ├── tools.ts                # agent tool set (PR #191): run_command, read_file, git_diff
│       ├── workflow.ts             # macro + sub-workflow executor
│       └── github.ts               # mintInstallationToken, postStatus, postReview, postInlineComments, cleanupPriorReview
├── rtk/
│   ├── config.toml                # rtk runtime config (baked into the image)
│   └── filters.toml               # boop custom filter (trusted at build time)
├── package.json                   # @octokit/rest, @openrouter/agent, jsonwebtoken
├── tsconfig.json                  # strict + noUncheckedIndexedAccess + allowImportingTsExtensions
├── Dockerfile                     # ubuntu 24.04, node 22, rtk 0.44.2, npm ci + tsc
└── Makefile                       # install / typecheck / build / test / test-node / docker
```

QUB-136: every `.mjs` is now `.ts`. `tsc` compiles `src/` to
`dist/`, which the runtime image executes via
`CMD ["node", "dist/index.js"]` (no `tsx` in production —
`tsx` was removed from devDeps when the dev loop switched to
`bun`, which runs `.ts` natively). The build image installs
devDeps for the `tsc` compile, then runs `npm prune
--production` so the runtime `node_modules` does not carry
the `typescript` / `@types/*` binaries on PATH. The local dev
loop runs end-to-end under `bun` (`bun install`, `bun x tsc`,
`bun test`); the only `node` invocation is the production-
runtime parity check (`make test-node`, which runs
`node --test --experimental-strip-types` on the same source).
`src/types.ts` is the shared contract — State, Deps, Ctx,
Overrides, and Stage<Id> are the one place every stage + lib
function reads; adding a new field there pushes the contract
into the type-checker.

## Dependencies

| Package | Why |
|---|---|
| `@octokit/rest` | GitHub API: post/edit comments, post inline review comments, react. |
| `@openrouter/agent` | In-process OpenRouter Responses API via `callModel`. The runner drives the agent loop, auto-executes a tool set (`run_command`, `read_file`, `git_diff`) for the experts + narrator, and pins a bounded step count + the 25-min wall-clock timer so tool loops cannot eat the Job's 30-min ceiling. The walkthrough stays single-shot (no tools); the experts + narrator get the tool set. The STE polisher is single-shot (no tools); the runner's adaptive loop is the iteration mechanic. |
| `jsonwebtoken` | Mint the App JWT for installation-token exchange. |

Node 22 required (matches the `@openrouter/agent` version's test matrix).

## Environment

Required env vars (provided by the Job template, see [receiver.md](./receiver.md#job-template-the-embedded-one)):

| Var | Source | Purpose |
|---|---|---|
| `GITHUB_APP_ID` | `boop-secrets` | App ID for JWT mint. |
| `GITHUB_APP_INSTALLATION_ID` | `boop-secrets` | Installation to exchange the JWT for. |
| `GITHUB_APP_PRIVATE_KEY` | `boop-secrets` | RSA private key (PEM). |
| `PR_OWNER` | Job template | e.g. `qubitquilt` |
| `PR_REPO` | Job template | e.g. `homelab-infra` |
| `PR_NUMBER` | Job template | PR number (string) |
| `PR_HEAD_SHA` | Job template | Head SHA to check out |
| `PR_BASE_REF` | Job template | Base ref (e.g. `main`) for the diff context |
| `PR_PREVIOUS_HEAD_SHA` | Job template | Head SHA of the most recent prior Boop summary; empty on first review. When set, the prompt tells the LLM to diff `PREVIOUS_HEAD_SHA...HEAD_SHA` instead of `BASE...HEAD`. |
| `BOOP_PERSONA_JSON` | Job template (BOOP-273d) | Tenant persona document (`{name, voice, signature, vocabulary, sample_lines}`). When set, it replaces the mounted persona.md in the narrator's persona block. |
| `BOOP_MODELS_JSON` | Job template | Per-tenant stage model/temperature tuning (`[{stage, model?, temperature?}]`), merged over agents.yaml per (stage, field). |
| `BOOP_DEFAULT_SKILL_SET_JSON` | Job template | The tenant's default skill set — replaces the classifier's pick as the dispatch panel. |
| `BOOP_CUSTOM_SKILLS_JSON` | Job template | Tenant-authored skills (`[{name, prompt}]`); registered into the dispatch pool at boot. |
| `OPENROUTER_API_KEY` | `boop-secrets` | LLM API key |
| `OPENROUTER_MODEL` | Job template | Model id (e.g. `minimax/minimax-m3`). The SDK is the only invocation path; this is where the model name comes from. |
| `BOOP_STATUS_COMMENT_ID` | Job template | Status comment to PATCH (empty if none; runner falls back to posting fresh) |
| `BOOP_REACTION_COMMENT_ID` | Job template | Comment to react on failure (usually the trigger comment) |
| `BOOP_REVIEW_NUMBER` | Job template | 1-based index of this review; used for the `re-review #N` header |
| `BOOP_BOT_LOGIN` | `BOT_LOGIN` on receiver | GitHub login of the bot App (e.g. `booppr[bot]`). When set on a re-review, the runner resolves outdated Boop review threads and minimizes prior Boop issue comments. |
| `BOOP_SKIP_SKILL` | Job template | `1` for a minimal-prompt smoke test (debug only) |
| `BOOP_RTK_DISABLED` | Job template | `1` to bypass the [rtk adapter](#rtk-adapter-qub-85) — the runner's file reads go straight to `fs.readFile`, the pre-QUB-85 behavior. Use to reproduce a regression or to debug a poisoned rtk install without rebuilding the image. |
| `BOOP_NO_STATUS_COMMENT` | Job template | `1` to skip the status comment surface and use reactions on the trigger comment instead (QUB-114). The receiver sets this on issue_comment triggers; the runner does NOT post or PATCH a status comment, and adds a single terminal reaction (🎉 on done, 👎 on failed) on the trigger comment. |
| `BOOP_VALIDATE_ENABLED` | Job template | `1` (default) to run the findings validator (challenge pass) before narration. `0` skips the validator LLM call; the meta-review collapses to the pre-loop single re-pass. |
| `BOOP_META_REVIEW_PASSES` | Job template | Hard cap on the challenge → refine loop iterations (default `2`, floored at `1`). Fail-forward: after the cap, the run posts whatever findings survived the last challenge. |
| `BOOP_STE_LINT_ENABLED` | Job template | `1` (default) to run the STE polisher loop; `0` to bypass the LLM-driven rewrite (the mechanical pass still records drift telemetry). |
| `BOOP_STE_MAX_DRIFT` | Job template | Maximum drift count the STE polisher accepts. `0` (default) is strict; relax it for noisy models without code change. |
| `BOOP_STE_MAX_ITERATIONS` | Job template | Hard cap on the adaptive polisher loop. `5` by default; the loop also stops early on no-improvement plateau (two consecutive iterations without progress) so a high cap is safe. |

The runner exits 1 if any required env var is missing. The Job template
sets all of them; if a value is missing the Job fails to start.

## Lifecycle (`main`)

```
1.  Parse env, validate required vars
2.  Mint installation token                       ← auth
3.  PATCH status → "🤝 paw-shaken in"            ← status: auth
4.  git clone --depth 50, fetch --depth 200, checkout HEAD_SHA
                                                   ← clone
5.  PATCH status → "🥎 fetched"                    ← status: clone
6.  Build the boop prompt (orchestrator; narrate mode inlines the
    dispatched skills from the
    ConfigMap mount at /home/runner/.config/runner)
7.  PATCH status → "👃 sniffing"                   ← status: review
8. Call the OpenRouter SDK in-process (no subprocess, no PTY wrap)
      ↳ hard-kill at 25 min
9. Parse the assistant text for the structured block
10. **ste-lint-mechanical sub-stage** — deterministic drift count,
    no LLM call. Records `state.steDriftCount` on state.
11. **ste-lint-polisher sub-stage** — adaptive loop driving the
    dedicated STE polisher agent. 0..N SDK calls until drift
    ≤ `BOOP_STE_MAX_DRIFT`, the loop plateaus, or the budget is
    exhausted. Best version wins; loop skipped when
    `BOOP_STE_LINT_ENABLED=0`.
12. Post summary as PR comment                    ← done
13. Post each inline comment (best-effort)
14. PATCH status → "🦴 bone delivered"           ← status: done
```

Each `postStatus(stage, detail)` PATCHes the existing status comment
additively: a `<!-- boop-timeline -->` separator splits the receiver's
header from the runner's timeline. Earlier entries are trimmed if the
combined body exceeds 60 KB.

**QUB-114 — reaction mode on issue_comment triggers.** When the
review is triggered by an issue comment (the user wrote
`@BoopPr review` on a PR), the receiver sets
`BOOP_NO_STATUS_COMMENT=1` and the runner skips the entire
status-comment path. The author already saw the 👀 reaction
the receiver added; the runner does NOT create or PATCH a
status comment, and no interim PATCHes happen. The runner
adds a single terminal reaction to the trigger comment
via `postFinalReaction`:

- Done → 🎉 (hooray) reaction
- Failed → 👎 (-1) reaction

The author's view on a comment-triggered re-review is
`👀` → `🎉` (or `👎`). One reaction change, one
notification, no PATCH loop.

On any error, `postStatus("failed", err.message)` runs and the runner
exits 1. The Job's `activeDeadlineSeconds=1800` is the wall-clock
ceiling; the runner's 25-min SDK timeout is a tighter inner ceiling.

## GitHub App auth

In-process (no `go-github` equivalent; we use `jsonwebtoken` + `fetch`):

1. `jwt.sign({ iat: now-30, exp: now+600, iss: appId }, privateKey, { algorithm: 'RS256' })`
   — 10-min App JWT.
2. `POST https://api.github.com/app/installations/{installationId}/access_tokens`
   with `Authorization: Bearer <jwt>` → installation token (1h TTL).
3. Octokit client uses the installation token for all subsequent calls.

No persistence; the token lives for the lifetime of the pod.

## Clone

```js
git clone --depth 50 https://x-access-token:${token}@github.com/${owner}/${repo}.git /work/repo
git fetch --depth 200 origin ${baseRef} ${headSHA}
git checkout ${headSHA}
```

Shallow clone (50 commits), then a deep-enough fetch of the base ref and
head SHA so the diff between them is reachable. The checkout puts the
working tree at the PR head. Each step has a 5-min timeout.

## OpenRouter agent invocation

The runner calls `@openrouter/agent` in-process via `client.callModel`.
The agent SDK runs on top of the OpenResponses API and gives the
runner three things the pre-swap `chatSend` path lacked:

1. **Tool auto-execution.** The runner hands the agent a tool set
   (`run_command`, `read_file`, `git_diff` — see `lib/tools.ts`)
   and the SDK loops the model through tool calls until the model
   produces a text response or the step budget runs out. The
   walkthrough stays single-shot (no tools); the experts and
   narrator opt in.
2. **Bounded step count.** `callModel({ ..., stopWhen:
   stepCountIs(STEP_CAP) })` with `STEP_CAP = 10` keeps a runaway
   agent from eating the 25-min wall-clock budget; the timer still
   races the call as a hard kill.
3. **Structured response access.** `result.getText()` returns the
   final text after tool execution; `result.getResponse()` returns
   the OpenResponses response (`{ id, model, output, usage }`) so
   `extractUsage` can map the camelCase `Usage` shape into the
   runner's snake_case telemetry contract.

The model comes from `OPENROUTER_MODEL`; the API key is loaded
from the mounted `boop-secrets` file at startup and passed via
`env.OPENROUTER_API_KEY`. The 25-min hard-kill timer races the
SDK call; on timeout, `AbortController.abort()` surfaces an
`AbortError` and the runner treats it as a clean failure
(`postStatus("failed", "openrouter run exceeded 25-min timeout")`).

The SDK response carries the assistant text and the usage block
(`inputTokens`, `outputTokens`, `totalTokens`, `cost`, optional
`cachedTokens` and `reasoningTokens`). `buildTelemetry` rolls the
SDK response into the runner's telemetry shape and the dashboard
endpoint POSTs it on the runner's last status update.

No subprocess. No PTY wrap. The tool execute functions run in the
runner process (uid 1000 in the K8s Job); the `run_command`
guard denies network primitives and secret-mount references, and
strips the runner's process env from the spawned shell (PATH +
HOME + NODE_ENV only). The prompt's instruction hierarchy is the
primary control against a prompt-injected LLM trying to exfil;
the guard is the belt.

The runner's prompt is the assembled boop message; the agent
loops tool calls until it produces the final `=== SUMMARY === … ===
END ===` block or the step budget runs out.

## Prompt construction (`buildBoopPrompt`)

The runner uses a six-stage pipeline (QUB-95 + multi-expert):
walkthrough → pick experts → dispatch → gather → meta-review
→ narrate. Three LLM prompt templates are in play:

1. **Walkthrough** — `lib/walkthrough.ts:buildWalkthroughPrompt`.
   One LLM call reads the diff and produces a 10–20 sentence
   human-readable summary. The expert sub-agents consume it
   as shared context.
2. **Expert dispatch** — `lib/experts.ts:buildExpertPrompt`.
   Each expert is one LLM call. The system prompt is the
   skill's markdown (`review/<name>.md`, prepended by the shared
contract in `review/_contract.md`). The user
   message is the walkthrough + the diff + the PR context.
   The expert returns JSON: `{ findings: Finding[] }`.
3. **Narrator** — `lib/openrouter.ts:buildBoopPrompt`. The
   final LLM call synthesizes the walkthrough + the gathered
   expert findings into the structured block. The
   narrator does not walk the catalog (the dispatched skills did).

The orchestrator (`skills/boop/SKILL.md`) is read from the
ConfigMap mount at `/home/runner/.config/runner` and
inlined into the narrator's prompt. Only the dispatched skills'
markdown files are
read into the per-expert prompts (one per call) — they
are not inlined into the narrator's prompt. The
`..data -> ..2026_…` symlink can be transiently
inconsistent right after pod start, so each read retries
with a 1s linear backoff (5 attempts).

Frontmatter (`---\n…\n---\n`) is stripped from each file
before inlining so the model sees clean prompt content.

The reads go through the [rtk adapter](#rtk-adapter-qub-85) (QUB-85).
The adapter shells out to `rtk read` for compression; when rtk is
disabled or the binary is missing the reads fall back to raw
`fs.readFile`. The adapter is transparent to the rest of the runner.

The narrator's prompt (the only one the orchestrator
runner module builds) has the structure:

1. Role: "You are the narrator for the BoopPr GitHub App's
   multi-expert review. ..."
2. Output format spec (the `=== SUMMARY ===` / `=== INLINE COMMENTS ===`
   / `=== END ===` block — see
   [output format](./webhook-contract.md#output-format)).
3. Output rules: 3-8 inline comments, line numbers refer to file *after*
   diff, only on added/modified lines, no empty sections.
4. Orchestrator (boop skill body, frontmatter stripped). Describes
   the narrator's role: synthesize, do not re-walk.
5. Walkthrough (human-readable summary of the PR — see below).
6. Expert findings (the source material to synthesize).
7. PR context (owner/repo, PR number, head SHA, base ref, working dir).

## Output parsing (`parseReviewOutput`)

The model is required to emit exactly:

```
=== SUMMARY ===
<markdown>
=== INLINE COMMENTS ===
path/to/file.ext:LINE: <comment body>
path/to/other.ext:LINE: <comment body>
=== END ===
```

The parser:

1. Runs a regex that captures the SUMMARY body and the INLINE COMMENTS
   body. The regex is case-insensitive and tolerates whitespace.
2. Runs a structure sanity check on the SUMMARY body. A real review
   is at least 200 bytes, contains a markdown heading or a finding
   table, and does not look like a JS string-concat echo, a fake
   shell transcript, or a raw error string. Failures return an
   empty summary + a `parseError` reason; the runner skips the post
   and surfaces the reason in the status thread.
3. For each line in the INLINE COMMENTS block, matches
   `^(\S+?):(\d+):\s+(.*)$`. Skips lines that don't match. Builds
   `{ path, line, body }` records.

The runner then:

- Reconciles the summary's `## Findings` table against the canonical
  kill-filter findings (`lib/summary_reconcile.ts`). Rows are matched
  by id, patched to the canonical severity + path:line, and dropped
  when the id maps to nothing canonical (the boop-210 incident: the
  summary's B1 row pointed at the wrong line). When the table ends up
  with zero kept rows while inline comments exist — every narrator row
  dropped, or no table at all — the reconciler synthesizes rows from
  the inline comments so the posted summary never carries an empty
  Findings section next to posted inlines. A tagged inline
  (`findingId`) that maps to a canonical finding inherits that
  finding's tier; unknown or unmapped ids fall back to the Info tier.
  The `table_reconcile` log row carries `rowsSeen` / `rowsPatched` /
  `rowsDropped` / `rowsSynthesized` plus `canonicalFolded` — the
  dedupe record for canonical findings the narrator merged into
  another row or prose (`state.dedupeRecord`, emitted as `folded` in
  the artifact's findings.json and counted as `findingFolded` in the
  manifest). The 2026-09-16 retro: two experts posted the same
  finding, the table showed one row, and nothing said so.
- Posts the summary as a single `POST /repos/{owner}/{repo}/issues/{n}/comments`
  with the `## 🐾 Boop's review` (or `re-review #N`) header, the body,
  the `### Artifacts` block, and the standard footer. The artifacts
  block sits directly above the footer's git hash and names the run
  id, the dispatched lenses, and — when the run has an artifact dir —
  the bundle path (findings ledger, coverage, timing) and the
  per-lens stream digests; it links the receiver dashboard when one
  is configured. The 2026-09-16 retro: the comment's only run pointer
  was the footer hash while a 231-file evidence bundle sat unlinked
  on disk.
- Posts each inline as `POST /repos/{owner}/{repo}/pulls/{n}/comments`
  with `commit_id`, `path`, `line`, `side: "RIGHT"`. Each inline is
  independent — a single failure does not block the rest.

The summary body is trimmed to 65 KB (GitHub's hard cap on issue
comments) by replacing the tail with `…(truncated)`.

## STE polish (sub-workflow: `ste-lint-mechanical` + `ste-lint-polisher`)

After `parseReviewOutput`, the review sub-workflow's last two
stages drive the mechanical STE rules (no contractions, no
semicolons, no marketing adjectives, sentence-length cap) to the
configured threshold. They replace the old single-pass `lib/ste-lint.ts`
log-and-skip behaviour with a dedicated agent + adaptive loop.

**`ste-lint-mechanical`** is deterministic — runs
`lib/ste-lint.ts` against the narrator's draft, records the report
on `state.steDriftReport` and the total drift count on
`state.steDriftCount`. No LLM call. Always runs when a review was
produced; silently no-ops when the drift is already at or below
the threshold (so a clean narrator pass never triggers the
polisher).

**`ste-lint-polisher`** drives a dedicated STE polisher agent
(`apps/k8s/base/runner-config/skills/boop/agents/ste-polisher.md`)
in an adaptive loop. The polisher's prompt is narrow by design:
the draft + a surface-scoped violation list + the threshold. It
does not see the walkthrough, findings, or skill context — those
are the narrator's job. The polisher rewrites only the offending
spans and emits the full review back in the same structured
block shape.

The loop's stop conditions:

- Drift count drops to or below `BOOP_STE_MAX_DRIFT` (default 0,
  strict).
- Two consecutive iterations return the same drift count (no
  improvement plateau).
- Two consecutive iterations fail (SDK abort, timeout, parse
  error — the consecutive-failure stop). One failure still
  retries, so a single transient OpenRouter blip never shortens
  the loop; two in a row means the model is not producing usable
  output for this run.
- The polisher emits a `# ste-polisher: no improvement available`
  marker (a no-improvement signal the runner detects in the
  response tail).
- The iteration budget (`BOOP_STE_MAX_ITERATIONS`, default 5) is
  exhausted. The runner keeps the best version seen, not the last.

Every stop path returns the best version seen — the input draft
when nothing improved — so a partially polished review ships
rather than the run failing. (The 2026-09-04 review-all batch:
46 aborted polisher calls across 12 runs; before the
consecutive-failure stop, 7 of those runs burned the full budget
for zero improvement.)

Skipped entirely when `BOOP_STE_LINT_ENABLED=0`. The mechanical
stage still runs and emits drift telemetry on the dashboard's
STE polish panel; only the LLM loop is bypassed.

Why split mechanical from polisher: the mechanical pass is the
drift telemetry path the dashboard reads. The polisher is the
rewrite path. Splitting them means an operator can disable the
LLM loop (`BOOP_STE_LINT_ENABLED=0`) and still see drift counts
on the dashboard. It also means resume (QUB-92) can skip the
polisher stage cleanly when a prior pod already passed it.

## Status thread (`postStatus`)

The receiver pre-creates the status comment with a header like:

> 🐾 **Boop's on the case!** (review)
>
> Triggered by @alice
>
> Last commit: `a1b2c3d`. Sniffing now — updates will appear here.
>
> <!-- boop-timeline -->

The runner reads the comment, finds the `<!-- boop-timeline -->`
separator, and appends one line per stage. The header (label, trigger,
commit) is **not** modified.

If the combined body exceeds 60 KB, the older timeline is trimmed and
the new entry is appended.

### Progress checklist (`updateStatusChecklist`)

Above the timeline, the comment carries a task-list section between
`<!-- boop-checklist -->` and `<!-- /boop-checklist -->` markers. The
rows mirror the review pipeline (adapted from The Enforcer's workflow):

```markdown
- [x] Gather context (diff, files, walkthrough)
- [x] Check prior findings — none (first review)
- [x] Requirements gate — 5 findings kept, 1 rejected
- [x] Pattern + hierarchy check — cross-module-coupling, naming-clarity
- [ ] ~~Correctness / safety / surface area review~~ — skipped (no expert dispatched)
- [ ] Post inline findings — 3 posted
- [ ] Final summary — 👀 running
```

State lives in the comment body, not in runner memory: every update
parses the section back out of the current comment, merges the new
row states, and skips the PATCH when nothing changed. A resumed run
therefore picks up the exact checklist state the dead pod left
behind. Transitions are monotonic (`pending → in_progress → done`,
`skipped` terminal) so a late or out-of-order stage completion can
never un-check a row; details (the text after " — ") may be rewritten
as the run learns more.

Rows advance from the `onPass` hooks of the macro stages
(`runStages`) and the sniff sub-workflow (`runSubWorkflow`) via
`checklistUpdatesForStage` — fire-and-forget, best-effort (failures
are logged, never thrown), and skipped entirely in reaction mode
(`BOOP_NO_STATUS_COMMENT=1`). Expert rows split the dispatched
skills into pattern (`cross-module-coupling`, `naming-clarity`) and
correctness (`silent-fallbacks`, `assertion-intent`, `composition-tests`)
buckets; a bucket with no expert dispatched renders as skipped
rather than claiming a check the review never earned. The
"Post inline findings" row renders from what actually landed
(`postInlineComments`'s posted/skipped/attempted counts), not the
attempted count.

When the run fails, `postStatus("failed")` sweeps the checklist:
rows still pending or in progress move to
`~~row~~ — skipped (run failed)`, so the comment never shows a
permanently "👀 running" row under the ❌ entry. Rows already done
keep their state and detail. The 60KB timeline trim keeps the
checklist section (it sits above the timeline marker, inside the
kept prefix), so completed rows survive even on long-running PRs.

Status stages and emojis (must match the receiver's vocabulary):

| Stage | Emoji | Short label | Body |
|---|---|---|---|
| (initial) | 🐾 | `🐾 Boop's on the case!` | Initial header created by the receiver |
| `auth` | 🤝 | `🤝 paw-shaken in` | "Paw-shaken in — authenticated with GitHub at `<sha>`." |
| `clone` | 🥎 | `🥎 fetched` | "Boop fetched the repo at `<sha>`. Checking out the PR head and starting the multi-lens review." |
| `review` | 👃 | `👃 sniffing` | "Boop is sniffing — running the multi-skill review on `<sha>`." |
| `done` | 🦴 | `🦴 bone delivered` | "Boop brought you a bone. See the comment below." |
| `failed` | ❌ | `❌ lost the bone` | "Boop lost the bone. Check the Job logs for details." (with a `<details>` block carrying the error tail) |

## Review header

`src/review-header.ts` exports `reviewHeader(n)`. Must match
`github.ReviewSummaryHeader(n)` in `apps/receiver/internal/github/client.go`.

```
reviewHeader(1)   === "## 🐾 Boop's review"
reviewHeader(2)   === "## 🐾 Boop's re-review #2"
reviewHeader(10)  === "## 🐾 Boop's re-review #10"
```

`n <= 1` and falsy inputs collapse to the first-review header. Tests on
both sides pin this.

## Tests

```
cd apps/runner
make typecheck                         # tsc --noEmit
make build                             # tsc (writes dist/index.js)
make test                              # bun test src/*.test.ts src/lib/*.test.ts
make test-node                         # node --test --experimental-strip-types (parity)
```

`make test` runs the local test loop under Bun. The production
runner image still uses Node 22; this is a local-iteration
acceleration. `make test-node` runs the same suite under
`node --test --experimental-strip-types` so a divergence between
the two runtimes surfaces in CI before it surfaces in production
(node 22 strips the type annotations and runs the same source).
See [QUB-10](https://linear.app/qubit-quilt/issue/QUB-10/convert-runner-to-using-bun).

Tests are granular — one file per module under `src/lib/`:

- `src/lib/config.test.ts` — `loadConfig` (env → ctx, defaults, error cases).
- `src/lib/log.test.ts` — `makeLogger` shape and JSON stamping.
- `src/lib/security.test.ts` — `assertSafeRef`, `assertSafeSha`, `shortSha`, `readSecretFile`.
- `src/lib/git.test.ts` — `createCleanupRegistry` (parallel + idempotent) and `cloneRepo` (with mock fs + execFile; verifies each git argv, env, and the netrc/gitconfig content).
- `src/lib/openrouter.test.ts` — `callOpenRouter` (fake `callModel` returning a ModelResult-shaped object, success / 4xx / abort / no text / token mapping for both OpenResponses `inputTokens`/`outputTokens` and the legacy ChatUsage `promptTokens`/`completionTokens` shapes), `buildTelemetry` (success / failure stamp), `parseReviewOutput` (structure sanity check + the five 2026-08-03 failure shapes), `buildBoopPrompt` (mock fs; verifies H5 markers, lens ordering, frontmatter stripping, re-review vs first-review diff range, `stripOpenRouterPrefix`, the QUB-85 rtk-adapter path, and the QUB-<next tools-enabled / tools-disabled "What you are receiving" variants), `runNarrator` (agent branch happy path, SDK failure, AbortError, toolCount log line), and the `extractAssistantText` legacy chat-completion fallback.
- `src/lib/rtk.test.ts` — `createRtkAdapter` (QUB-85: BOOP_RTK_DISABLED bypass, missing-binary fallback, rtk CLI shape, per-call overrides, rtk-failure raw fallback, init memoisation, source getter, single-fallback-log, custom binary name).
- `src/lib/github.test.ts` — `mintInstallationToken`, `postStatus`, `postReview`, `postInlineComments` (parallel + partial failures), `cleanupPriorReview` (parallel fetches + pagination + error counting).
- `src/lib/ste-lint.test.ts` — the mechanical linter's rule set (contractions, semicolons, marketing adjectives, sentence length).
- `src/lib/ste-lint-agent.test.ts` — the polisher's focused prompt: surface-scoped violation list, threshold surfaced, no leakage of narrator context.
- `src/lib/ste-lint-runner.test.ts` — the adaptive loop: stops on threshold, stops on no-improvement marker, stops on plateau, respects iteration budget, returns the best version seen, skips entirely when `steLintEnabled=false` or drift is already under the threshold.

`src/index.test.ts` is the integration test: it drives `run(env, overrides)` end-to-end with every side effect stubbed — fetch returns canned responses, Octokit is a recording fake, `spawn` and `execFile` are stubs, `runNarrator` returns a canned review — and asserts the orchestration order (auth → review → done), failure paths, re-review cleanup gating, and defense-in-depth gates.

The `review-header.test.ts` mirrors
`apps/receiver/internal/github/review_header_test.go` — change one, change both.

## rtk adapter (QUB-85)

The runner's file reads (today: the SKILL.md and the review-skill files
from the ConfigMap mount) go through the rtk adapter in
`src/lib/rtk.ts`. The adapter is the single place the runner shells
out to `rtk read`; it routes reads through rtk when the binary is
present and falls back to raw `fs.readFile` when rtk is missing or
disabled. The runner-side kill switch is `BOOP_RTK_DISABLED=1`; the
rtk-side kill switch is `RTK_DISABLED=1` on the per-call execFile
env (also wired). Both are belt-and-suspenders: a future config edit
that re-enables rtk on one side does not bypass the other.

The image ships the rtk binary at `/usr/local/bin/rtk`, the
`config.toml` at `/home/runner/.config/rtk/config.toml`, and the
custom `filters.toml` at `/home/runner/.config/rtk/filters.toml`.
The custom filter (`boop-review-read`) caps the skill file reads at
400 lines and 500 chars/line so a runaway file cannot blow up the
prompt context. The trust store at
`/home/runner/.local/share/rtk/trusted_filters.json` is populated
at image build (`rtk trust --yes`) so the filter is on the trust
list the moment the pod starts — no interactive prompt, no first-run
gap.

Telemetry is killed at three layers: the config's
`[telemetry] enabled = false`, the baked env
`RTK_TELEMETRY_DISABLED=1`, and the per-call
`RTK_TELEMETRY_DISABLED=1` the adapter forwards. Tee lands at
`/work/rtk-tee` (an `RTK_TEE_DIR` env var) in `failures` mode so a
crashed rtk call's recovery hint stays in the same namespace the pod
owns.

The adapter's resolved mode (`rtk` or `raw`, plus the resolved
binary path or fallback reason) is logged on startup so an
operator tailing the pod can confirm rtk is in the expected path
without waiting for the first file read.

## Build

```
make docker-build IMAGE=ghcr.io/qubitquilt/boop-runner:dev
make docker-push
```

The Dockerfile supports `linux/amd64` and `linux/arm64` (QUB-85
acceptance). The current `boop-runner-set` Actions runner is arm64
and the cluster nodes are arm64, so the workflow pins
`platforms: linux/arm64`. The Dockerfile's rtk install RUN
selects the right prebuilt tarball from the GitHub release per
`TARGETARCH` and verifies a pinned SHA-256. To flip the workflow
to multi-arch, set `platforms: linux/amd64,linux/arm64` and the
existing per-arch buildx invocation will exercise the second
branch.

`npm install` runs `os=linux --cpu=arm64` so npm pulls the right native
binaries for the platform (the `@openrouter/sdk` postinstall has a
`scripts/check-types.js` step that runs in the build environment).

The image is run as the `ubuntu` user (uid 1000) so `/work` and the
home directory are writable for the runner. The ConfigMap mount
target (`/home/runner/.config/runner`) is created at build time
so the kubelet can mount there; the chown step intentionally
excludes that path because the kubelet overlays it at runtime.

## Failure modes

- **Env var missing.** Throws at startup, Job exits 1. The error is
  logged JSON; the status comment is never created (the receiver
  creates it pre-Job). The receiver's pre-created status comment stays
  stuck at the initial "🐾 Boop's on the case!" stage. To recover, re-trigger the
  webhook (push a commit) so the receiver submits a fresh Job.
- **Clone fails.** `cloneRepo` throws; `main` catches, `postStatus("failed")`,
  rethrows, Job exits 1.
- **OpenRouter SDK times out (25 min).** AbortController fires,
  `main` throws, `postStatus("failed", "openrouter run exceeded
  25-min timeout")`, Job exits 1.
- **OpenRouter SDK returns 4xx / 5xx.** `main` returns an empty
  review with the SDK error stamped on the telemetry
  (`telemetry.error`). The status gate rejects the empty summary
  with the SDK error in the reason; the run ends as `failed`.
- **OpenRouter SDK returns no assistant text.** `main` returns an
  empty review; the status gate rejects with `summary parse
  failed: no structured block`; the run ends as `failed`.
- **Summary PATCH fails.** Non-fatal; logged, the next stage PATCH
  continues. The status thread may have a gap.
- **Inline comment post fails.** Non-fatal; each one is independent and
  the rest still post. Logged per failure.

## Debugging a stuck run

```
kubectl get jobs -n dev-tools -l app=boop,pr-number=<N>
kubectl logs -n dev-tools -l app=boop,pr-number=<N> --tail=200
kubectl describe job -n dev-tools boop-<owner>-<repo>-<N>-<sha7>
```

The runner logs JSON to stdout. Stages: `start`, `auth`, `clone`,
`skill`, `narrator` (the SDK call), `status`, `review`,
`inline`, `done`, `fatal`.

## See also

- [skills.md](./skills.md) — the boop skill and its seven lenses.
- [webhook-contract.md](./webhook-contract.md#output-format) — the
  `=== SUMMARY ===` / `=== INLINE COMMENTS ===` / `=== END ===` block
  the runner parses.
- [architecture.md](./architecture.md) — system-level flow.
