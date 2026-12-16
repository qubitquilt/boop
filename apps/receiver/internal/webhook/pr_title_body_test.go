package webhook

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func TestParsePullRequest_ExtractsTitleAndBody(t *testing.T) {
	payload, err := json.Marshal(map[string]any{
		"action": "opened",
		"number": 42,
		"repository": map[string]any{
			"name":  "boop",
			"owner": map[string]any{"login": "qubitquilt"},
		},
		"pull_request": map[string]any{
			"title": "feat(receiver): carry PR title and body",
			"body":  "Explains why the review Job needs the PR's title and description.",
			"head":  map[string]any{"sha": "7e895631f15f6ba1a542b5cbf68d7dc8d887de82"},
			"base":  map[string]any{"ref": "main"},
		},
	})
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}

	got, err := parsePullRequest(payload)
	if err != nil {
		t.Fatalf("parsePullRequest: %v", err)
	}
	if got.Title != "feat(receiver): carry PR title and body" {
		t.Errorf("Title = %q, want %q", got.Title, "feat(receiver): carry PR title and body")
	}
	if got.Body != "Explains why the review Job needs the PR's title and description." {
		t.Errorf("Body = %q, want PR description", got.Body)
	}
}

func TestParsePullRequest_MissingTitleAndBodyDefaultEmpty(t *testing.T) {
	payload, err := json.Marshal(map[string]any{
		"action": "opened",
		"number": 42,
		"repository": map[string]any{
			"name":  "boop",
			"owner": map[string]any{"login": "qubitquilt"},
		},
		"pull_request": map[string]any{
			"head": map[string]any{"sha": "7e895631f15f6ba1a542b5cbf68d7dc8d887de82"},
			"base": map[string]any{"ref": "main"},
		},
	})
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}

	got, err := parsePullRequest(payload)
	if err != nil {
		t.Fatalf("parsePullRequest: %v", err)
	}
	if got.Title != "" || got.Body != "" {
		t.Errorf("Title=%q Body=%q, want both empty", got.Title, got.Body)
	}
}

func TestCapUTF8Bytes_RespectsRuneBoundariesAndStripsNUL(t *testing.T) {
	// 4-byte emoji: 2 emojis = 8 bytes. Capping at 7 bytes must drop the
	// second emoji completely rather than leaving invalid trailing bytes.
	got := capUTF8Bytes("🐶🐶", 7)
	if !utf8.ValidString(got) {
		t.Fatalf("result is not valid UTF-8: %q", got)
	}
	if got != "🐶" {
		t.Errorf("capUTF8Bytes(\"🐶🐶\", 7) = %q, want \"🐶\"", got)
	}

	// NUL bytes are stripped before the cap is applied.
	gotNul := capUTF8Bytes("abc\x00def", 10)
	if gotNul != "abcdef" {
		t.Errorf("capUTF8Bytes with NUL = %q, want %q", gotNul, "abcdef")
	}
}

func TestReviewJobEnvVars_CarriesAndCapsPRTitleAndBody(t *testing.T) {
	longTitle := strings.Repeat("a", maxPRTitleBytes-1) + "🐶"
	longBody := strings.Repeat("b", maxPRBodyBytes-2) + "界" // 3-byte rune straddling the cap

	job, err := buildJob(templateVars{
		Owner:          "qubitquilt",
		Repo:           "boop",
		Number:         "1362",
		SHA:            "7e895631f15f6ba1a542b5cbf68d7dc8d887de82",
		SHA7:           "7e89563",
		BaseRef:        "main",
		PRTitle:        longTitle,
		PRBody:         longBody,
		Image:          "ghcr.io/qubitquilt/boop-runner:latest",
		InstallationID: "12345",
		JobTokenSecret: "test-secret",
	}, "dev-tools")
	if err != nil {
		t.Fatalf("buildJob: %v", err)
	}

	gotTitle := jobEnvValue(*job, "PR_TITLE")
	if len(gotTitle) > maxPRTitleBytes {
		t.Errorf("PR_TITLE len = %d, exceeds cap %d", len(gotTitle), maxPRTitleBytes)
	}
	if !utf8.ValidString(gotTitle) {
		t.Errorf("PR_TITLE is not valid UTF-8")
	}
	if gotTitle != strings.Repeat("a", maxPRTitleBytes-1) {
		t.Errorf("PR_TITLE did not trim partial trailing rune cleanly: len=%d", len(gotTitle))
	}

	gotBody := jobEnvValue(*job, "PR_BODY")
	if len(gotBody) > maxPRBodyBytes {
		t.Errorf("PR_BODY len = %d, exceeds cap %d", len(gotBody), maxPRBodyBytes)
	}
	if !utf8.ValidString(gotBody) {
		t.Errorf("PR_BODY is not valid UTF-8")
	}
	if gotBody != strings.Repeat("b", maxPRBodyBytes-2) {
		t.Errorf("PR_BODY did not trim partial trailing rune cleanly: len=%d", len(gotBody))
	}
}

func TestHandlePullRequest_CarriesPRTitleAndBodyOntoJob(t *testing.T) {
	const (
		owner  = "qubitquilt"
		repo   = "boop"
		number = 1362
		sha    = "7e895631f15f6ba1a542b5cbf68d7dc8d887de82"
	)
	_, mgr := newRecordingHandlerForTest(t, recordingOpts{
		prOwner: owner, prRepo: repo, prNumber: number, prHeadSHA: sha, prBaseRef: "main",
	})
	kube := fake.NewSimpleClientset()
	h := newHandlerWithKubeAndGH(t, kube, mgr)

	payload, err := json.Marshal(map[string]any{
		"action": "opened",
		"number": number,
		"repository": map[string]any{
			"name":  repo,
			"owner": map[string]any{"login": owner},
		},
		"pull_request": map[string]any{
			"title": "fix(runner): include PR title in review Job",
			"body":  "Carries the webhook title and body onto the Job spec.",
			"head":  map[string]any{"sha": sha},
			"base":  map[string]any{"ref": "main"},
		},
	})
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}

	w := httptest.NewRecorder()
	h.handlePullRequest(context.Background(), w, "delivery-1362", 12345, "", payload)
	if w.Code != 202 {
		t.Fatalf("status = %d, want 202; body = %s", w.Code, w.Body.String())
	}

	jobs, err := kube.BatchV1().Jobs("dev-tools").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatalf("list jobs: %v", err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("expected 1 Job, got %d", len(jobs.Items))
	}
	if got := jobEnvValue(jobs.Items[0], "PR_TITLE"); got != "fix(runner): include PR title in review Job" {
		t.Errorf("PR_TITLE = %q, want webhook title", got)
	}
	if got := jobEnvValue(jobs.Items[0], "PR_BODY"); got != "Carries the webhook title and body onto the Job spec." {
		t.Errorf("PR_BODY = %q, want webhook body", got)
	}
}
