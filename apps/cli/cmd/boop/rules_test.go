package main

// BOOP-305: the `boop rules check` dispatch and output shape.
//
// A local command: it reads the rule catalog off the disk and does
// not touch the receiver API, so these tests need no session
// fixture and no httptest server.

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testRuleFile = "---\nlanguage: typescript\nglobs: \"*.ts,*.tsx\"\n---\n\n# TypeScript Rules\n\n- A cast.\n"

func writeRuleCatalog(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	body := "---\nlanguage: go\nglobs: \"*.go\"\n---\n\n# Go Rules\n"
	if err := os.WriteFile(filepath.Join(dir, "typescript.md"), []byte(testRuleFile), 0o600); err != nil {
		t.Fatalf("write the rule file: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "go.md"), []byte(body), 0o600); err != nil {
		t.Fatalf("write the rule file: %v", err)
	}
	return dir
}

func TestRulesCheckPrintsTheWinningRuleAndItsSource(t *testing.T) {
	dir := writeRuleCatalog(t)

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"rules", "check", "src/app.ts", "--rules-dir", dir}); err != nil {
		t.Fatalf("runMain: %v", err)
	}
	out := stdout.String()
	for _, want := range []string{"src/app.ts", "typescript", "typescript.md", "*.ts"} {
		if !strings.Contains(out, want) {
			t.Errorf("stdout = %q, want it to name %q", out, want)
		}
	}
}

func TestRulesCheckReportsAnUncoveredFile(t *testing.T) {
	dir := writeRuleCatalog(t)

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"rules", "check", "README.md", "--rules-dir", dir}); err != nil {
		t.Fatalf("runMain: %v", err)
	}
	out := stdout.String()
	if !strings.Contains(out, "README.md") {
		t.Errorf("stdout = %q, want it to name the file", out)
	}
	if strings.Contains(out, "typescript") {
		t.Errorf("stdout = %q, want no rule for an uncovered file", out)
	}
}

func TestRulesCheckJSONCarriesTheAnswer(t *testing.T) {
	dir := writeRuleCatalog(t)

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := runMain(c, []string{"--json", "rules", "check", "src/app.ts", "--rules-dir", dir}); err != nil {
		t.Fatalf("runMain: %v", err)
	}
	var parsed struct {
		Path     string   `json:"path"`
		Language string   `json:"language"`
		Source   string   `json:"source"`
		Globs    []string `json:"globs"`
		Matched  bool     `json:"matched"`
		RulesDir string   `json:"rules_dir"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(stdout.String())), &parsed); err != nil {
		t.Fatalf("stdout is not valid JSON: %q: %v", stdout.String(), err)
	}
	if !parsed.Matched {
		t.Error("matched = false, want true")
	}
	if parsed.Language != "typescript" {
		t.Errorf("language = %q, want typescript", parsed.Language)
	}
	if parsed.Source != "typescript.md" {
		t.Errorf("source = %q, want typescript.md", parsed.Source)
	}
	if len(parsed.Globs) != 2 {
		t.Errorf("globs = %v, want two", parsed.Globs)
	}
	if parsed.RulesDir != dir {
		t.Errorf("rules_dir = %q, want %q", parsed.RulesDir, dir)
	}
}

func TestRulesCheckNeedsAFile(t *testing.T) {
	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	err := runMain(c, []string{"rules", "check"})
	if err == nil {
		t.Fatal("expected an error, got nil")
	}
	if !strings.Contains(err.Error(), "expected <file>") {
		t.Errorf("err = %v, want the missing-file error", err)
	}
}

func TestRulesCheckTakesOneFileAndThenFlags(t *testing.T) {
	dir := writeRuleCatalog(t)

	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	err := runMain(c, []string{"rules", "check", "a.ts", "b.ts", "--rules-dir", dir})
	if err == nil {
		t.Fatal("expected an error, got nil")
	}
	if !strings.Contains(err.Error(), "unexpected arguments") {
		t.Errorf("err = %v, want the unexpected-arguments error", err)
	}
}

func TestRulesCheckFailsWhenTheCatalogIsMissing(t *testing.T) {
	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	err := runMain(c, []string{"rules", "check", "a.ts", "--rules-dir", filepath.Join(t.TempDir(), "absent")})
	if err == nil {
		t.Fatal("expected an error, got nil")
	}
	if !strings.Contains(err.Error(), "rules") {
		t.Errorf("err = %v, want it to name the rules directory", err)
	}
}

func TestRulesRejectsAnUnknownSubcommand(t *testing.T) {
	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	err := runMain(c, []string{"rules", "explain"})
	if err == nil {
		t.Fatal("expected an error, got nil")
	}
	if !strings.Contains(err.Error(), "unknown subcommand") {
		t.Errorf("err = %v, want the unknown-subcommand error", err)
	}
}
