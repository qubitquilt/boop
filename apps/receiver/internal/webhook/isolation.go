package webhook

import (
	"fmt"
	"regexp"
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

// The Kubernetes label syntax, written out here rather than
// imported.
//
// The receiver's webhook package does not take a dependency on the
// Kubernetes validation helpers, so the rules are restated: a label
// key is an optional DNS subdomain prefix, a slash, and a name; the
// name and the value are alphanumeric at both ends, with dashes,
// underscores and dots inside, and at most 63 characters.
//
// The rules are checked here rather than at the Job submit because a
// malformed label is refused by the API server, and by then the
// review has already been accepted: the failure would read as a
// stuck review rather than as a bad setting.
var (
	// labelNameRe matches a label's name (the part after the
	// optional prefix) and a label's value.
	labelNameRe = regexp.MustCompile(`^[A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?$`)
	// labelPrefixRe matches the optional DNS subdomain prefix of a
	// label key.
	labelPrefixRe = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`)
)

const (
	// labelNameMaxLength is the Kubernetes limit for a label's name
	// and for a label's value.
	labelNameMaxLength = 63
	// labelPrefixMaxLength is the Kubernetes limit for the DNS
	// subdomain prefix of a label key.
	labelPrefixMaxLength = 253
)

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
//
// The key and the value are checked against the Kubernetes label
// syntax, so a malformed setting is refused at startup rather than
// at the Job submit, where the API server would reject the pod.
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
		if err := validateLabelKey(key); err != nil {
			return nil, fmt.Errorf("node selector %q: %w", part, err)
		}
		if err := validateLabelValue(key, value); err != nil {
			return nil, fmt.Errorf("node selector %q: %w", part, err)
		}
		out[key] = value
	}
	return out, nil
}

// validateLabelKey refuses a key the API server would reject. A key
// is an optional DNS subdomain prefix, a slash, and a name; the name
// is alphanumeric at both ends, with dashes, underscores and dots
// inside, and at most 63 characters.
func validateLabelKey(key string) error {
	name := key
	if prefix, rest, ok := strings.Cut(key, "/"); ok {
		if prefix == "" {
			return fmt.Errorf("the label key %q has an empty prefix", key)
		}
		if len(prefix) > labelPrefixMaxLength {
			return fmt.Errorf("the label key %q has a prefix longer than %d characters", key, labelPrefixMaxLength)
		}
		if !labelPrefixRe.MatchString(prefix) {
			return fmt.Errorf("the label key %q has a prefix that is not a DNS subdomain", key)
		}
		name = rest
	}
	if name == "" {
		return fmt.Errorf("the label key %q has an empty name", key)
	}
	if len(name) > labelNameMaxLength {
		return fmt.Errorf("the label key %q has a name longer than %d characters", key, labelNameMaxLength)
	}
	if !labelNameRe.MatchString(name) {
		return fmt.Errorf("the label key %q is not a valid Kubernetes label key", key)
	}
	return nil
}

// validateLabelValue refuses a value the API server would reject. A
// value is alphanumeric at both ends, with dashes, underscores and
// dots inside, and at most 63 characters. The empty value is already
// refused by the caller: a selection that names a key without a
// value selects every value of that key.
func validateLabelValue(key, value string) error {
	if len(value) > labelNameMaxLength {
		return fmt.Errorf("the value of the label %q is longer than %d characters", key, labelNameMaxLength)
	}
	if !labelNameRe.MatchString(value) {
		return fmt.Errorf("the value of the label %q is not a valid Kubernetes label value", key)
	}
	return nil
}
