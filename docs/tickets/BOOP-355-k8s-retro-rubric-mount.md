# BOOP-355: k8s — mount the retrospective rubric into the Job

## Status

Landed with the retrospective wave (`f426c63`). Exit-criterion verification: not recorded. The wave's rubric is unmeasured (BOOP-346; BOOP-429 runs the gate) and the sampler ships disabled.


## Goal

Make `skills/boop/agents/retro.md` readable inside the retrospective Job.

This is a two-line change and it is a ticket because both edits are hand-written and **neither is covered by the skill-index generator**, so both are invisible to CI. That is exactly how they get forgotten.

## Background

The generator (`apps/runner/scripts/gen-skill-index.ts`) rewrites four artifacts from `review/*.md` frontmatter: `skill_index.gen.ts`, the `configMapGenerator.files` block in `apps/k8s/base/kustomization.yaml`, `skillvolumes_gen.go`, and `skills/skill_seed.json`. `gen-skill-index.test.ts` is a drift guard that byte-compares all four.

`agents/retro.md` is **not** in `review/`. It is a system prompt for a non-dispatchable agent, exactly like `agents/ste-polisher.md`, and `ste-polisher.md` is not in the generated set either. A file outside `review/` needs two hand edits:

1. A `configMapGenerator.files` entry in `apps/k8s/base/kustomization.yaml`
2. A `KeyToPath` in the **hand-written prefix** of the `Items` slice in `jobbuilder.go:407-419` — not in `boopReviewSkillItems`, which is generated

The second edit is the trap. `boopReviewSkillItems` is generated and appends *after* the hand-written prefix, so a retro entry added to the generated file would be clobbered by the next `gen-skill-index.ts` run. The existing prefix is exactly three entries — `skill-boop`, `skill-boop-agent-ste-polisher`, `skill-boop-resource-persona` — and retro is the fourth.

## Scope

### 1. `apps/k8s/base/runner-config/skills/boop/agents/retro.md`

The rubric body from BOOP-346. Same frontmatter shape as `ste-polisher.md` — `name` + `description`, stripped by `stripFrontmatter` (`prompt_parts.ts`) before it becomes a system prompt.

This file is the rubric's **only** home. It is not duplicated in `review/` and not added to the catalog.

### 2. `apps/k8s/base/kustomization.yaml`

Add to the hand-written part of `configMapGenerator.files`, beside `skill-boop-agent-ste-polisher`:

```yaml
- skill-boop-agent-retro=runner-config/skills/boop/agents/retro.md
```

**Do not add it between the `# BEGIN review-skills (generated)` and `# END review-skills (generated)` markers.** The generator rewrites that block wholesale (`gen-skill-index.ts:180-198`) and on first run it anchors on the `skill-boop-agent-ste-polisher=` line, throwing if that anchor is missing (`gen-skill-index.ts:194`). A retro entry inside the block would be silently deleted.

Note the ConfigMap's 1 MB etcd cap (`runner-config/README.md`). The rubric is a few KB against a ConfigMap already carrying 28 skills — no budget concern, but the README's git-sync escape hatch is worth knowing about if a future retro rubric grows.

### 3. `apps/receiver/internal/webhook/jobbuilder.go`

Add to the hand-written `Items` prefix:

```go
{Key: "skill-boop-agent-retro", Path: "skills/boop/agents/retro.md"},
```

So the prefix becomes four entries. `buildRetrospectiveJob` (BOOP-351) mounts the same `boop-runner-config` ConfigMap, so no separate volume is needed.

### 4. `apps/receiver/internal/webhook/skillvolumes_gen.go`

**Untouched.** `tenant_skills.go:32-48` derives the admin catalog by walking `boopReviewSkillItems` with the prefix `skill-boop-review-`, so a hand-written `skill-boop-agent-retro` entry does not appear in `GET /api/skills`. Correct — the retro is not a tenant-selectable skill.

Add a comment at the hand-written prefix noting that entries there are not generated and that `gen-skill-index.ts` will not recreate them.

## Non-goals

- **No change to `gen-skill-index.ts`.** Retro is not a `review/` skill and must not enter `SKILL_INDEX`, `MAX_DISPATCH_SKILLS`, or the tier quota system. Retro cost is bounded by the sampler, not by a tenant's skill allowance.
- No `skill_seed.json` row. The retro is platform-owned, not tenant-togglable.
- No `RUNNER_MODEL` or temperature knob. That comes from `agents.experts.retrospective` in `agents.yaml` (BOOP-346), which needs no mount change.
- No separate ConfigMap for the rubric. One volume, four entries.

## Acceptance

- `boop-retro.md` is readable at `/etc/boop/skills/boop/agents/retro.md` inside a retro Job.
- `gen-skill-index.ts` run after the change produces **no diff** to `kustomization.yaml`, `skill_index.gen.go`, `skillvolumes_gen.go`, or `skill_seed.json`.
- `GET /api/skills` does **not** list `retro`.
- A review Job's mounted file list is unchanged — the retro entry does not perturb the review path.
- A build of the overlay succeeds and the ConfigMap stays under the etcd size limit.
- The rubric's `description` frontmatter survives `stripFrontmatter` with no fence residue.

## Effort

~20 lines plus a live-mount verification. The risk is entirely in **not** doing it — two hand edits, no CI coverage.

## Related

- BOOP-346 — the rubric text and the offline harness that reads it locally
- BOOP-351 — mounts `boop-runner-config` into the retro Job
- BOOP-352 — `config.ts:120` gains `RETRO_RUBRIC_FILE = "agents/retro.md"`
- `apps/k8s/base/runner-config/README.md` — the ConfigMap size budget and git-sync escape hatch
- `apps/runner/scripts/gen-skill-index.ts:194` — the anchor line whose absence makes the generator throw