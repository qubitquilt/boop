package webhook

import "testing"

// BOOP-566: the isolation reaches the runner Job, and the node
// selection is checked against the Kubernetes label syntax before
// the receiver accepts it.
//
// The two halves matter together. A runtime class with no node behind
// it leaves the review pending forever, and a node selection with no
// runtime class behind it excludes a node for nothing.

// TestBOOP566_TheJobCarriesTheConfiguredIsolation proves the two
// settings land on the pod spec together.
func TestBOOP566_TheJobCarriesTheConfiguredIsolation(t *testing.T) {
	vars := boop345Vars()
	vars.RuntimeClass = DefaultIsolationRuntimeClass
	vars.NodeSelector = map[string]string{"boop.qubitquilt.dev/gvisor": "true"}

	job, err := buildJob(vars, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	spec := job.Spec.Template.Spec
	if spec.RuntimeClassName == nil {
		t.Fatal("runtimeClassName is missing while the isolation flag is on")
	}
	if *spec.RuntimeClassName != DefaultIsolationRuntimeClass {
		t.Fatalf("runtimeClassName = %q, want %q", *spec.RuntimeClassName, DefaultIsolationRuntimeClass)
	}
	if spec.NodeSelector["boop.qubitquilt.dev/gvisor"] != "true" {
		t.Fatalf("nodeSelector = %v, want the gvisor node label", spec.NodeSelector)
	}
}

// TestBOOP566_TheJobIsUnchangedWhileTheFlagIsOff proves a default
// install is unchanged: no runtime class, no node selection, so the
// runner Job runs under the cluster's default runtime on any node.
func TestBOOP566_TheJobIsUnchangedWhileTheFlagIsOff(t *testing.T) {
	job, err := buildJob(boop345Vars(), "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}
	spec := job.Spec.Template.Spec
	if spec.RuntimeClassName != nil {
		t.Fatalf("runtimeClassName = %q, want none while the isolation flag is off", *spec.RuntimeClassName)
	}
	if len(spec.NodeSelector) != 0 {
		t.Fatalf("nodeSelector = %v, want none while the isolation flag is off", spec.NodeSelector)
	}
}

// TestBOOP566_AMalformedNodeSelectorIsRefused proves a label the API
// server would reject is refused where the setting is read, not at
// the Job submit, where the review has already been accepted.
func TestBOOP566_AMalformedNodeSelectorIsRefused(t *testing.T) {
	cases := []struct {
		name     string
		selector string
	}{
		{"a space in the key", "boop.qubitquilt.dev/g visor=true"},
		{"a space in the value", "boop.qubitquilt.dev/gvisor=tru e"},
		{"a key that starts with a dash", "-boop.qubitquilt.dev/gvisor=true"},
		{"a value that ends with a dash", "boop.qubitquilt.dev/gvisor=true-"},
		{"an empty prefix", "/gvisor=true"},
		{"two slashes", "boop.qubitquilt.dev/gvisor/shim=true"},
		{"an uppercase prefix", "BooP.qubitquilt.dev/gvisor=true"},
		{"a name longer than 63 characters", "boop.qubitquilt.dev/" + "a" + "bcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmn=true"},
		{"a value longer than 63 characters", "boop.qubitquilt.dev/gvisor=" + "a" + "bcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabcdefghijklmn"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ParseNodeSelector(tc.selector); err == nil {
				t.Fatalf("the node selector %q was accepted", tc.selector)
			}
			// The same setting has to stop the boot, not just
			// the parse: the receiver reads it at startup.
			if _, err := IsolationFromEnv(true, "gvisor", tc.selector); err == nil {
				t.Fatalf("the isolation setting %q was accepted", tc.selector)
			}
		})
	}
}

// TestBOOP566_AWellFormedNodeSelectorIsAccepted proves the label
// check does not refuse the labels Kubernetes accepts.
func TestBOOP566_AWellFormedNodeSelectorIsAccepted(t *testing.T) {
	cases := []string{
		"boop.qubitquilt.dev/gvisor=true",
		"kubernetes.io/os=linux",
		"node-role.kubernetes.io/control-plane=true",
		"example.com/a-b_c.d=e-f_g.h",
		"simple=value",
		"a=1,b=2",
	}
	for _, selector := range cases {
		t.Run(selector, func(t *testing.T) {
			if _, err := ParseNodeSelector(selector); err != nil {
				t.Fatalf("the node selector %q was refused: %v", selector, err)
			}
		})
	}
}
