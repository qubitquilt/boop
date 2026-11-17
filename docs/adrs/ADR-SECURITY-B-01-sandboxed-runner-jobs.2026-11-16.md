# ADR-SECURITY-B-01-sandboxed-runner-jobs.2026-11-16

## Status

- `Settled`: 2026-11-16, maintainer choice in session.
- Implementation is gated by the compatibility check in
  `docs/references/2026-11-16-orchestration-plan.md`. A failed check reopens
  this ADR with a superseding record.

---

## Context

The runner executes commands an LLM generates. Today that happens in a
one-shot Kubernetes Job with strong pod hardening and a default-deny network
policy:

- pod: `runAsNonRoot`, seccomp `RuntimeDefault`;
- container: read-only root filesystem, `allowPrivilegeEscalation: false`,
  all capabilities dropped;
- network: `default-deny-all` with `allow-runner` egress to GitHub and
  OpenRouter only, metadata endpoint blocked.

What is missing is kernel isolation. The container shares the host kernel, so
a kernel bug or a misconfigured tool is a host risk. The Job also mounts the
App private key (addressed separately in
`ADR-WORKFLOW-B-03-runner-profiles-one-image`).

The cluster is **arm64** (`docs/deployment.md`, "Image layout": the runner
image is built `linux/arm64` only and the cluster nodes are arm64). That rules
out every option whose fast path requires hardware virtualization, because
nested KVM is not available on arm64 VMs and is unverified on these nodes.

The candidates were: Kubernetes SIG Agent Sandbox, boxed, microsandbox, kiri,
and k7.

---

## Decision

1. **Keep the one-shot Job as the runner execution unit.** DBOS submits Jobs;
   the runner model does not change.
2. **Run runner Jobs under gVisor** through a Kubernetes `RuntimeClass` named
   `gvisor`. gVisor is a userspace kernel, supports arm64, and does not need
   hardware virtualization.
3. **Do not adopt a sandbox platform now.** Agent Sandbox is deferred until a
   runner needs stateful, interactive sessions. boxed, microsandbox, kiri, and
   k7 are rejected for the current cluster.
4. **gVisor is kernel isolation only.** Secret isolation is the receiver-minted
   per-Job scoped token in `ADR-WORKFLOW-B-03`; network isolation is the
   existing NetworkPolicy. The three controls compose; none replaces another.

### Prototype shape

```yaml
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata:
  name: gvisor
handler: runsc
```

The Job builder sets `runtimeClassName: gvisor` for runner Jobs. Scope it
behind the same feature flag as the DBOS ingress path so a gVisor regression
can be turned off without a rollback.

---

## Options considered

| Option                   | License                   | Isolation                                                     | Needs KVM                     | K8s-native                      | Verdict                          |
| ------------------------ | ------------------------- | ------------------------------------------------------------- | ----------------------------- | ------------------------------- | -------------------------------- |
| **gVisor RuntimeClass**  | Apache 2.0 (CNCF sandbox) | userspace kernel, syscall interception                        | **No**                        | Yes, a RuntimeClass             | **Adopt now**                    |
| Agent Sandbox (SIG Apps) | Apache 2.0                | delegates to gVisor or Kata                                   | Depends on runtime            | Yes, Sandbox CRD and controller | Defer until stateful sessions    |
| boxed                    | MIT                       | Docker driver; shared kernel unless gVisor/Kata is swapped in | No                            | No                              | Reject                           |
| microsandbox             | Apache 2.0                | libkrun microVMs                                              | **Yes** (`/dev/kvm`)          | No, embedded child process      | Reject                           |
| kiri                     | Apache 2.0                | one Linux VM, Docker API                                      | Desktop only                  | Local single-node only          | Reject                           |
| k7                       | not verified              | Firecracker/Kata/QEMU microVMs                                | **Yes** for the fast backends | Yes, own platform               | Defer; revisit on bare-metal KVM |
| kagent `Sandbox`         | Apache 2.0                | owner-scoped scratch environment; backend not named           | No                            | Yes, CRD and gRPC/MCP           | Not an isolation boundary        |

kagent is an agent control plane rather than a sandbox, and is evaluated as an
orchestration option in
[`docs/references/2026-11-16-orchestration-plan.md`](../references/2026-11-16-orchestration-plan.md).
It appears here only because it has a resource called `Sandbox`. That resource
is a scratch environment with process and file access and an expiration, and
its architecture documentation names no isolation backend. It is not a
substitute for a `RuntimeClass`.

