package webhook

import "testing"

// BOOP-566 / BOOP-567: the gVisor RuntimeClass, and a node selection
// that lands runner Jobs on a node that accepts the shim.
//
// The two halves are one decision. A RuntimeClass with no node behind
// it leaves the review pending forever, and a node selection with no
// runtime class behind it excludes a node for nothing. The flag is
// therefore one switch, and it is off by default.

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
