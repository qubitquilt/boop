package main

// BOOP-551: the working-tree mode the receiver boots with.
//
// The mode is read once at boot, and an unknown value falls back to
// the shared mode. The fallback has to be VISIBLE: a typo in the
// env var would otherwise disable the isolated mode with nothing in
// the logs to say why the reviews still serialise.
//
// The warning is the whole behaviour, so the test here is about the
// warning. A test that only pinned the parse would have left the
// suite green with the warning deleted.

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

// captureLogger returns a logger that writes JSON lines into the
// returned buffer.
func captureLogger() (*slog.Logger, *bytes.Buffer) {
	var buf bytes.Buffer
	return slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})), &buf
}

// warningsIn returns the log lines at warn level.
func warningsIn(buf *bytes.Buffer) []string {
	var out []string
	for _, line := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if line == "" {
			continue
		}
		var row map[string]any
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			continue
		}
		if row["level"] == "WARN" {
			out = append(out, line)
		}
	}
	return out
}

func TestResolveRepoMode_AKnownModeIsUsedAndNotWarnedAbout(t *testing.T) {
	for _, mode := range webhook.RepoModes {
		logger, buf := captureLogger()
		got := resolveRepoMode(mode, logger)
		if got != mode {
			t.Errorf("resolveRepoMode(%q) = %q, want %q", mode, got, mode)
		}
		if warns := warningsIn(buf); len(warns) != 0 {
			t.Errorf("resolveRepoMode(%q) warned about a known mode: %v", mode, warns)
		}
	}
}

func TestResolveRepoMode_TheEmptyValueIsTheDefaultAndNotWarnedAbout(t *testing.T) {
	logger, buf := captureLogger()
	got := resolveRepoMode("", logger)
	if got != webhook.RepoModeDefault {
		t.Errorf("resolveRepoMode(\"\") = %q, want the default %q", got, webhook.RepoModeDefault)
	}
	if warns := warningsIn(buf); len(warns) != 0 {
		t.Errorf("the empty value warned: %v", warns)
	}
}

func TestResolveRepoMode_AnUnknownModeFallsBackAndSaysSo(t *testing.T) {
	logger, buf := captureLogger()
	got := resolveRepoMode("isolatedd", logger)
	if got != webhook.RepoModeDefault {
		t.Errorf("resolveRepoMode(%q) = %q, want the fallback %q", "isolatedd", got, webhook.RepoModeDefault)
	}
	warns := warningsIn(buf)
	if len(warns) != 1 {
		t.Fatalf("warnings = %v, want exactly one", warns)
	}
	// The warning has to name the value that was rejected and the
	// modes that would have worked, or it does not help.
	if !strings.Contains(warns[0], "isolatedd") {
		t.Errorf("the warning does not name the rejected value: %s", warns[0])
	}
	for _, mode := range webhook.RepoModes {
		if !strings.Contains(warns[0], mode) {
			t.Errorf("the warning does not name the known mode %q: %s", mode, warns[0])
		}
	}
}

// The vocabulary is written down once. A mode that the parse knows
// but the "is this known" check does not would silently restore the
// fallback: the mode would work and the warning would say it was
// unknown.
func TestResolveRepoMode_TheVocabularyIsOneList(t *testing.T) {
	if len(webhook.RepoModes) == 0 {
		t.Fatalf("the receiver knows no mode")
	}
	for _, mode := range webhook.RepoModes {
		if !webhook.KnownRepoMode(mode) {
			t.Errorf("the mode %q is in the vocabulary but not known", mode)
		}
		if got := webhook.ParseRepoMode(mode); got != mode {
			t.Errorf("the mode %q does not parse to itself: %q", mode, got)
		}
	}
	// The default has to be one of the known modes.
	if !webhook.KnownRepoMode(webhook.RepoModeDefault) {
		t.Errorf("the default mode %q is not a known mode", webhook.RepoModeDefault)
	}
}
