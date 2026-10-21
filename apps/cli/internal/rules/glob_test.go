package rules

import (
	"encoding/json"
	"os"
	"testing"
)

// fixturePath is the shared cross-language contract: the runner
// matches with lib/selection.ts's matchGlobs, this package is the Go
// port. Both suites read the same file, so a change to one matcher
// that the other does not make fails one of the two suites.
const fixturePath = "../../../runner/src/lib/rules/testdata/resolution.json"

type fixtureCase struct {
	Path     string   `json:"path"`
	Globs    []string `json:"globs"`
	Expected int      `json:"expected"`
}

type fixture struct {
	Cases []fixtureCase `json:"cases"`
}

func loadFixture(t *testing.T) fixture {
	t.Helper()
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read the shared fixture %s: %v", fixturePath, err)
	}
	var f fixture
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatalf("parse the shared fixture: %v", err)
	}
	if len(f.Cases) == 0 {
		t.Fatal("the shared fixture has no cases")
	}
	return f
}

func TestMatcherAgreesWithTheSharedFixture(t *testing.T) {
	for _, c := range loadFixture(t).Cases {
		winner := matchGlobs(c.Path, c.Globs)
		if c.Expected < 0 {
			if winner != "" {
				t.Errorf("%s against [%v]: got %q, want no match", c.Path, c.Globs, winner)
			}
			continue
		}
		if c.Expected >= len(c.Globs) {
			t.Fatalf("%s against [%v]: the fixture expects index %d, which is out of range",
				c.Path, c.Globs, c.Expected)
		}
		if winner != c.Globs[c.Expected] {
			t.Errorf("%s against [%v]: got %q, want %q", c.Path, c.Globs, winner, c.Globs[c.Expected])
		}
	}
}
