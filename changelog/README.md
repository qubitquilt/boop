# Release notes source

One file per release: `changelog/<version>.md`, named by the bare
version it ships (for example `changelog/1.0.0.md` for tag
`v1.0.0`). The release workflow renders the newest entry into the
single GitHub release body and takes the release title from it;
there is no generated-from-commits fallback. An entry must be
merged to `main` before the release is dispatched — the workflow
fails closed without one.

```md
---
version: 1.0.0
date: 2026-12-26
title: One unified headline here
---

Optional intro paragraph shown above the groups.

### New

- Something a user could not do before. (thanks to @contributor)

### Improvements

- Something they could do works better now.

### Fixes

- Something was broken; name the symptom.

### Misc

- Packaging, configuration, retirements, bundled tool versions.
```

Rules the renderer enforces (`.github/scripts/release-notes.sh`,
contract-tested by `.github/scripts/test-release-notes.sh`):

- Frontmatter carries `version` (must equal the file name) and
  `title` (two to six words naming the headline change, in the
  style of OpenChamber's changelog validator).
- The body carries at least one grouped `###` section. Sections
  may appear in any order in the source; use `New`,
  `Improvements`, `Fixes`, and `Misc`. Empty sections are omitted
  by the author, not invented by the renderer.
- Bullets are one user-visible change each, prefixed with the
  area when it helps (`Chat:`, `Git:`), and credited inline with
  `(thanks to @login)` when a contributor drove the change.
  Write for the person upgrading, not from the commit subject.

To cut a release: merge the changelog entry, then dispatch the
`Release` workflow with the bare version (see
[docs/development.md](../docs/development.md#cut-a-release)).
