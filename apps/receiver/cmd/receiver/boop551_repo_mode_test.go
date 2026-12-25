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

// logRows returns every log record in the capture, parsed.
//
// A line that does not parse is an ERROR, not a line to skip: a
// capture that produced something unreadable must not read as
// "no records", which is how the not-warned tests would pass
// vacuously. Callers filter the returned records themselves.
func logRows(t *testing.T, buf *bytes.Buffer) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if line == "" {
			continue
		}
		var row map[string]any
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatalf("the captured log line does not parse: %q: %v", line, err)
		}
		out = append(out, row)
	}
	return out
}

// warningRows returns the log records at warn level, parsed.
func warningRows(t *testing.T, buf *bytes.Buffer) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, row := range logRows(t, buf) {
		if row["level"] == "WARN" {
			out = append(out, row)
		}
	}
	return out
}

// stringField reads a string field out of a log record.
func stringField(t *testing.T, row map[string]any, name string) string {
	t.Helper()
	v, ok := row[name]
	if !ok {
		t.Fatalf("the log record has no %q field: %v", name, row)
	}
	s, ok := v.(string)
	if !ok {
		t.Fatalf("the log record's %q field is not a string: %v", name, v)
	}
	return s
}

func TestResolveRepoMode_AKnownModeIsUsedAndNotWarnedAbout(t *testing.T) {
	for _, mode := range webhook.RepoModeNames() {
		logger, buf := captureLogger()
		got := resolveRepoMode(mode, logger)
		if got != mode {
			t.Errorf("resolveRepoMode(%q) = %q, want %q", mode, got, mode)
		}
		if warns := warningRows(t, buf); len(warns) != 0 {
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
	if warns := warningRows(t, buf); len(warns) != 0 {
		t.Errorf("the empty value warned: %v", warns)
	}
}

func TestResolveRepoMode_AnUnknownModeFallsBackAndSaysSo(t *testing.T) {
	logger, buf := captureLogger()
	got := resolveRepoMode("isolatedd", logger)
	if got != webhook.RepoModeDefault {
		t.Errorf("resolveRepoMode(%q) = %q, want the fallback %q", "isolatedd", got, webhook.RepoModeDefault)
	}
	warns := warningRows(t, buf)
	if len(warns) != 1 {
		t.Fatalf("warnings = %v, want exactly one", warns)
	}
	// The warning has to name the value that was rejected and the
	// modes that would have worked, or it does not help. The fields
	// are read, not matched as substrings: the rejected value
	// "isolatedd" CONTAINS the mode "isolated", so a substring
	// check would have passed with the field deleted.
	//
	// The message names the env var, which is the only place an
	// operator learns WHICH setting to fix.
	if msg := stringField(t, warns[0], "msg"); !strings.Contains(msg, "BOOP_REPO_MODE") {
		t.Errorf("the warning does not name the env var: %q", msg)
	}
	if got := stringField(t, warns[0], "value"); got != "isolatedd" {
		t.Errorf("the warning names the rejected value %q, want %q", got, "isolatedd")
	}
	if got := stringField(t, warns[0], "fallback"); got != webhook.RepoModeDefault {
		t.Errorf("the warning names the fallback %q, want %q", got, webhook.RepoModeDefault)
	}
	known, ok := warns[0]["known_modes"].([]any)
	if !ok {
		t.Fatalf("the warning has no known_modes list: %v", warns[0])
	}
	if len(known) != len(webhook.RepoModeNames()) {
		t.Errorf("the warning lists %d known modes, want %d: %v", len(known), len(webhook.RepoModeNames()), known)
	}
	for _, want := range webhook.RepoModeNames() {
		found := false
		for _, got := range known {
			if got == want {
				found = true
			}
		}
		if !found {
			t.Errorf("the warning does not name the known mode %q: %v", want, known)
		}
	}
}

// The vocabulary is written down once. A mode that the parse knows
// but the "is this known" check does not would silently restore the
// fallback: the mode would work and the warning would say it was
// unknown.
//
// The expected set is spelled out here, not walked. Walking the
// receiver's own list against the receiver's own functions cannot
// fail: they share one list, so the drift the test names is
// impossible by construction. Spelling the set out makes growing the
// vocabulary a two-place edit - the list and this test - and a
// reviewer sees the new mode in both.
func TestRepoModeVocabulary_TheVocabularyIsOneList(t *testing.T) {
	want := []string{webhook.RepoModeShared, webhook.RepoModeIsolated}
	got := webhook.RepoModeNames()
	if len(got) != len(want) {
		t.Fatalf("the receiver knows %d modes (%v), want %d", len(got), got, len(want))
	}
	for i, mode := range want {
		if got[i] != mode {
			t.Errorf("the mode at %d is %q, want %q", i, got[i], mode)
		}
	}
	for _, mode := range got {
		if !webhook.KnownRepoMode(mode) {
			t.Errorf("the mode %q is in the vocabulary but not known", mode)
		}
		if parsed := webhook.ParseRepoMode(mode); parsed != mode {
			t.Errorf("the mode %q does not parse to itself: %q", mode, parsed)
		}
	}
	// The default has to be one of the known modes.
	if !webhook.KnownRepoMode(webhook.RepoModeDefault) {
		t.Errorf("the default mode %q is not a known mode", webhook.RepoModeDefault)
	}
}
