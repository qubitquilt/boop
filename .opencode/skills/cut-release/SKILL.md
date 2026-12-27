---
name: cut-release
description: Cut, ship, or hotfix a BoopPr unified release; prepare release notes; or roll production back to the previous release. Use when the user asks to cut/ship/release a version, prepare changelog or release notes, do a staged-batch release, or roll back the live deployment.
---

# Cut a release

Drive a unified BoopPr release end to end — or stop at the exact
gate that needs the maintainer. This skill is intentionally thin:
the procedure lives in exactly one doc,
[docs/release-runbook.md](../../../docs/release-runbook.md), and
this file restates none of its rules. Follow the runbook; link
here, never copy from it.

## Gates (non-negotiable, before any live dispatch)

1. **Staged batch, not per-merge.** Merging to `main` is not a
   release and deploys nothing. Production moves only on a live
   `release.yaml` dispatch.
2. **Maintainer approval first.** Explicit maintainer approval
   of the version number _and_ the rendered changelog notes is
   required before any live dispatch. Unapproved notes never
   ship; there is no edit-after-publish step.
3. **Dry-run first.** Always run the `dry_run=true` dispatch and
   read its result before the live one. A failed validate step
   mutates nothing — fix and re-run the dry-run, never skip to
   live.

## Procedure

Follow [docs/release-runbook.md](../../../docs/release-runbook.md)
top to bottom: freeze the batch, pick the version, author and
preview `changelog/<version>.md`, dry-run, live dispatch, watch
the wave, verify. For a rollback request, follow the runbook's
Rollback section (one fail-closed sync dispatch at the previous
version) — do not improvise tag moves or hand pins unless the
runbook's escape hatch is invoked by the maintainer.

## Stop conditions

Stop and report instead of proceeding when any of these is true:

- The maintainer has not approved the version + notes.
- The dry-run fails, or `main` moved in a way the batch freeze
  did not intend (name the extra merges; let the maintainer
  decide whether they ride along).
- The live wave ends incomplete: draft unpublished, tag burned,
  no sync dispatched. Do not publish by hand, do not reuse the
  version. Offer the runbook's two exits (finish-at-tag vs
  fix-forward) and let the maintainer choose.
- Publish succeeded but the sync dispatch failed: report the
  printed manual recovery command; do not cut a new release to
  fix a pin step.
- Anything in the runbook's Never-dos list is being asked of
  you (version reuse, hand-pushed tag as release substitute,
  `--admin` merges, live-cluster writes).

## End-state reporting

End every release task with this block, each line evidenced or
marked pending — never claimed from inference:

- Release run id + conclusion; six build conclusions.
- Tag name and target SHA; dispatch-time `main` SHA (flag any
  merges that rode along).
- GitHub release URL, published (not draft), assets present.
- Sync run id; pin PR number + merged state.
- `/api/version` proof from app and admin (version + commit),
  or the settle-window caveat with the time it was checked.
- Pending maintainer-verifiable visuals: console footers, next
  Job on the new runner image.
- If failed: which stop condition fired, state left behind
  (draft/burned tag/live-but-unpinned), and the exact next
  command or decision needed.
