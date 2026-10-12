package github

// BOOP-376: the GraphQL caller's contract — the URL derives from
// Endpoints, the installation token authenticates, threads come
// back with their node id + comment ids, pagination walks, and
// an already-resolved thread answers true rather than erroring.

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

// newGraphQLStub serves the installation-token REST call and the
// /graphql endpoint off one host, the way a real deployment (and
// a local stub) does.
func newGraphQLStub(t *testing.T, handler http.HandlerFunc) (*httptest.Server, *Client) {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("POST /app/installations/42/access_tokens", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"token":      "ghs_test-token",
			"expires_at": "2099-01-01T00:00:00Z",
		})
	})
	mux.HandleFunc("POST /graphql", handler)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	e, err := FromBase(srv.URL)
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa key: %v", err)
	}
	mgr := NewManager(AppConfig{AppID: 1, PrivateKey: priv, Endpoints: e})
	return srv, mgr.ClientFor(42)
}

func TestGraphQLURL_DerivesFromBase(t *testing.T) {
	e, err := FromBase("")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	if got := e.GraphQLURL(); got != "https://api.github.com/graphql" {
		t.Errorf("GraphQLURL = %q, want the api base + graphql", got)
	}
}

func TestListReviewThreads_MapsNodeAndCommentIDs(t *testing.T) {
	_, c := newGraphQLStub(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/graphql" {
			t.Errorf("path = %q, want /graphql (derived from Endpoints)", r.URL.Path)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer ghs_test-token" {
			t.Errorf("authorization = %q", got)
		}
		var body struct {
			Query     string         `json:"query"`
			Variables map[string]any `json:"variables"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.Variables["owner"] != "acme" || body.Variables["number"] != float64(7) {
			t.Errorf("variables = %+v", body.Variables)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{
				"repository": map[string]any{
					"pullRequest": map[string]any{
						"reviewThreads": map[string]any{
							"pageInfo": map[string]any{"hasNextPage": false},
							"nodes": []map[string]any{
								{
									"id":         "THR_1",
									"isResolved": false,
									"comments":   map[string]any{"nodes": []map[string]any{{"databaseId": 111}, {"databaseId": 112}}},
								},
								{
									"id":         "THR_2",
									"isResolved": false,
									"comments":   map[string]any{"nodes": []map[string]any{{"databaseId": 222}}},
								},
							},
						},
					},
				},
			},
		})
	})
	threads, err := c.ListReviewThreads(context.Background(), "acme", "boop", 7)
	if err != nil {
		t.Fatalf("ListReviewThreads: %v", err)
	}
	if len(threads) != 2 {
		t.Fatalf("threads = %d, want 2", len(threads))
	}
	if threads[0].NodeID != "THR_1" || len(threads[0].CommentIDs) != 2 || threads[0].CommentIDs[0] != 111 {
		t.Errorf("thread 0 = %+v", threads[0])
	}
	// Two findings on the same file are two distinct threads —
	// the ticket's anti-collapse pin.
	if threads[1].NodeID == threads[0].NodeID || threads[1].CommentIDs[0] == threads[0].CommentIDs[0] {
		t.Errorf("threads collapsed: %+v", threads)
	}
}

func TestListReviewThreads_Paginates(t *testing.T) {
	pages := 0
	_, c := newGraphQLStub(t, func(w http.ResponseWriter, r *http.Request) {
		pages++
		cursor := ""
		var body struct {
			Variables map[string]any `json:"variables"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if a, ok := body.Variables["after"]; ok {
			cursor, _ = a.(string)
		}
		next := cursor == ""
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{
				"repository": map[string]any{
					"pullRequest": map[string]any{
						"reviewThreads": map[string]any{
							"pageInfo": map[string]any{"hasNextPage": next, "endCursor": "c2"},
							"nodes": []map[string]any{
								{"id": "THR_" + cursor + string(rune('0'+pages)), "isResolved": false, "comments": map[string]any{"nodes": []map[string]any{}}},
							},
						},
					},
				},
			},
		})
	})
	threads, err := c.ListReviewThreads(context.Background(), "acme", "boop", 7)
	if err != nil {
		t.Fatalf("ListReviewThreads: %v", err)
	}
	if pages != 2 || len(threads) != 2 {
		t.Errorf("pages = %d threads = %d, want 2/2", pages, len(threads))
	}
}

func TestResolveReviewThread_AnswersResolvedState(t *testing.T) {
	calls := 0
	_, c := newGraphQLStub(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"data": map[string]any{
				"resolveReviewThread": map[string]any{
					"thread": map[string]any{"id": "THR_1", "isResolved": true},
				},
			},
		})
	})
	resolved, err := c.ResolveReviewThread(context.Background(), "THR_1")
	if err != nil {
		t.Fatalf("ResolveReviewThread: %v", err)
	}
	if !resolved || calls != 1 {
		t.Errorf("resolved = %v calls = %d, want true/1", resolved, calls)
	}
}

func TestGraphQL_SurfacesGraphQLLevelErrors(t *testing.T) {
	_, c := newGraphQLStub(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"errors": []map[string]any{{"message": "Could not resolve to a PullRequest"}},
		})
	})
	if _, err := c.ListReviewThreads(context.Background(), "acme", "boop", 7); err == nil {
		t.Fatal("a GraphQL-level error must surface, not vanish")
	}
}
