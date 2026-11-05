package webhook

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	openapi "github.com/michaelruelas/boop-receiver/internal/api"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

func detailStringPointer(s string) *string { return &s }

func TestTenantRunEventPageHidesArtifacts(t *testing.T) {
	page := store.RunEventPage{RunID: "r1", Events: []store.RunEvent{{RunEventInput: store.RunEventInput{
		EventID: "e1", SpanID: "s1", Kind: "model_call", Status: "passed", Scope: "review", Stage: "narrate", Name: "call", ArtifactKind: detailStringPointer("response"), ArtifactFilename: detailStringPointer("private.json"),
	}, Sequence: 1, RecordedAt: time.Now()}}, NextCursor: 1}
	body, err := json.Marshal(tenantRunEventPage(page))
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"artifact_kind", "artifact_filename", "private.json"} {
		if strings.Contains(string(body), forbidden) {
			t.Fatalf("tenant page leaked %s", forbidden)
		}
	}
	admin, _ := json.Marshal(page)
	if !strings.Contains(string(admin), `"artifact_filename":"private.json"`) {
		t.Fatal("admin projection lost reference")
	}
}

func TestTenantSpanReferenceSelection(t *testing.T) {
	base := store.RunSpanTransition{Sequence: 1, SpanID: "s1", Kind: "model_call", Status: "running", Scope: "review", Stage: "narrate"}
	terminal := base
	terminal.Sequence, terminal.Status = 2, "passed"
	withRef := terminal
	withRef.ArtifactKind, withRef.ArtifactFilename = detailStringPointer("response"), detailStringPointer("result.json")
	for _, tc := range []struct {
		name   string
		events []store.RunSpanTransition
		state  openapi.TenantRunEventDetailState
		found  bool
		ref    string
	}{
		{"absent span", nil, openapi.Unavailable, false, ""},
		{"live without reference", []store.RunSpanTransition{base}, openapi.Pending, true, ""},
		{"terminal without reference", []store.RunSpanTransition{base, terminal}, openapi.Unavailable, true, ""},
		{"exact terminal reference", []store.RunSpanTransition{base, withRef}, openapi.Available, true, "result.json"},
		{"one half", []store.RunSpanTransition{{Sequence: 1, SpanID: "s1", Kind: "model_call", ArtifactKind: detailStringPointer("response")}}, openapi.Withheld, true, ""},
		{"wrong kind", []store.RunSpanTransition{{Sequence: 1, SpanID: "s1", Kind: "model_call", ArtifactKind: detailStringPointer("prompt"), ArtifactFilename: detailStringPointer("p.json")}}, openapi.Withheld, true, ""},
		{"cross stage", []store.RunSpanTransition{base, {Sequence: 2, SpanID: "s1", Kind: "model_call", Scope: "review", Stage: "other"}}, openapi.Withheld, true, ""},
		{"conflicting refs", []store.RunSpanTransition{withRef, {Sequence: 3, SpanID: "s1", Kind: "model_call", Scope: "review", Stage: "narrate", ArtifactKind: detailStringPointer("response"), ArtifactFilename: detailStringPointer("other.json")}}, openapi.Withheld, true, ""},
		{"unsafe filename", []store.RunSpanTransition{{Sequence: 1, SpanID: "s1", Kind: "model_call", ArtifactKind: detailStringPointer("response"), ArtifactFilename: detailStringPointer("../secret")}}, openapi.Withheld, true, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ref, state, found := selectSpanReference(tc.events)
			if state != tc.state || found != tc.found || ref.filename != tc.ref {
				t.Fatalf("got %+v %s %v", ref, state, found)
			}
		})
	}
}

func TestTenantSpanDetailAllowlist(t *testing.T) {
	body := `{"prompt":{"system":"private-system"},"error":"private-error","response":{"text":"Hello","reasoning":["first ","second"],"reasoning_truncated":true,"prompt":"private-prompt"}}`
	out := projectTenantSpanDetail("s1", "response", []byte(body))
	wire, _ := json.Marshal(out)
	if out.State != openapi.Available || out.Message == nil || *out.Message != "Hello" || out.Reasoning == nil || *out.Reasoning != "first second" || !out.Truncated || strings.Contains(string(wire), "private-") {
		t.Fatalf("bad response projection: %s", wire)
	}
	tool := `{"args":{"path":"src/main.go","opts":["safe"]},"stdout":"ok","stderr":"","exit_code":0,"result":"private-result","error":{"message":"private-error"}}`
	out = projectTenantSpanDetail("s2", "tool_invocation", []byte(tool))
	wire, _ = json.Marshal(out)
	if out.State != openapi.Available || out.Input == nil || !strings.Contains(*out.Input, "src/main.go") || out.Output == nil || !strings.Contains(*out.Output, "Exit code: 0") || strings.Contains(string(wire), "private-") {
		t.Fatalf("bad tool projection: %s", wire)
	}
	missing := projectTenantSpanDetail("old", "response", []byte(`{"response":{"text":"legacy"}}`))
	if missing.Reasoning != nil || missing.State != openapi.Available {
		t.Fatalf("historical reasoning synthesized: %+v", missing)
	}
	missing = projectTenantSpanDetail("old", "tool_invocation", []byte(`{"tool":"read","result":"ignored"}`))
	if missing.State != openapi.Unavailable || missing.Output != nil {
		t.Fatalf("historical tool output synthesized: %+v", missing)
	}
}

