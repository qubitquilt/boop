# BOOP-401: runner — drop the unusable Ruby source tarball

## Status

Landed (PR #386, `ff52bc7`).


## Goal

Stop downloading and shipping Ruby source that cannot run.

## Background

`apps/runner/Dockerfile` downloads and unpacks the Ruby 3.3
**source** tarball in the `toolchains` stage:

```dockerfile
RUN set -eux; \
    ...
    curl -fsSL "https://cache.ruby-lang.org/pub/ruby/3.3/ruby-${RUBY_VERSION}.tar.gz" \
         -o /tmp/ruby.tar.gz; \
    echo "${RUBY_SHA256}  /tmp/ruby.tar.gz" | sha256sum -c -; \
    mkdir -p /opt/toolchains/ruby; \
    tar -xzf /tmp/ruby.tar.gz -C /opt/toolchains/ruby --strip-components=1; \
    rm -f /tmp/ruby.tar.gz
```

There is no `make`, no `gcc` and no `ruby` in the result. The
runtime stage installs only `ca-certificates git libffi8 libssl3
zlib1g`, so the unpacked tree cannot be compiled. The Dockerfile
is explicit about it, and deliberately omits the symlink:

```dockerfile
# Ruby is omitted: the runtime image does not compile the
# source tree (no gcc / make / -dev packages), so `ruby`
# would be a dangling symlink
```

So a tenant repo with Ruby tests gets `command not found`, exactly
as it does today. The tarball contributes no capability.

What it does contribute:

- **Download time on every `build-runner` cold build.** Ruby 3.3.5
  source is around 20 MB compressed, pulled from
  `cache.ruby-lang.org` on the 290-second build that is already the
  slowest in CI.
- **Image weight.** Unpacked Ruby source is roughly 60 MB, copied
  into the runtime stage by
  `COPY --from=toolchains /opt/toolchains /opt/toolchains`.
- **False signal.** `/opt/toolchains/ruby/` existing suggests Ruby
  is available. A reviewer that sees the directory and does not
  read the comment wastes a tool call discovering otherwise.

The Dockerfile says the tree is kept "for completeness so a future
ticket (BOOP-301) can wire a prebuilt". BOOP-301 is the real
fix and is still future work.

## Scope

Remove the Ruby download and unpack block from the `toolchains`
stage, and remove the now-unused `RUBY_VERSION` and `RUBY_SHA256`
args.

Leave the rest of the symlink block and its comments alone,
including the `libffi8 libssl3 zlib1g` packages in the runtime
stage. The Dockerfile already justifies those as weight kept for
BOOP-301, they total a few megabytes, and removing them is a
separate call.

### Why not just wire the prebuilt now

Because that is BOOP-301 and it is a larger change: a prebuilt
Ruby means finding one, verifying it per architecture, and wiring a
second sha256 pin. Dropping the dead source is a strict subset of
that work and is reversible in one edit.

The honest downside is that `BOOP-301` then has nothing to build
on. It will unpack a prebuilt instead of a source tarball into the
same path. That is a better starting point, not a worse one.

## Non-goals

- **No BOOP-301.** No prebuilt Ruby, no image signing, no SBOM.
  Those stay future work.
- **No change to the other toolchains.** Python, Go, JDK and Rust
  are prebuilts that run today and are load-bearing.
- **No change to the entry-point sanity checks.** The runtime
  stage checks `python3`, `go`, `java`, `cargo` and `rustc`. Ruby
  is not in the list today and must not be added.
- **No change to the review-run `run_command` surface.** A repo
  with Ruby tests fails the same way before and after this change.
  What changes is that the image stops advertising otherwise.

## Acceptance

- `grep -n "ruby\|RUBY" apps/runner/Dockerfile` returns no download,
  unpack, or arg. The explanatory comments survive in shortened
  form so the next reader knows Ruby is absent **by design** and
  where BOOP-301 lands it.
- `apps/runner/Dockerfile` builds, and the resulting image's
  entry-point sanity checks pass unchanged.
- The image is at least 50 MB smaller than before.
- `build-runner` reports a shorter `Build and Push` step than the
  290s baseline.

## Risk

Low, and the failure is immediate and loud rather than subtle.

The risk is deleting the wrong thing. `RUBY_VERSION` and
`RUBY_SHA256` are declared as top-level `ARG`s **and** re-declared
in the `toolchains` stage. Removing only the stage-local pair
leaves the top-level declarations, which BuildKit warns about but
does not fail on, so the build goes green with the download still
present. Check both.

The second risk is that a future reader adds a `ruby` symlink and
gets a dangling link, which is what the existing comment already
warns about twice. Keep that comment.

## Related

- BOOP-203 — the toolchains stage this block belongs to.
- BOOP-301 — prebuilt Ruby plus image signing and SBOM; the
  ticket this unblocks by making its starting point honest.
- `docs/tickets/CI-AUDIT-2026-10-12.md` — the 290s baseline.