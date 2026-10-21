package rules_test

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-cli/internal/rules"
)

const ruleFile = "---\nlanguage: typescript\nglobs: \"*.ts,*.tsx\"\n---\n\n# TypeScript Rules\n\n- A cast.\n"

func TestParseRuleFile(t *testing.T) {
	rule, ok := rules.ParseRuleFile("typescript.md", ruleFile)
	if !ok {
		t.Fatal("the rule file must parse")
	}
	if rule.Language != "typescript" {
		t.Errorf("Language = %q, want typescript", rule.Language)
	}
	if len(rule.Globs) != 2 || rule.Globs[0] != "*.ts" || rule.Globs[1] != "*.tsx" {
		t.Errorf("Globs = %v, want [*.ts *.tsx]", rule.Globs)
	}
	if rule.Source != "typescript.md" {
		t.Errorf("Source = %q, want typescript.md", rule.Source)
	}
	if !strings.Contains(rule.Body, "# TypeScript Rules") {
		t.Errorf("Body = %q, want it to carry the rule body", rule.Body)
	}
	if strings.Contains(rule.Body, "globs:") {
		t.Errorf("Body = %q, want the frontmatter stripped", rule.Body)
	}
}

func TestParseRuleFileKeepsABraceGlobWhole(t *testing.T) {
	// The matcher understands `{a,b}`, so a frontmatter that carries
	// one has to survive the parse. A bare comma split would break it
	// into two globs that match nothing — and the shared fixture
	// claims the matcher handles that form.
	rule, ok := rules.ParseRuleFile("x.md", "---\nlanguage: typescript\nglobs: \"{*.ts,*.tsx}\"\n---\n\nbody")
	if !ok {
		t.Fatal("the rule file must parse")
	}
	if len(rule.Globs) != 1 || rule.Globs[0] != "{*.ts,*.tsx}" {
		t.Errorf("Globs = %v, want the brace glob whole", rule.Globs)
	}
}

// The rules the repo actually ships. The catalog IS the directory, so
// a frontmatter drift in a shipped file resolves to no binding — and a
// suite that only ever reads a literal catalog cannot see it.
const realRulesDir = "../../../k8s/base/runner-config/skills/boop/rules"

func TestTheShippedRuleFilesLoadAndResolve(t *testing.T) {
	catalog, err := rules.LoadCatalog(realRulesDir)
	if err != nil {
		t.Fatalf("LoadCatalog: %v", err)
	}
	// The EXPECTED language set, not "whatever survived the parse". A
	// file whose frontmatter drifts is skipped by the loader, so a
	// suite that only inspects what survived cannot see it: the
	// directory is not empty, and every file that made it in is fine.
	// The set is what catches the dropped one.
	languages := make([]string, 0, len(catalog.Files))
	for _, f := range catalog.Files {
		if f.Language == "" {
			t.Errorf("%s must name a language", f.Source)
		}
		if len(f.Globs) == 0 {
			t.Errorf("%s must name its globs", f.Source)
		}
		if f.Body == "" {
			t.Errorf("%s must carry a body", f.Source)
		}
		languages = append(languages, f.Language)
	}
	sort.Strings(languages)
	want := []string{"go", "javascript", "python", "rust", "typescript"}
	if len(languages) != len(want) {
		t.Fatalf("the shipped rule files name %v, want %v", languages, want)
	}
	for i := range want {
		if languages[i] != want[i] {
			t.Fatalf("the shipped rule files name %v, want %v", languages, want)
		}
	}
	// One path per language resolves to that language's rule. A file
	// that parsed but binds to nothing is as inert as one that did not
	// parse at all.
	for _, c := range []struct{ path, language string }{
		{"src/app.ts", "typescript"},
		{"src/app.js", "javascript"},
		{"cmd/main.go", "go"},
		{"script.py", "python"},
		{"src/main.rs", "rust"},
	} {
		rule, ok := catalog.Resolve(c.path)
		if !ok {
			t.Errorf("%s must resolve to a rule", c.path)
			continue
		}
		if rule.Language != c.language {
			t.Errorf("Resolve(%s) = %+v, want the %s rule", c.path, rule, c.language)
		}
	}
}

func TestParseRuleFileRejectsAFileThatIsNotARule(t *testing.T) {
	cases := map[string]string{
		"no language":    "---\nglobs: \"*.ts\"\n---\n\nbody",
		"no globs":       "---\nlanguage: go\n---\n\nbody",
		"no frontmatter": "just a body",
		"no body":        "---\nlanguage: go\nglobs: \"*.go\"\n---\n",
	}
	for name, raw := range cases {
		if _, ok := rules.ParseRuleFile("x.md", raw); ok {
			t.Errorf("%s: the file must be rejected", name)
		}
	}
}

