# Self-hosting the runner image

`ghcr.io/qubitquilt/boop-runner` is a public container image. You
can pull it without registry credentials and run the same review
pipeline the hosted BoopPr runs inside its per-PR Jobs.

The image is **Job-shaped, not a standalone service**. It runs one
review and exits. The receiver builds the Job spec — env, secret
mounts, skill mount, deadlines — for every run in the hosted
deployment (see [deployment.md](./deployment.md)). A self-hosted
deployment runs the receiver (or your own submitter) against this
image; mounting the pieces by hand is possible, and the table
below is the contract that submitter must satisfy. For a local,
receiver-free review on your own machine, use the compiled
`boop-local` command instead (`apps/runner`, `make build-local-cli`)
— it drives the same pipeline without a Job.

## Pull the image

Tags follow the unified release scheme (see
[deployment.md](./deployment.md#release-workflow-cutting-the-tag)):
each release publishes `X.Y.Z`, `vX.Y.Z`, and a moving `stable`
tag. Images are `linux/arm64` only today.

```sh
# by version tag
docker pull ghcr.io/qubitquilt/boop-runner:0.2.0

# by digest (recommended for deployments: immutable bytes)
docker pull ghcr.io/qubitquilt/boop-runner@sha256:<digest>
```

No `imagePullSecrets` entry is needed for this image. The
receiver and web images are not public, so a full self-hosted
BoopPr deployment still pulls those with credentials of its own.

## Runtime prerequisites

| Requirement       | Detail                                                                                                                                                                                                                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Required env      | `PR_OWNER`, `PR_REPO`, `PR_NUMBER`, `PR_HEAD_SHA`, `PR_BASE_REF` (the runner refuses to start without them)                                                                                                                                                                                                                                       |
| GitHub token file | A GitHub credential with read (and, for auto-fix profiles, write) access to the target repo, written to a file with mode `0400`, path passed as `BOOP_GITHUB_TOKEN_PATH` (default `/secrets/github-token`). In the hosted deployment this is a narrowed per-Job installation token the receiver mints; the runner holds no GitHub App credential. |
| LLM key file      | An OpenRouter API key (or provider key for `BOOP_LLM_PROVIDER`) in a `0400` file, path passed as `BOOP_OPENROUTER_API_KEY_PATH` (default `/secrets/openrouter-api-key`). Tenant BYOK keys mount at a separate path in the hosted deployment.                                                                                                      |
| Model             | `OPENROUTER_MODEL` (e.g. `minimax/minimax-m3`) plus optional `BOOP_LLM_PROVIDER` / `BOOP_OPENROUTER_MODEL_FALLBACKS`                                                                                                                                                                                                                              |
| Skill catalog     | The Boop skill files (`SKILL.md`, lens files, agent files, rules) mounted at `/home/runner/.config/runner` (`BOOP_CONFIG_SRC` to override). The production image does **not** bake the catalog in; your submitter mounts the ConfigMap built from `apps/k8s/base/runner-config/`                                                                  |
| Writable work dir | `/work` writable by the container user (`ubuntu`); the clone lands at `/work/repo` (`BOOP_REPO_DIR` to override) and caches under `/work/.boop-cache`                                                                                                                                                                                             |
| Egress            | `github.com` and `api.github.com` (clone, fetch, post review), `openrouter.ai` (model calls). Nothing else is required; the hosted deployment's NetworkPolicy (`allow-runner`) encodes exactly this set                                                                                                                                           |
| Database          | None. The runner is stateless per run; Postgres belongs to the receiver                                                                                                                                                                                                                                                                           |

Optional env the receiver stamps per Job — status-comment id
(`BOOP_STATUS_COMMENT_ID`), profile (`BOOP_PROFILE`), packet/skill
menus as JSON (`BOOP_PACKET_SET_JSON`, `BOOP_SKILLS_JSON`),
persona and models documents, feature flags, and the Job deadline
(`BOOP_JOB_DEADLINE_SECS`) — all have safe defaults for a plain
review run. See `apps/runner/src/lib/config.ts` (`loadConfig`) for
the full list.

## Example (single review, by hand)

```sh
mkdir -p /tmp/boop-run/work /tmp/boop-run/secrets
# token file: a repo-scoped GitHub token (0400)
install -m 0400 /path/to/github-token /tmp/boop-run/secrets/github-token
# key file: your OpenRouter key (0400)
install -m 0400 /path/to/openrouter-key /tmp/boop-run/secrets/openrouter-api-key
# skills: a checkout's runner-config tree
cp -r apps/k8s/base/runner-config/skills /tmp/boop-run/skills

docker run --rm \
  -v /tmp/boop-run/work:/work \
  -v /tmp/boop-run/secrets:/secrets:ro \
  -v /tmp/boop-run/skills:/home/runner/.config/runner:ro \
  -e PR_OWNER=<owner> -e PR_REPO=<repo> -e PR_NUMBER=<n> \
  -e PR_HEAD_SHA=<sha> -e PR_BASE_REF=<base> \
  -e OPENROUTER_MODEL=minimax/minimax-m3 \
  ghcr.io/qubitquilt/boop-runner:0.2.0
```

This posts a real review to the real PR (or fix-forward commits,
depending on `BOOP_PROFILE`). Use a test repository first.

## Support boundary

The image is published as-is per release tag; there is no
long-lived runner service to upgrade in place. Pin by digest in
your manifests, bump the digest when you want a newer release,
and expect `linux/arm64` only until a multi-arch build exists.
