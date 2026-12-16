# Output Format

The runner parses the LLM's response as a single structured
block. The block is fenced between `=== SUMMARY ===` and
`=== END ===` markers. The runner also drives an STE polish
loop on the parsed output before posting — the mechanical
linter (`apps/runner/src/lib/ste-lint.ts`) flags drift and the
dedicated polisher agent rewrites the offending spans. See
[STE polish (runner-side)](#ste-polish-runner-side) for the
flow.

This document is the contract the LLM agrees to when it
emits a review. The seven lenses share the contract; the
runner does not parse per-lens output.

---

# The block

```
=== SUMMARY ===
<one well-formatted Markdown summary of feedback from the review>
=== INLINE COMMENTS ===
<empty line, or one inline comment per line in this exact format:>
path/to/file.ext:LINE: <comment body>
path/to/other.ext:LINE: <comment body>
=== CONFIDENCE ===
<high|medium|low — one line, the merge signal>
=== END ===
```

The runner reads the **last** `=== SUMMARY === ... === END ===`
block it finds. Anything before the block (thinking aloud,
walking the lenses) is allowed and is discarded. Anything
after `=== END ===` is discarded.

---

# The SUMMARY section

The SUMMARY is the single PR comment posted under the
`## Boop review` header. Use the structure in
`SKILL.md` under "What goes in SUMMARY":

- **TL;DR.** One to three sentences. What the PR does, the
  one area most worth attention, the merge-readiness
  signal.
- **Findings table.** Tier-prefixed IDs (`B1`, `F1`,
  `O1`, `Q1`) with file:line and a one-line summary.
- **Inline comments.** Short prose calling out the most
  important comments by their ID. The full detail is in
  the INLINE COMMENTS section.
- **Non-Issues (explicitly verified).** A bullet list of
  what Boop checked and confirmed is *not* broken. Name
  the lens that did the check so the author can weight
  the confidence.
- **What this PR does well.** One to three specific
  positive observations. Genuine praise, not filler.

Close with a single line: `Approving` | `Changes
requested` | `Commented`. One token. The runner strips it and derives
the posted verdict from the findings and coverage, so write the token
that matches the findings.

---

# The INLINE COMMENTS section

One line per inline comment, in `path:line: body` form.
The runner posts each line as a separate line-pinned
review comment.

```
path/to/file.ext:LINE: <comment body>
```

Rules:

- The path is the file path as it appears in the diff
  (relative to the repo root).
- The line is the line number *after* the diff is applied
  (right-hand side of the GitHub diff view).
- The body is plain prose, one to three sentences. No
  tier prefix. No `**B1**:` marker. No formula.
- The line must be a line the diff added or modified.
  Inline comments on unchanged code are rejected.
- Three to eight inline comments. If the audit found
  more, prune to the most important.
- The body is what the author sees on the diff. Apply
  the Voice Contract in full.

If the audit has no inline-comment-worthy findings, leave
the section empty. Do not pad it.

---

# The CONFIDENCE line

One of `high`, `medium`, or `low`. The runner records this value for
comparison and posts a badge derived from the findings and coverage.
The badge is the merge signal: is the change safe to merge against its
intended behavior?

| Value | Meaning |
|---|---|
| `high` | The run covered the change and no Blocking finding is open. Follow-ups and Optional findings are listed and do not lower it. |
| `medium` | No Blocking finding is open, but coverage was partial (an expert or chunk failed, or classification degraded). |
| `low` | A Blocking finding is open, or the audit did not run. Not safe to merge without changes. |

A missing or unrecognized CONFIDENCE value does not block a review.

---

# What the runner rejects

The structure sanity check (in
`apps/runner/src/lib/openrouter/parser.ts:parseReviewOutput`)
rejects four common failure shapes so the runner does
not post garbage to the PR:

1. **JS string-concat echo** — the LLM mirrors a test
   file's `"...\n" + "..."` pattern. Caught by
   `\\n"\s*\+\s*\n` and `^\s*\+[ \t]+"`.
2. **Fake shell transcript** — a body that looks like
   `$ git log` output with no markdown heading. Caught
   by `^\s*\$ git /m` without a `^##` heading.
3. **Raw error string** — `Error: ...` at the top with
   no markdown heading. Caught by `^\s*Error: /m`
   without a `^##` heading.
4. **Build header** — `> build · ...` at the top with
   no markdown heading. Caught by `^>\s*build\s*·/m`
   without a `^##` heading.

Plus three length and shape floors:

- The summary must be at least 200 bytes.
- The summary must contain a `##` heading (TL;DR or
  Findings or Non-Issues) or a markdown table.
- The summary must not be empty.

A failed structure check returns `summary: ""` and
`parseError: "<reason>"`. The runner skips the post and
surfaces the reason in the status thread. The author
never sees a garbage review.

---

# STE polish (runner-side)

The runner drives the mechanical STE rules through two sub-stages
of the review sub-workflow (`ste-lint-mechanical` + `ste-lint-polisher`).

**`ste-lint-mechanical`** is the deterministic linter
(`apps/runner/src/lib/ste-lint.ts`). It runs on the parsed
summary and the inline comment bodies and records the drift count
on `state.steDriftCount`. No LLM call. Always runs when a review
was produced.

**`ste-lint-polisher`** is the rewrite agent
(`apps/k8s/base/runner-config/skills/boop/agents/ste-polisher.md`).
It is driven in an adaptive loop until the drift count drops to
or below `BOOP_STE_MAX_DRIFT` (default 0), the loop plateaus, or
the iteration budget (`BOOP_STE_MAX_ITERATIONS`, default 3) is
exhausted. A draft with two or fewer hard violations gets one
attempt. The polisher rewrites only the offending spans and returns
only the surfaces it rewrote; the runner puts them back into the
draft it handed over. The LLM is the source of truth; the linter
surfaces drift and the polisher perfects it.

The linter follows the two-pass STE80 method. Pass 1 removes AI
tells (`§n`); Pass 2 fixes the sentence that is left (`Sn`).

Pass 1, hard unless noted:

- **§1** not-X-but-Y; **§2** dramatic closers; **§3** deep-sounding
  sayings; **§4** run-ups; **§5** arguing with no one.
- **§8** dashes used as glue. No em dashes, en dashes, or spaced
  double hyphens in prose. Code, paths, and URLs are exempt.
- **§13** inflated significance; **§15** shallow `-ing` riders;
  **§17** borrowed authority; **§22** chatbot residue; **§23**
  knowledge-limit hedges.
- **§12** AI words: `seamless`, `robust`, `powerful`, `leverage`,
  `cutting-edge`, `world-class`, `pivotal`, `serves as`, `boasts`.
- **§9** stacked hedges, **§14** vague association, **§21** curly
  quotes, and the contraction half of **S15** are advisory. They are
  listed for the polisher but never count toward the threshold.

Pass 2:

- **S2** sentence length. Instructions under 22 words, descriptive
  prose under 27.
- **S13** paragraph length. Six sentences at most.
- **S15** no semicolons (hard); no contractions (`it's` becomes
  `it is`) is advisory. A heading is a label, not a sentence, so the
  semicolon in `## TL;DR` is not drift.

Active voice, simple tenses, plain verbs, and one-name-per-thing are
checked by the Voice Contract in `SKILL.md`, not mechanically: they
need a semantic parser the runner does not have. The linter is the
guard rail for the rules above, and the polisher rewrites what it
flags.

---

# Empty-SUMMARY escape hatch

If Boop genuinely cannot write a real review (the diff is
empty, tests do not run, the change is outside scope), emit
an empty `=== SUMMARY ===` block. The runner treats this
as a clean failure: it does not post to the PR, it logs
the reason in the status thread, and it surfaces the
failure on the dashboard. The author can then either
push a new commit to retrigger or `@BoopPr review` the
PR to re-engage.
