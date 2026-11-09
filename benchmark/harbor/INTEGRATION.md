# The Harbor runtime fits Boop — integration note (BOOP-462)

The readiness note the ticket asks for: recorded before any trial runs and
before any model spend. Zero trials ran while this note was written; the only
spend so far is the downloads `build-payload.sh` makes from nodejs.org,
GitHub releases, and deb.debian.org (no model API calls).

## What was installed

Per the pinned upstream ref (`benchmark/harbor/install.sh`, ReviewBench PR #51
`docs/HARBOR.md` §2):

| Component                  | Resolved                                                                                                                                                   |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reviewbench-harbor`       | `0.1.0rc10` @ `refs/pull/51/head` = `d15d84fa991dab914b3cf4e1c3e0c9b3ed909b53`                                                                             |
| `harbor` (Harbor fork pin) | `0.24.0` (the fork commit is resolved by uv at install time; record it per run)                                                                            |
| Dataset                    | `review-bench/reviewbench-public@v1`, 219 task packages, `reviewbench-check-dataset` passes (`Harbor schemas and content digests validated for 219 tasks`) |
| Profile                    | `source_commit` `ab385e76c48ef17f67d43ccbc25cdbe4a45b47a2` — see the dataset's `profile.json` for the full identity                                        |

The PR ref is a temporary pre-release source, not an immutable release;
`install.sh` prints the resolved SHAs so every run's evidence can record them.

**Freshness check (2026-11-09).** The pins above are still current:
`review-bench/reviewbench-public@v1` is the only published dataset version
(`v2` and `v1.1` are not found), and its `source_commit` predates the last
corpus/golden changes, so the published packages match current `main`'s data.
The runtime's `scripts/harbor` last changed at the PR-51 merge itself
(2026-10-17) — the only release tag, `harbor-runtime-v0.1.0rc1`, points one
commit _earlier_ than the PR-head pin we install, so the PR ref is the newer
state (as `docs/HARBOR.md` instructs). Two upstream moves to watch, neither
requiring action now:

- upstream Harbor released **0.25.0** (2026-10-25), but the plugin asserts
  `harbor == 0.24.0` and the fork's native upload-metric projection
  (`harbor/upload/metrics.py`) is still absent upstream, so the fork pin
  stands until ReviewBench republishes the runtime;
- a pending upstream PR removes duplicate same-file golden findings, which
  would change the golden set and therefore require a new dataset version —
  any result recorded against `v1` stays a distinct series from a future `v2`.

The leaderboard judge is still Claude Sonnet 5 (`docs/METHODOLOGY.md` §5.3)
while the Harbor package judges with Claude Opus 5, so the two judge series
below are upstream's current state, not a local artifact.

## The allowlist verdict: covered, no upstream ask needed

Every frozen `task.toml` (all 219, machine-checked) declares:

```toml
[agent]
network_mode = "allowlist"
allowed_hosts = ["api.openai.com","api.anthropic.com","generativelanguage.googleapis.com",
  "api.github.com","api.githubcopilot.com","api.individual.githubcopilot.com",
  "api.business.githubcopilot.com","api.enterprise.githubcopilot.com",
  "api.deepseek.com","openrouter.ai"]
