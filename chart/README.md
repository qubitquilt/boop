# boop Helm chart

Single chart that deploys the BoopPr receiver (Deployment +
Service + ConfigMap + PVC + ServiceAccount + Role +
RoleBinding + NetworkPolicy) plus an optional long-lived
runner Deployment. The receiver's per-PR Job template (the
ones it submits on each webhook) is rendered by the
receiver itself via `apps/receiver/internal/webhook/jobbuilder.go`
and intentionally not part of this chart — the per-PR Job
shape is owned by the receiver code so a code change rolls
jobs automatically.

This chart is the **deployable surface for another cluster**.
The home cluster (`pugquilt`) keeps using
`kubectl apply -k apps/k8s/overlays/pugquilt/` because that's
already wired to Traefik's CRDs and the OAuth tailnet path.
Other clusters (or new operators) use this chart with a
cluster-portable preset.

## Layout

```
chart/
├── Makefile                            # lint / render / diff / install / uninstall
└── boop/
    ├── Chart.yaml                      # chart metadata (v0.1.0, app chart)
    ├── values.yaml                     # defaults + comments on every value
    ├── .helmignore                     # files excluded from the chart package
    └── templates/
        ├── _helpers.tpl                # name / labels / image refs
        ├── configmap.yaml              # LOG_LEVEL / PORT / JOB_IMAGE / TARGET_NAMESPACE
        ├── serviceaccount.yaml         # SA + Role + RoleBinding
        ├── pvc.yaml                    # backups PVC (templated storageClass)
        ├── deployment.yaml             # receiver Deployment + Service
        ├── ingress.yaml                # modes: none / traefik
        ├── networkpolicy.yaml          # default-deny + allow-{dns,receiver,runner,boop-db}
        ├── runner.yaml                 # optional long-lived runner
        └── NOTES.txt                   # post-install help
```

## Quick start

```bash
# Inspect defaults
helm show values chart/boop

# Render against a custom values file
helm template boop chart/boop -f values-prod.yaml | less

# Lint
helm lint chart/boop

# Install onto a fresh cluster
helm install boop chart/boop -f values-prod.yaml --create-namespace
```

## Presets

Two values overrides ship with the chart. Both use
ingress.type=traefik (for the home-cluster-compatible path)
and SizedForSmallClusters defaults:
values.staging.yaml (dev / CI) and values.production.yaml
(production). Pick `ingress.type: none` on staging
clusters if the operator doesn't run Traefik there.

### values.staging.yaml — Dev / CI

```yaml
image:
  pullPolicy: Always
ingress:
  type: none # port-forward only
storage:
  class: "" # cluster default
  backupSize: 1Gi
networkPolicy:
  enabled: true
```

### values.production.yaml — Production, Traefik

```yaml
image:
  pullPolicy: IfNotPresent
  receiverDigest: sha256:00ce... # pin to digest, not :latest
  runnerDigest: sha256:00ce... # same pin for the per-PR Job image
ingress:
  type: traefik
  hosts:
    primary: boop.example.com
    api: api.boop.example.com
storage:
  class: gp3 # EKS GP3 example
  backupSize: 10Gi
networkPolicy:
  enabled: true
secretRefs:
  name: boop-secrets
```

## Ingress modes (values.ingress.type)

`none` (port-forward or external LB; no Ingress resources)
and `traefik` (traefik.io/v1alpha1 IngressRoute + Middleware;
matches the home cluster) are supported.

A `nginx` mode was an experiment in v0.1.0; it was removed
because the cert-manager + rate-limit + Traefik-Middleware
feature surface is rich enough that porting to stock
networking.k8s.io/v1 wasn't worth the duplication. Operators
on clusters that don't run Traefik should either install
Traefik first or apply `apps/k8s/overlays/<cluster>/` directly
via Kustomize until a stock-Ingress variant ships.

`traefik` is the default for backwards-compat with the home
cluster's CRDs. Pick `none` on clusters without an external
load balancer configured.

The four surface routes (/webhook, /api GET, /api POST,
/dashboard) get the same rate-limit / body-cap / auth
treatment regardless of mode.

## Secrets

The chart does **not** generate raw secret values. The
operator pre-creates a `Secret` (typically via External
Secrets / ESO / Sealed Secrets / Vault) and the chart
references it via `.Values.secretRefs.name`. Required keys:

