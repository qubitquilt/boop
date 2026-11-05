package webhook

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/store"
)

const validRunEventJSON = `{"event_id":"evt-1","span_id":"span-1","kind":"model_call","status":"running","scope":"review","stage":"gather","name":"model-call","model":"vendor/model:stable","input_tokens":0,"cost_usd":0}`

func TestRunEventsDecodeMetadataOnly(t *testing.T) {
	valid := `{"events":[` + validRunEventJSON + `]}`
	tests := []struct {
		name string
		body string
		ok   bool
	}{
		{"valid", valid, true},
		{"empty macro scope", strings.Replace(valid, `"scope":"review"`, `"scope":""`, 1), true},
		{"missing scope", strings.Replace(valid, `"scope":"review",`, ``, 1), false},
		{"null scope", strings.Replace(valid, `"scope":"review"`, `"scope":null`, 1), false},
		{"unsafe scope", strings.Replace(valid, `"scope":"review"`, `"scope":"../private"`, 1), false},
		{"long scope", strings.Replace(valid, `"scope":"review"`, `"scope":"`+strings.Repeat("a", 129)+`"`, 1), false},
		{"artifact pair", strings.Replace(valid, `"event_id":`, `"artifact_kind":"response","artifact_filename":"output.json","event_id":`, 1), true},
		{"artifact kind alone", strings.Replace(valid, `"event_id":`, `"artifact_kind":"response","event_id":`, 1), false},
		{"artifact filename alone", strings.Replace(valid, `"event_id":`, `"artifact_filename":"output.json","event_id":`, 1), false},
		{"unknown artifact kind", strings.Replace(valid, `"event_id":`, `"artifact_kind":"arbitrary","artifact_filename":"output.json","event_id":`, 1), false},
		{"empty artifact kind", strings.Replace(valid, `"event_id":`, `"artifact_kind":"","artifact_filename":"output.json","event_id":`, 1), false},
		{"empty artifact filename", strings.Replace(valid, `"event_id":`, `"artifact_kind":"response","artifact_filename":"","event_id":`, 1), false},
		{"unknown root", `{"events":[],"prompt":"secret"}`, false},
		{"case variant", strings.Replace(valid, `"event_id"`, `"Event_ID"`, 1), false},
		{"duplicate root", `{"events":[],"events":[` + validRunEventJSON + `]}`, false},
		{"duplicate event field", strings.Replace(valid, `"event_id":`, `"event_id":"duplicate","event_id":`, 1), false},
		{"null optional field", strings.Replace(valid, `"model":"vendor/model:stable"`, `"model":null`, 1), false},
		{"prompt", strings.Replace(valid, `"event_id":`, `"prompt":"secret","event_id":`, 1), false},
		{"reasoning", strings.Replace(valid, `"event_id":`, `"reasoning":"secret","event_id":`, 1), false},
		{"tool args", strings.Replace(valid, `"event_id":`, `"arguments":{},"event_id":`, 1), false},
		{"tool output", strings.Replace(valid, `"event_id":`, `"output":"secret","event_id":`, 1), false},
		{"server timestamp", strings.Replace(valid, `"event_id":`, `"recorded_at":"now","event_id":`, 1), false},
		{"empty batch", `{"events":[]}`, false},
		{"batch too large", `{"events":[` + strings.Repeat(validRunEventJSON+",", 100) + validRunEventJSON + `]}`, false},
		{"bad kind", strings.Replace(valid, `"model_call"`, `"raw"`, 1), false},
		{"bad status", strings.Replace(valid, `"running"`, `"complete"`, 1), false},
		{"raw text", strings.Replace(valid, `"model-call"`, `"do this with a secret"`, 1), false},
		{"oversized identifier", strings.Replace(valid, `"evt-1"`, `"`+strings.Repeat("a", 129)+`"`, 1), false},
		{"path traversal", strings.Replace(valid, `"model-call"`, `"../secret"`, 1), false},
		{"artifact path", strings.Replace(valid, `"event_id":`, `"artifact_kind":"response","artifact_filename":"private/secret","event_id":`, 1), false},
		{"negative tokens", strings.Replace(valid, `"input_tokens":0`, `"input_tokens":-1`, 1), false},
		{"fractional tokens", strings.Replace(valid, `"input_tokens":0`, `"input_tokens":0.5`, 1), false},
		{"negative cost", strings.Replace(valid, `"cost_usd":0`, `"cost_usd":-0.1`, 1), false},
		{"overflow", strings.Replace(valid, `"cost_usd":0`, `"cost_usd":1e999`, 1), false},
		{"trailing JSON", valid + `{}`, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, err := decodeRunEvents(strings.NewReader(tc.body))
			if (err == nil) != tc.ok {
				t.Fatalf("decode error = %v, want success %v", err, tc.ok)
			}
		})
	}
}

func TestRunEventsArtifactKinds(t *testing.T) {
	for kind := range artifactKinds {
		t.Run(kind, func(t *testing.T) {
			body := `{"events":[` + strings.Replace(validRunEventJSON, `"event_id":`, `"artifact_kind":"`+kind+`","artifact_filename":"result.json","event_id":`, 1) + `]}`
			if _, err := decodeRunEvents(strings.NewReader(body)); err != nil {
				t.Fatalf("existing artifact kind rejected: %v", err)
			}
		})
	}
}