```

Hosts Boop's bench pipeline reaches inside the sandbox, against that list:

| Egress                                          | Host                                                                                                      | Verdict                                                                                 |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Chat API (`@openrouter/sdk` default server)     | `https://openrouter.ai/api/v1` → `openrouter.ai`                                                          | on the list                                                                             |
| Decisions module (Jev)                          | `https://openrouter.ai/api/alpha/decisions` → `openrouter.ai` (`apps/runner/src/lib/decisions/client.ts`) | on the list, same host                                                                  |
| GitHub reads                                    | none by construction in bench mode (`apps/runner` GitHub reads are absent from the adapter)               | nothing to allow                                                                        |
| Judge (the plugin's verifier, not the reviewer) | `api.anthropic.com`                                                                                       | on the agent list and the verifier's own list, which is exactly `["api.anthropic.com"]` |

The Decisions module is on/off at the gate (`BOOP_DECISIONS_ENABLED`,
`BOOP_DECISION_MODEL`, read per-decision by policy); both states egress only
`openrouter.ai`. **Verdict: the frozen allowlist covers Boop's provider, and
the decisions module is a no-op for egress.** No `--allow-agent-host` is
passed by the wrapper — "an adapter cannot override the dataset's network
policy", and the wrapper adds none.

One caveat recorded for the record: the allowlist entry is the apex
`openrouter.ai`, not `api.openrouter.ai`. The SDK's and the decisions module's
URLs both use the apex, so the match holds; if either ever moved to the
`api.` subdomain the gap would be an upstream ask (ReviewBench owns
`profile.json` / the task export), not a local bypass.

## The Docker kernel check

Harbor's egress control needs the daemon host kernel to support nftables fib
inet rules. The gate is `DockerEnvironment._egress_control_kernel_support()`,
run exactly as `docs/HARBOR.md` §3 prescribes:

```bash
"$(uv tool dir)/reviewbench-harbor/bin/python" - <<'PY'
from harbor.environments.docker.docker import DockerEnvironment

if not DockerEnvironment._egress_control_kernel_support():
    raise SystemExit("Docker kernel lacks Harbor's required network-isolation support.")
print("Docker kernel check passed.")
PY
```

The probe runs a container, so it measures the Docker daemon's kernel — on
Ubuntu, Docker Desktop's VM, or WSL2. Docs record the WSL2 caveat: kernels
older than the validated 6.18.x WSL kernel fail the `CONFIG_NFT_FIB_INET`
requirement. **Status at writing: this repo's dev environment has no Docker
daemon, so the check is a per-host gate to run on the compute chosen for
BOOP-460. It passes on hosts meeting the documented kernel requirement, and
BOOP-460's runbook repeats it as step one of the ladder.**

### The compute choice has one more constraint: this repo's CI guard

The ticket names `ubuntu-latest` as an option, but this repo has a settled
policy against GitHub-hosted runners: BOOP-378 moved every job onto the
self-hosted ARC `boop-runner-set` (GitHub bills hosted minutes and not
self-hosted minutes), and `ci-runner-guard.yaml` fails any workflow change
that reintroduces a hosted `runs-on:` — the required check "no GitHub-hosted
runners" scans for exactly `runs-on: (ubuntu|windows|macos)-(latest|N)`.
A ladder workflow on `ubuntu-latest` would fail that guard, so the hosted
route would need an explicit policy reversal, not just a new workflow.

The self-hosted route does not fit either, as built today: the homelab
cluster nodes and `boop-runner-set` runners are arm64 (docs/deployment.md),
which is the BOOP-410 failure mode — the Harbor sandbox and its payload are
x86-64-only. So the realistic compute options for the ladder are:

- **a local amd64 host** running `harbor` operator-side — no workflow, no
  guard interaction, keys stay operator-supplied per-run env (the epic's
  stated surface), and the smoke (BOOP-461) plus the ladder (BOOP-460) both
  run there unchanged;
- **an amd64 self-hosted runner** added to the ARC scale set — still free of
  hosted minutes, but the scale set is owned by `homelab-infra`
  (`apps/dev-tools/github-runner/overlays/pugquilt/`), so it is upstream
  infra work, and it needs amd64 hardware;
- **`ubuntu-latest`** — amd64 with Docker preinstalled, but billed minutes,
  off-policy per BOOP-378, blocked by the required guard, and the full
  219-PR ladder (~2,190 trials × the wall clock) would be a large bill on
  the small runners' disk/CPU anyway.

Nothing in this epic requires CI: the wrapper, payload and checker all run
from a shell. BOOP-460 records the compute choice when the ladder actually
runs; until then this note's job is to keep the constraint visible.

### An Intel Mac mini is the right architecture, with one open question

An Intel Mac mini is an amd64 host, which is the decisive requirement: its
Docker daemon runs Linux containers natively (no QEMU), so the sandbox, the
payload's node/rtk binaries, and BOOP-410's `--platform linux/amd64` image
build all run at native speed. It is a local host, so no workflow, no
runner-guard interaction and no hosted minutes.

Apple Silicon (an M-series mini) is **not** suitable: it is arm64, the exact
BOOP-410 failure mode (bun's x86_64 binary SIGILLs under QEMU), and Harbor
passes no `--platform`, so the frozen task image — pinned by a
single-platform amd64 digest (`node:22-bookworm-slim@sha256:efd0ab…`, verified
against the registry) — would run only under emulation, with the payload's
amd64 node binary alongside it. 8 GB of RAM is also below one trial's
request (2 CPUs / 4 GB), leaving no room for concurrency. An Apple Silicon
Mac can still drive the run against a remote amd64 daemon
(`DOCKER_HOST=ssh://…`, which Harbor supports), but it cannot be the run
host.

The open question is the container kernel. On macOS the containers run in
Docker Desktop's Linux VM, and ReviewBench's validated list is "Linux Docker
runner or WSL2 Ubuntu" — macOS is not in it (Harbor's code does anticipate
Docker Desktop VMs: the kernel probe is deliberately daemon-side, not
host-platform-side). The probe itself only fails a kernel that _exposes_
`/proc/config.gz` without `CONFIG_NFT_FIB_INET`; Docker Desktop's linuxkit
kernel usually hides that file, so the probe passes optimistically and the
real test is whether the egress sidecar's nftables rules work — the one-PR
smoke (BOOP-461) answers it, fail-closed, before any ladder spend. So: try
the smoke on the mini as-is; if the egress side matches fail, install Ubuntu
on it and the host becomes exactly the documented Linux amd64 runner.

Practical sizing for a 2018 Intel mini (the last model that runs a current
Docker Desktop; older minis cannot): raise the Docker Desktop VM to 8–12 GB
RAM and resize its disk image (the default is too small for 219 task builds
plus build cache), and run the ladder at `-n 2`–`-n 3` rather than the
ticket's `-n 10` — each trial requests 2 CPUs / 4 GB, so a 6-core machine
sustains two or three. That makes the 50-PR subset a few hours and the full
219-PR ladder an overnight-to-day job, which is acceptable for a self-funded
run. Keep the machine awake for the duration (macOS `caffeinate`, Ubuntu
`systemd-inhibit`), and prefer a wired network.

An older Intel mini (2012 and similar) is the **better** choice once it runs
Linux rather than macOS: a 2012 quad-core i7 with 16 GB is amd64, its Ubuntu
kernel ships `CONFIG_NFT_FIB_INET` natively (so the egress check is a real
pass, not the Docker Desktop optimistic one), and 16 GB sustains `-n 2`–`-n
3`. It cannot run a current Docker Desktop — 2012 hardware stops at macOS
Catalina, below Docker Desktop's minimum — so install Ubuntu on the 256 GB
SSD and keep Docker's data-root there (the 1.5 TB HDD is too slow for 219
task builds; use it for archived evidence). Expect slower builds and a
longer ladder than a 2018 mini; run the 50-PR subset first, and it also
serves BOOP-410's native amd64 image build.