```
WEBHOOK_SECRET          # GitHub webhook HMAC secret
GITHUB_APP_ID           # GitHub App numeric id
GITHUB_APP_PRIVATE_KEY  # PEM, multiline string
BOOP_JOB_TOKEN_SECRET   # 32-byte hex HMAC secret for per-Job runner tokens
BOOP_SESSION_JWT_SECRET # 32-byte hex HS256 secret for tenant session JWTs
boop-db-url             # Postgres DSN wired to BOOP_DATABASE_URL
```

`BOOP_JOB_TOKEN_SECRET` and `BOOP_SESSION_JWT_SECRET` are
boot-required (the receiver exits 1 without them). Generate
both with `openssl rand -hex 32`.

`boop-db-url` is the Postgres DSN
(`postgres://user:pass@host:5432/db?sslmode=disable`) wired
to `BOOP_DATABASE_URL`. It comes from the `boop-db` chart
(`chart/boop-db`) for in-cluster Postgres or from a managed
Postgres instance.

The home cluster sources these from OpenBao via the
`boop-secrets-dev-tools` `ExternalSecret`. Other clusters
can follow the same shape or use Sealed Secrets / SOPS /
whatever the operator already runs.

## Storage

`.Values.storage.class` is templated; leave blank to use
the cluster default. The `/backups` PVC (which stores daily
`pg_dump` snapshots) pins to `ReadWriteOnce` and Retain
reclaim (annotation, portable across K8s versions). Bump
`backupSize` for very busy clusters where daily snapshots
exceed 50MiB. An existing SQLite deployment must migrate its
data to Postgres before upgrading (see BOOP-398), as the
receiver reads `BOOP_DATABASE_URL` and the chart no longer
mounts `/data`.

## Network policy

`apps/k8s/base/network-policy.yaml`'s layered default-deny +
allow-{dns,receiver,runner} set and `apps/k8s/base/boop-db-netpol.yaml`'s
`allow-boop-db-{egress,ingress}` (TCP 5432) pair are rendered when
`.Values.networkPolicy.enabled=true`. Set `false` only on
clusters without NetworkPolicy support (K8s < 1.8, which
is unsupported upstream). Operators on clusters with their
own policies can disable these and ship their own
NetworkPolicy manifest via a separate release.

`.Values.networkPolicy.dbPodLabels` defaults to `{app: boop-db}`
to select the in-cluster `chart/boop-db` Postgres pods for
5432 egress/ingress. For a managed Postgres instance outside
the cluster, set it to `null` — `--set networkPolicy.dbPodLabels=null`
or `dbPodLabels: null` in a values file. An empty map (`{}`) is
merged back to the default by Helm and does **not** opt out.

`null` removes only the two database policies. The
`default-deny-all` policy still applies to the receiver, so a
managed database also needs its own egress rule on 5432 —
extend `allow-receiver` or ship a separate NetworkPolicy for the
managed host. `dbPodLabels: null` is not a complete connectivity
configuration on its own.

The IMDS exclusion (`169.254.0.0/16 except`) in the
allow-runner egress is the **one MUST-HAVE** — every cloud
provider's IMDS listens on a link-local address inside that
range and an exfil via IMDS is a 1-step IAM credential
theft.

## Image pinning

`.Values.image.receiverDigest` and `.Values.image.runnerDigest`
take a `sha256:` prefix plus the hex. When the digest is set
the chart renders `repository@digest`; when it's empty
the chart falls back to `repository:tag`. Operators that
want digest-pinned images bump these via ArgoCD's
`imageUpdater` or the home cluster's `sync-image-digests`
workflow.

## Comparison to Kustomize

| Path                                               | Use this when                                                                             |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `kubectl apply -k apps/k8s/overlays/pugquilt/`     | Home cluster with Traefik CRDs and OpenBao-secret wiring. Already-provisioned.            |
| `helm install boop chart/boop -f values-prod.yaml` | New cluster / non-pugquilt / generic infra. Pick ingress.mode + storage.class via values. |

Both paths produce the same receiver behavior (verifiable via
`/health` and `/metrics`). The chart's defaults are sized to
match apps/k8s/base; values overrides are how an operator
moves between them.

## Local development

```bash
# Render to disk and eyeball it
helm template boop chart/boop -f values-prod.yaml > /tmp/boop.yaml
less /tmp/boop.yaml

# Lint
helm lint chart/boop
```