func TestLoadCatalogReadsTheDirectoryAndSkipsWhatIsNotARule(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "typescript.md", ruleFile)
	writeFile(t, dir, "go.md", "---\nlanguage: go\nglobs: \"*.go\"\n---\n\n# Go Rules\n")
	writeFile(t, dir, "notes.txt", "not a rule")
	writeFile(t, dir, "broken.md", "---\nlanguage: nothing\n---\n\nno globs")

	catalog, err := rules.LoadCatalog(dir)
	if err != nil {
		t.Fatalf("LoadCatalog: %v", err)
	}
	if len(catalog.Files) != 2 {
		t.Fatalf("catalog has %d files, want 2: %+v", len(catalog.Files), catalog.Files)
	}
	// Ordered by language: the catalog order is the resolution order.
	if catalog.Files[0].Language != "go" || catalog.Files[1].Language != "typescript" {
		t.Errorf("catalog order = %s, %s; want go, typescript",
			catalog.Files[0].Language, catalog.Files[1].Language)
	}
}

func TestLoadCatalogFailsOnAMissingDirectory(t *testing.T) {
	if _, err := rules.LoadCatalog(filepath.Join(t.TempDir(), "absent")); err == nil {
		t.Fatal("LoadCatalog on a missing directory must fail")
	}
}

func TestResolveGivesAPathToTheFirstRuleFileThatMatchesIt(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "typescript.md", ruleFile)
	writeFile(t, dir, "go.md", "---\nlanguage: go\nglobs: \"*.go\"\n---\n\n# Go Rules\n")
	catalog, err := rules.LoadCatalog(dir)
	if err != nil {
		t.Fatalf("LoadCatalog: %v", err)
	}
	rule, ok := catalog.Resolve("cmd/main.go")
	if !ok || rule.Language != "go" {
		t.Errorf("Resolve(cmd/main.go) = %+v, want the go rule", rule)
	}
	rule, ok = catalog.Resolve("src/a.ts")
	if !ok || rule.Language != "typescript" {
		t.Errorf("Resolve(src/a.ts) = %+v, want the typescript rule", rule)
	}
	if _, ok := catalog.Resolve("README.md"); ok {
		t.Error("Resolve(README.md) must not match a rule")
	}
}

func TestCheckFileReportsTheWinningRuleAndItsSource(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "typescript.md", ruleFile)
	catalog, err := rules.LoadCatalog(dir)
	if err != nil {
		t.Fatalf("LoadCatalog: %v", err)
	}
	check := rules.CheckFile(catalog, dir, "src/a.ts")
	if !check.Matched {
		t.Fatal("the check must report a match")
	}
	if check.Language != "typescript" || check.Source != "typescript.md" {
		t.Errorf("check = %+v, want the typescript rule from typescript.md", check)
	}
	if check.Path != "src/a.ts" {
		t.Errorf("Path = %q, want src/a.ts", check.Path)
	}
	if check.RulesDir != dir {
		t.Errorf("RulesDir = %q, want %q", check.RulesDir, dir)
	}
}

func TestCheckFileReportsNoMatchForAnUncoveredFile(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, dir, "typescript.md", ruleFile)
	catalog, err := rules.LoadCatalog(dir)
	if err != nil {
		t.Fatalf("LoadCatalog: %v", err)
	}
	check := rules.CheckFile(catalog, dir, "README.md")
	if check.Matched {
		t.Errorf("check = %+v, want no match", check)
	}
	if check.Language != "" || check.Source != "" {
		t.Errorf("check = %+v, want no language and no source", check)
	}
}

func TestFindRulesDirWalksUpToTheCheckout(t *testing.T) {
	root := t.TempDir()
	rulesDir := filepath.Join(root, filepath.FromSlash(rules.DefaultRulesDirRelative))
	if err := os.MkdirAll(rulesDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	deep := filepath.Join(root, "apps", "runner", "src", "lib")
	if err := os.MkdirAll(deep, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	found, ok := rules.FindRulesDir(deep)
	if !ok {
		t.Fatal("FindRulesDir must find the rules directory above the start")
	}
	if found != rulesDir {
		t.Errorf("FindRulesDir = %q, want %q", found, rulesDir)
	}
}

func TestFindRulesDirReportsNothingOutsideACheckout(t *testing.T) {
	if _, ok := rules.FindRulesDir(t.TempDir()); ok {
		t.Fatal("FindRulesDir must not invent a rules directory")
	}
}

func writeFile(t *testing.T, dir, name, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
}