## x86-64: the sandbox is amd64-only, and the payload respects that

The frozen base is `node:22-bookworm-slim@sha256:efd0ab5780...` — a linux
amd64 image; docs/HARBOR.md states the sandboxes are "CPU-only Linux x86-64".
Boop's repo builders are arm64 and bun's x86_64 binary SIGILLs under QEMU
(the BOOP-410 failure mode). Consequences, implemented in
`build-payload.sh`:

- The sandbox-side binaries (node 26 x86_64 from the nodejs.org tarball, rtk
  x86_64 musl from the release) are **downloaded prebuilt, not built** — with
  SHA pins parsed from `apps/runner/Dockerfile`'s ARGs, so the payload cannot
  drift from the production image's node/rtk versions.
- The adapter itself is compiled JS (`bun x tsc`) — arch-independent, so the
  payload build works on any host with bun; only _running_ the payload
  requires amd64. Verified on the writing host (arm64): downloads, pins,
  extraction, and the adapter's stage-0 contract validation all work; the
  x86_64 binaries cannot execute here, which is exactly the constraint
  BOOP-410's ticket names.
- `node` 26 links `libatomic.so.1`, which the frozen sandbox's node:22 base
  does not ship. The payload carries the Debian bookworm `libatomic1` build
  (extracted from the distro `.deb`, SHA-pinned) and the adapter exec gets
  `LD_LIBRARY_PATH` pointed at it.

## The frozen task layout vs the adapter's RB_* surface

Each task package's `environment/Dockerfile` stamps the adapter's whole
contract (verified against `apps/runner/src/bench-adapter.ts`'s `BenchInput`):

| Frozen env (stamped by the image)                  | Adapter reads it as                                                            |
| -------------------------------------------------- | ------------------------------------------------------------------------------ |
| `RB_NWO=<owner>/<repo>`                            | required                                                                       |
| `RB_PR_NUMBER=<n>`                                 | required, positive integer                                                     |
| `RB_BASE=<40 hex>`                                 | required                                                                       |
| `RB_HEAD=<40 hex>`                                 | required; `pr.head` must equal it exactly                                      |
| `RB_AGENT=harbor`                                  | optional; becomes `agent`/`producer`                                           |
| `RB_OUT=/work/out/findings.json`                   | required output path                                                           |
| `RB_PR_JSON=/work/pr/pr.json`                      | optional; identity cross-check                                                 |
| `RB_REPO` (not stamped — defaults to `/work/repo`) | the checked-out repo (image `WORKDIR /work/repo`, head detached)               |
| `RB_DIFF=/work/pr/diff.patch` (stamped, not read)  | the adapter reads the diff from git inside `RB_REPO`, not this path — harmless |
| `RB_CONFIG_MODEL` (not stamped — Harbor's `-m`)    | the wrapper maps it from Harbor's `-m`, untouched                              |

The wrapper overlays only what the image cannot know: `BOOP_CONFIG_SRC`
(the payload's skill catalog at `/work/boop-runtime`), the OpenRouter key
(staged 0400 by the adapter), the wall-clock bound, and `LD_LIBRARY_PATH` for
libatomic. The RB_* seam itself is untouched.

## Where this leaves the epic

- Allowlist: **fits**, nothing to ask upstream.
- Kernel check: **defined and scriptable**, runs on the BOOP-460 host.
- x86-64: **payload designed around the constraint**; smoke runs need the
  amd64 sandbox (BOOP-461 runs it on the BOOP-460/CI host).
- Frozen paths: **match the adapter's surface exactly**; the wrapper is a
  pure overlay.

Next: BOOP-461's one-PR smoke (`benchmark/harbor/README.md`).
