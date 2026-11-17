package webhook

import (
	"fmt"
	"strings"
)

// The runner's isolation (BOOP-566, BOOP-567).
//
// gVisor is a userspace kernel: the container's system calls are
// served by `runsc` instead of the host's. The cluster is arm64 and
// has no KVM, so gVisor is the isolation layer and the KVM-based
// alternatives are not available.
//
// Two things have to be true for a runner Job to run under it:
//
//  1. The RuntimeClass exists, naming the `runsc` handler. The
//     manifest is `apps/k8s/base/runtimeclass-gvisor.yaml`.
//  2. The pod lands on a node that accepts the shim. The selection
//     is a node label, carried on the Job spec, so a node that cannot
//     run the runner is excluded rather than tried.
//
// The second one is why the node selection is not optional. A
// RuntimeClass with no node behind it leaves the review pending
// forever, and a pending review reads as a product failure rather
// than as a missing prerequisite.

// IsolationConfig is the runner Job's sandbox setting.
type IsolationConfig struct {
	// Enabled turns the runtime class and the node selection on.
	Enabled bool
	// RuntimeClass is the RuntimeClass name stamped on the pod
	// (`spec.runtimeClassName`). Empty means the cluster default.
	RuntimeClass string
	// NodeSelector lands the pod on a node that accepts the shim
	// (`spec.nodeSelector`). Empty means any node, which is only
	// correct when the flag is off.
	NodeSelector map[string]string
}

// DefaultIsolationRuntimeClass is the RuntimeClass gVisor installs
// under. k3s registers it itself when it finds the `runsc` binary on
// a node, and the manifest in `apps/k8s/base/` names the same class.
const DefaultIsolationRuntimeClass = "gvisor"

// IsolationFromEnv builds the isolation setting from the receiver's
// environment.
//
// The flag is `BOOP_RUNNER_ISOLATION=1`. The runtime class comes from
// `BOOP_RUNNER_RUNTIME_CLASS` and defaults to gvisor. The node
// selection comes from `BOOP_RUNNER_NODE_SELECTOR` and is required
// when the flag is on: the flag without it would let a runner pod
// land on a node with no shim, and the review would sit pending with
// no error to read.
//
// The flag off is always valid, and the other two values are ignored
// while it is off, so a manifest can carry the values before the
// cluster has a node that accepts the shim.
func IsolationFromEnv(enabled bool, runtimeClass, nodeSelector string) (IsolationConfig, error) {
	if !enabled {
		return IsolationConfig{}, nil
	}
	class := strings.TrimSpace(runtimeClass)
	if class == "" {
		class = DefaultIsolationRuntimeClass
	}
	selector, err := ParseNodeSelector(nodeSelector)
	if err != nil {
		return IsolationConfig{}, err
	}
	if len(selector) == 0 {
		return IsolationConfig{}, fmt.Errorf(
			"isolation is on but no node selection was given: set BOOP_RUNNER_NODE_SELECTOR to the label of a node that accepts the runsc shim")
	}
	return IsolationConfig{
		Enabled:      true,
		RuntimeClass: class,
		NodeSelector: selector,
	}, nil
}

// ParseNodeSelector parses a `key=value` selection written as a comma
// separated list. A bare key is refused: a label with no value
// selects every value of that key, which is not what an operator
// means when they name the gvisor node.
func ParseNodeSelector(raw string) (map[string]string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	out := map[string]string{}
	for _, part := range strings.Split(trimmed, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		key, value, ok := strings.Cut(part, "=")
		key = strings.TrimSpace(key)
		value = strings.TrimSpace(value)
		if key == "" {
			return nil, fmt.Errorf("node selector %q has an empty key", part)
		}
		if !ok || value == "" {
			return nil, fmt.Errorf("node selector %q must be key=value", part)
		}
		out[key] = value
	}
	return out, nil
}
