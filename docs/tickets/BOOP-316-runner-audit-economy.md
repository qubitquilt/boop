# BOOP-316: runner — audit economy from the 2026-09-09 third run

## Status

Landed in the OpenRouter + audit-hardening wave (`4ffe6ff`, squashed from `feature/local-run-improvements`). Exit-criterion verification: not recorded. Authored there as `316cb85`.


## Goal

Cut the measured waste in the dispatch pipeline that the
2026-09-09 higharc/canon#1 third run surfaced (the first run
with BOOP-315 streams on disk). 17.3 min, ~$0.112, 10 findings,
0 rejected — a healthy audit, but the stream digests now give
exact turn/tool/wall counts per stage, and three stages show
spend that produced no information:

| # | Measured waste | Evidence (this run) |
|---|---|---|
| 1 | Tool guard false positives on `go env` | 3 blocked calls + recovery turns (2 scenario-walk, 1 narrate) |
| 2 | Narrator re-runs the experts' verification | 23 tool calls, 420 s, 12,283 events = 35% of run wall |
| 3 | Validator confirmed 10/10 unconditionally | 378 events, zero rejections, zero rationale recorded |
| 4 | Polisher burned 4 iterations on drift = 1 | iteration 1 timed out, 2–4 no improvement, loop stopped with drift unpolished |
| 5 | Finding impact under-claimed | F1 titled "one-step revert"; actual branch (`steps=0` → `m.Down()`) reverts all |

## Background

BOOP-315 made the pipeline's behaviour observable: every stage's
`<stage>.summary.md` digest lists every tool call with args,
result preview, and duration, every reasoning block, and the
turn timeline. The five items above are read directly off those
digests — the same read is the acceptance check.

Item 1 is a correctness bug in the tool guard: `go env
GOMODCACHE` is a config query, not an env dump. The guard blocks
the token `env` wherever it appears, so the model had to route
around the denylist (three times this run), and each workaround
turn is wall time + tokens. Item 5 is the safe-direction class
of audit error: the finding quoted the right mechanism but
understated its own blast radius; a rule in the expert prompt
pins impact claims to the exact branch that executes.

## Scope

1. **Tool guard: exempt `go env <var>`** (`lib/tools.ts`). The
   `env` denylist token fires on the token wherever it appears.
   When the previous token is `go`, `env` is the Go toolchain's
   config query — allow it. Bare `env`, `printenv`, `set`, and
   `env` in any other position stay blocked. (The child env the
   runner passes to execFile carries only PATH/HOME/NODE_ENV, so
   the dump itself reveals nothing — the guard is defense in
   depth, and `go env` is squarely on the benign side.)

2. **Narrator prompt: verification is done, reconcile don't
   re-run** (`openrouter/prompt.ts`). Add explicit guidance in
   the multi-skill tools paragraph: the experts already verified
   their findings with tool calls (the finding bodies carry the
   evidence); the narrator spot-checks line numbers while
   reconciling and does not re-run test suites, builds, or
   probes the findings already cite. If narrate wall time does
   not drop measurably on the next run, the follow-up is tool
   restriction (`git_diff` + `read_file` only) — this ticket
   ships the prompt change only.

3. **Validator: feed the evidence, record the rationale**
   (`validate.ts`, `types.ts`).
   - When `deps.streamsDir` + `deps.runId` are set, read each
     dispatched expert's stream digest
     (`<streamsDir>/<expert>/<expert>.summary.md`, capped) and
     append an "Expert verification evidence" section to the
     challenge prompt, so the validator can ground its verdicts
     in the expert's tool results instead of rubber-stamping
     well-written bodies. Digest read failure = silent skip.
   - Make the per-verdict `reason` carry through to the
     findings: `applyVerdicts` stamps a `validatorReason` on
     confirmed findings (additive `Finding` field, omitted when
     the validator was unavailable). Rejected findings already
     carry `rejected_reason`.

4. **Polisher: bounded budget for small drift**
   (`ste-lint-runner.ts`). When the initial drift count is ≤ 2,
   cap the loop at 2 iterations. This run spent 4 calls (one a
   full 60 s timeout) to end where it started; two attempts is
   the useful signal for a one-surface rewrite. Normal drift
   keeps `ctx.steMaxIterations`.

5. **Expert prompt: impact claims quote the branch**
   (`experts.ts`). One rule added to the output rules: when
   stating impact, name the exact code path that executes
   (`steps=0 → m.Down() reverts every migration`), never more
   favourably than that path implies.

## Non-goals

- Narrator reasoning-effort or tool-restriction changes (the
  prompt guidance is the cheap lever; restriction is a
  follow-up if the next run's digest still shows narrate wall
  dominance).
- Feeding the full stream digests to the narrator's prompt
  (byte bloat on an already-large prompt; the finding bodies
  already carry the experts' evidence).
- Redesigning the validator's skip conditions around finding
  overlap — the challenge is valuable exactly when findings
  disagree, and the evidence feed is what gives it teeth.

## Acceptance

- `assertSafeCommand("grep -n x go.mod && go env GOMODCACHE")`
  does not throw; `env`, `printenv`, `env curl …` still throw.
- The narrator prompt carries the reconcile-don't-re-run
  guidance.
- A validate call with `deps.streamsDir` populated includes the
  expert digests in the prompt; confirmed findings carry
  `validatorReason` when the validator gave one.
- A review with initial drift ≤ 2 runs at most 2 polisher
  iterations.
- The expert prompt's rules include the impact-branch rule.

## Effort

~150 lines including tests. All five are small, isolated, and
each is verifiable off the next run's stream digests.

## Related

- 2026-09-09 higharc/canon#1 third run (first run with BOOP-315
  streams; this ticket's evidence source).
- BOOP-315 — the streams that made every number in this ticket
  measurable.
- BOOP-309 — prompt caching (80% cache-read ratio this run;
  healthy, no action).
