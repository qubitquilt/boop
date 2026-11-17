package webhook

import "testing"

// BOOP-566 / BOOP-567: the gVisor RuntimeClass, and a node selection
// that lands runner Jobs on a node that accepts the shim.
//
// The two halves are one decision. A RuntimeClass with no node behind
// it leaves the review pending forever, and a node selection with no
// runtime class behind it excludes a node for nothing. The flag is
// therefore one switch, and it is off by default.

// TestBOOP566_IsolationOffLeavesThePodSpecAlone proves the default
// install is unchanged: no runtime class, no node selection, so the
// runner Job runs under the cluster's default runtime on any node.
func TestBOOP566_IsolationOffLeavesThePodSpecAlone(t *testing.T) {
	vars := boop345Vars()
	job, err := buildJob(vars, "dev-tools")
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

// TestBOOP567_IsolationOnStampsTheRuntimeClassAndTheNodeSelection
// proves the two land on the Job spec together.
func TestBOOP567_IsolationOnStampsTheRuntimeClassAndTheNodeSelection(t *testing.T) {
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

// TestBOOP566_TheIsolationFlagNeedsANodeSelection proves the flag
// without a node selection is refused instead of parking every review.
func TestBOOP566_TheIsolationFlagNeedsANodeSelection(t *testing.T) {
	if _, err := IsolationFromEnv(true, "", ""); err == nil {
		t.Fatal("the isolation flag was accepted without a node selection")
	}
	if _, err := IsolationFromEnv(true, "gvisor", "boop.qubitquilt.dev/gvisor"); err == nil {
		t.Fatal("a node selection without a value was accepted")
	}

	cfg, err := IsolationFromEnv(true, "", "boop.qubitquilt.dev/gvisor=true")
	if err != nil {
		t.Fatalf("isolation with a node selection: %v", err)
	}
	if !cfg.Enabled || cfg.RuntimeClass != DefaultIsolationRuntimeClass {
		t.Fatalf("isolation = %+v, want enabled with the default runtime class", cfg)
	}
	if cfg.NodeSelector["boop.qubitquilt.dev/gvisor"] != "true" {
		t.Fatalf("node selector = %v", cfg.NodeSelector)
	}

	// The flag off ignores the other two values, so a manifest can
	// carry them before the cluster has a node that accepts the shim.
	off, err := IsolationFromEnv(false, "gvisor", "boop.qubitquilt.dev/gvisor=true")
	if err != nil {
		t.Fatalf("isolation off: %v", err)
	}
	if off.Enabled || off.RuntimeClass != "" || len(off.NodeSelector) != 0 {
		t.Fatalf("isolation off = %+v, want an empty setting", off)
	}
}