func TestRunEventsPaginationValidation(t *testing.T) {
	for _, tc := range []struct {
		query string
		valid bool
	}{
		{"", true}, {"?after=0&limit=200", true}, {"?after=-1", false},
		{"?after=foo", false}, {"?after=1&after=2", false}, {"?limit=0", false},
		{"?limit=201", false}, {"?limit=1&limit=2", false}, {"?limit=", false},
	} {
		r := httptest.NewRequest(http.MethodGet, "/"+tc.query, nil)
		_, _, err := parseRunEventPage(r)
		if (err == nil) != tc.valid {
			t.Errorf("%s: %v", tc.query, err)
		}
	}
}

func TestRunEventsRunnerGateAndBodyLimit(t *testing.T) {
	h := &Handler{store: &store.Store{}, cfg: Config{JobTokenSecret: "test-job-token-secret"}, logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	for _, tc := range []struct {
		name, token, body string
		status            int
	}{
		{"missing token", "", `{"events":[]}`, http.StatusUnauthorized},
		{"wrong run token", boop370Token(t, "other"), `{"events":[]}`, http.StatusUnauthorized},
		{"malformed", boop370Token(t, "run"), `{"events":[{"prompt":"secret"}]}`, http.StatusBadRequest},
		{"oversized", boop370Token(t, "run"), `{"events":[` + validRunEventJSON + `]}` + strings.Repeat(" ", runEventsBodyLimit), http.StatusRequestEntityTooLarge},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodPost, "/api/runs/run/events", strings.NewReader(tc.body))
			r.SetPathValue("id", "run")
			r.Header.Set("X-BOOP-Runner-Token", tc.token)
			w := httptest.NewRecorder()
			h.RecordRunEvents(w, r)
			if w.Code != tc.status {
				t.Fatalf("status = %d, want %d: %s", w.Code, tc.status, w.Body.String())
			}
		})
	}
}

func TestRunEventsHTTPAuthAndPaging(t *testing.T) {
	srv, _ := newTenantAPIFixture(t)
	const run = "boop-acme-boop-1-aaaaaaa"
	sessions, err := auth.NewSessionManager("test-session-jwt-secret")
	if err != nil {
		t.Fatal(err)
	}
	sessions.SetPlatformAdminIDs([]int64{9090})
	member := sessionToken(t, sessions, "acme", 777, store.RoleMember)
	other := sessionToken(t, sessions, "other", 888, store.RoleAdmin)
	admin := sessionToken(t, sessions, "acme", 9090, store.RoleMember)
	post := func(id, token, body string) int {
		t.Helper()
		r, err := http.NewRequest(http.MethodPost, srv.URL+"/api/runs/"+id+"/events", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("X-BOOP-Runner-Token", token)
		resp, err := srv.Client().Do(r)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	body := `{"events":[` + validRunEventJSON + `]}`
	if got := post(run, "", body); got != http.StatusUnauthorized {
		t.Fatalf("unauth post = %d", got)
	}
	if got := post(run, boop370Token(t, "other"), body); got != http.StatusUnauthorized {
		t.Fatalf("wrong token = %d", got)
	}
	if got := post("missing", boop370Token(t, "missing"), body); got != http.StatusNotFound {
		t.Fatalf("missing run = %d", got)
	}
	if got := post(run, boop370Token(t, run), body); got != http.StatusNoContent {
		t.Fatalf("post = %d", got)
	}
	if got := post(run, boop370Token(t, run), body); got != http.StatusNoContent {
		t.Fatalf("retry = %d", got)
	}
	conflict := strings.Replace(body, `"running"`, `"failed"`, 1)
	if got := post(run, boop370Token(t, run), conflict); got != http.StatusConflict {
		t.Fatalf("conflict = %d", got)
	}
	tenantPath := "/api/tenants/acme/runs/" + run + "/events"
	adminPath := "/api/admin/runs/" + run + "/events"
	for _, tc := range []struct {
		token, path string
		status      int
	}{
		{"", tenantPath, http.StatusUnauthorized}, {other, tenantPath, http.StatusForbidden},
		{member, "/api/tenants/acme/runs/boop-other-repo-1-ccccccc/events", http.StatusNotFound},
		{member, tenantPath + "?limit=0", http.StatusBadRequest},
		{"", adminPath, http.StatusUnauthorized}, {member, adminPath, http.StatusForbidden},
		{admin, "/api/admin/runs/missing/events", http.StatusNotFound},
		{admin, adminPath, http.StatusOK}, {member, tenantPath, http.StatusOK},
	} {
		code, result := tenantAPIGet(t, srv, tc.token, tc.path)
		if code != tc.status {
			t.Fatalf("GET %s = %d, want %d: %s", tc.path, code, tc.status, result)
		}
	}
	code, result := tenantAPIGet(t, srv, member, tenantPath+"?limit=1")
	var page store.RunEventPage
	if code != http.StatusOK || json.NewDecoder(bytes.NewBufferString(result)).Decode(&page) != nil || len(page.Events) != 1 || page.NextCursor != 1 || page.HasMore {
		t.Fatalf("page = %d %s", code, result)
	}
	code, result = tenantAPIGet(t, srv, member, tenantPath+"?after=1")
	if code != http.StatusOK || !strings.Contains(result, `"events":[]`) || !strings.Contains(result, `"next_cursor":1`) {
		t.Fatalf("empty page = %d %s", code, result)
	}
}