func TestTenantSpanDetailScreening(t *testing.T) {
	secrets := []string{
		"Authorization: Bearer xxx", "Basic dXNlcjpwYXNz", "password=secret", "BOOP_SESSION_JWT_SECRET=secret",
		"api_key: value", "X-BOOP-Runner-Token: value", "Bearer private", "ghp_abcdefghijklmnopqrstuvwxyz",
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature", "-----BEGIN PRIVATE KEY-----", "https://user:secret@example.test/x",
		"https://example.test/x?token=private", "https://example.test/x?X-Amz-Signature=private", strings.Repeat("A", 48),
	}
	for _, secret := range secrets {
		t.Run("credential", func(t *testing.T) {
			b, _ := json.Marshal(map[string]any{"response": map[string]any{"text": "context " + secret, "reasoning": "safe reasoning"}})
			out := projectTenantSpanDetail("s", "response", b)
			wire, _ := json.Marshal(out)
			if out.Message != nil || out.Reasoning == nil || !out.Redacted || strings.Contains(string(wire), secret) {
				t.Fatalf("suspicious field not withheld: %s", wire)
			}
		})
	}
	for _, args := range []any{
		map[string]any{"config": map[string]any{"password": "short"}},
		map[string]any{"arr": []any{map[string]any{"safe": "Authorization: Bearer abc"}}},
		map[string]any{"cmd": "API_KEY=short"},
	} {
		b, _ := json.Marshal(map[string]any{"args": args, "stdout": "safe", "exit_code": 0})
		out := projectTenantSpanDetail("s", "tool_invocation", b)
		if out.Input != nil || !out.Redacted || out.Output == nil {
			t.Fatalf("nested secret not withheld: %+v", out)
		}
	}
	out := projectTenantSpanDetail("s", "response", []byte(`{"response":{"error":{"message":"private-error"},"text":"private-error"}}`))
	if out.State != openapi.Withheld || !out.Redacted || out.Message != nil {
		t.Fatalf("error envelope leaked: %+v", out)
	}
}

func TestTenantSpanDetailMalformedAndBounds(t *testing.T) {
	for _, body := range []string{
		`[]`, `{`, `{"response":"text"}`, `{"response":{"text":{"private":"value"}}}`,
		`{"response":{"text":"a","text":"b"}}`, `{"response":{"reasoning":["a",{}]}}`,
		`{"response":{"text":"a"}} {}`, `{"response":{"text":"a"},"ignored":{"x":1,"x":2}}`,
	} {
		out := projectTenantSpanDetail("s", "response", []byte(body))
		if out.State != openapi.Withheld {
			t.Errorf("invalid response not withheld: %+v", out)
		}
	}
	tooBig := projectTenantSpanDetail("s", "response", []byte(strings.Repeat("x", tenantDetailObjectLimit+1)))
	if tooBig.State != openapi.Withheld || !tooBig.Truncated {
		t.Fatal("oversized body accepted")
	}
	text := strings.Repeat("safe ", 5000)
	b, _ := json.Marshal(map[string]any{"response": map[string]any{"text": text}})
	out := projectTenantSpanDetail("s", "response", b)
	if out.Message == nil || len(*out.Message) > tenantDetailFieldLimit || !out.Truncated {
		t.Fatalf("field not bounded: %+v", out)
	}
	// A secret after the visible prefix still withholds the entire field.
	b, _ = json.Marshal(map[string]any{"response": map[string]any{"text": text + " password=short"}})
	out = projectTenantSpanDetail("s", "response", b)
	if out.Message != nil || !out.Redacted || out.State != openapi.Withheld {
		t.Fatalf("screening happened after truncation: %+v", out)
	}
}