### Why these verdicts

- **gVisor** is the only strong isolation option that works without KVM and on
  arm64. It is a `RuntimeClass` change, not a platform. The node-level install
  is the real cost.
- **Agent Sandbox** is a _sandbox orchestrator_, not an isolator. It still
  relies on gVisor or Kata for isolation. It adds a controller, CRDs, warm
  pools, snapshots, stable identity, and Go/Python/TypeScript SDKs. That is
  valuable for long-lived coding sessions, not for one-shot Jobs. Adopting it
  now would mean running it on top of gVisor anyway, so gVisor comes first.
- **boxed** is a sidecar control plane with a Docker driver. It has no
  Kubernetes integration, no multi-host scheduler, and its default Docker
  driver shares the host kernel. It is the wrong layer for a cluster runner.
- **microsandbox** is designed for local and desktop agents. It boots a
  microVM as a child process and needs KVM, which the arm64 nodes do not
  reliably provide. It is a good local development tool, not a cluster
  multi-tenant runtime.
- **kiri** is a Docker Desktop and OrbStack replacement. It is a workstation
  product, not a server sandbox.
- **k7** is the strongest isolation of the group, with warm copy-on-write
  forks. Its fast backends need KVM, it adds its own control plane and
  backends (including Longhorn for one), and it exposes REST and Python but
  not a Go SDK. It is the right answer only if the cluster gains bare-metal
  KVM nodes and sandbox start latency becomes the bottleneck.

---

## Consequences

### Positive

- Kernel isolation for untrusted LLM-generated commands without a new service,
  CRD, or control plane.
- Works on arm64 and without KVM, which matches the cluster.
- Composes with the existing pod hardening and NetworkPolicy instead of
  replacing them.
- A one-field change per Job, reversible by a flag.

### Negative and trade-offs

- **Syscall overhead.** gVisor intercepts syscalls, which slows syscall-heavy
  work such as Go builds and test suites. The compatibility check measures the
  overhead on a representative run before rollout.
- **Node-level install.** The `runsc` shim must be installed and registered
  with containerd on every node, and the node OS must support that. If the
  node image does not, a dedicated sandbox node pool or Kata on KVM nodes is
  the fallback.
- **Compatibility gaps.** Tools that depend on ptrace, unusual ioctls, or
  nested containers may fail under gVisor. The runner's `run_command` surface
  reaches Python, Go, Java, Rust, and git, so the check exercises each.
- **No secret isolation inside the container.** gVisor does not stop the LLM's
  shell from reading files the runner process can read. The per-Job scoped
  token (B-03) and a separate UID for the shell are the controls there.
- **Startup cost remains.** gVisor does not provide warm pools, snapshots, or
  forks. Those are the reasons to revisit Agent Sandbox or k7 later.

---

## Open questions

1. Does the pugquilt node OS allow installing the `runsc` containerd shim, or
   does it need a custom node image or a dedicated sandbox node pool?
2. What is the measured overhead on a representative review (clone plus
   toolchain checks plus a test run)?
3. Do any of the runner's tools fail under gVisor on arm64?
4. Do coding Jobs need a persistent workspace PVC, or is per-run scratch
   enough? This determines whether Agent Sandbox's persistence matters.
5. Is KVM available on any nodes? If yes, benchmark Kata and k7 before closing
   the door on hardware isolation.

---

## References

- `docs/references/2026-11-16-orchestration-plan.md`: the plan and the
  compatibility checks.
- `docs/adrs/ADR-WORKFLOW-B-03-runner-profiles-one-image.2026-11-16.md`:
  credential scope, which complements this isolation decision.
- `docs/adrs/ADR-WORKFLOW-B-02-dbos-orchestration-substrate.2026-11-16.md`:
  the orchestrator that submits the Jobs.
- `apps/receiver/internal/webhook/jobbuilder.go`: security contexts and the
  Job spec.
- `apps/k8s/base/network-policy.yaml`: default-deny and runner egress.
- `docs/deployment.md` ("Image layout"): arm64 cluster and image facts.
- gVisor Kubernetes quick start and Linux/arm64 compatibility pages.
- Agent Sandbox overview, gVisor isolation page, and Go SDK.
- boxed, microsandbox, kiri, and k7 project READMEs.
- kagent (Apache 2.0, CNCF) architecture guide: an agent control plane with a
  `Sandbox` resource that names no isolation backend.
