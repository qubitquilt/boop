package webhook

import (
	"os"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/store/pgtest"
)

// TestMain drops the per-process template database so a
// normal run leaves no database behind. Per-test clones drop
// themselves.
func TestMain(m *testing.M) {
	code := m.Run()
	pgtest.Cleanup()
	os.Exit(code)
}
