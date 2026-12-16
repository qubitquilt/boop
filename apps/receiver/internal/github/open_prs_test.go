package github

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func testJSONResponse(status int, body string, headers ...[2]string) *http.Response {
	h := http.Header{"Content-Type": []string{"application/json"}}
	for _, kv := range headers {
		h.Set(kv[0], kv[1])
	}
	return &http.Response{
		StatusCode: status,
		Body:       io.NopCloser(strings.NewReader(body)),
		Header:     h,
	}
}

func newTestManagerWithTransport(t *testing.T, baseURL string, rt http.RoundTripper) *Manager {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey: %v", err)
	}
	return NewManager(AppConfig{
		AppID:      1,
		PrivateKey: priv,
		Endpoints:  endpointsFor(t, baseURL),
		HTTPClient: &http.Client{Transport: rt},
	})
}

func TestListOpenPullRequests_ProjectsFieldsAndPaginates(t *testing.T) {
	const baseURL = "http://github.test"
	mgr := newTestManagerWithTransport(t, baseURL, roundTripFunc(func(r *http.Request) (*http.Response, error) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/app/installations/42/access_tokens":
			return testJSONResponse(http.StatusOK, `{"token":"ghs_test","expires_at":"2030-01-01T00:00:00Z"}`), nil
		case r.Method == http.MethodGet && r.URL.Path == "/repos/qubitquilt/boop/pulls":
			if got := r.URL.Query().Get("state"); got != "open" {
				t.Errorf("state query = %q, want open", got)
			}
			page := r.URL.Query().Get("page")
			if page == "" || page == "1" {
				body, _ := json.Marshal([]map[string]any{
					{
						"number":             10,
						"state":              "open",
						"title":              "Bottom PR",
						"body":               "Stack intent",
						"author_association": "MEMBER",
						"user":               map[string]any{"login": "alice"},
						"head": map[string]any{
							"ref":  "feat/1",
							"sha":  "1111111111111111111111111111111111111111",
							"repo": map[string]any{"full_name": "qubitquilt/boop"},
						},
						"base": map[string]any{"ref": "main"},
					},
				})
				return testJSONResponse(http.StatusOK, string(body),
					[2]string{"Link", fmt.Sprintf(`<%s/repos/qubitquilt/boop/pulls?state=open&page=2>; rel="next"`, baseURL)},
				), nil
			}
			body, _ := json.Marshal([]map[string]any{
				{
					"number":             11,
					"state":              "open",
					"title":              "Top PR",
					"body":               "Second rung",
					"author_association": "NONE",
					"user":               map[string]any{"login": "outsider"},
					"head": map[string]any{
						"ref":  "feat/2",
						"sha":  "2222222222222222222222222222222222222222",
						"repo": map[string]any{"full_name": "outsider/boop"},
					},
					"base": map[string]any{"ref": "feat/1"},
				},
			})
			return testJSONResponse(http.StatusOK, string(body)), nil
		default:
			return testJSONResponse(http.StatusNotFound, `{"message":"not found"}`), nil
		}
	}))

	prs, err := mgr.ClientFor(42).ListOpenPullRequests(context.Background(), "qubitquilt", "boop")
	if err != nil {
		t.Fatalf("ListOpenPullRequests: %v", err)
	}
	if len(prs) != 2 {
		t.Fatalf("len(prs) = %d, want 2", len(prs))
	}
	if prs[0].Number != 10 || prs[0].HeadRef != "feat/1" || prs[0].HeadSHA != "1111111111111111111111111111111111111111" ||
		prs[0].HeadRepoFullName != "qubitquilt/boop" || prs[0].BaseRef != "main" ||
		prs[0].AuthorLogin != "alice" || prs[0].AuthorAssociation != "MEMBER" ||
		prs[0].Title != "Bottom PR" || prs[0].Body != "Stack intent" || prs[0].State != "open" {
		t.Errorf("prs[0] = %+v, unexpected field projection", prs[0])
	}
	if prs[1].Number != 11 || prs[1].HeadRepoFullName != "outsider/boop" || prs[1].BaseRef != "feat/1" {
		t.Errorf("prs[1] = %+v, unexpected second-page projection", prs[1])
	}
}

func TestListOpenPullRequests_APIErrorAndPageCapFailClosed(t *testing.T) {
	const baseURL = "http://github.test"

	t.Run("api 500 returns error", func(t *testing.T) {
		mgr := newTestManagerWithTransport(t, baseURL, roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/app/installations/42/access_tokens" {
				return testJSONResponse(http.StatusOK, `{"token":"ghs_test","expires_at":"2030-01-01T00:00:00Z"}`), nil
			}
			return testJSONResponse(http.StatusInternalServerError, `{"message":"boom"}`), nil
		}))
		if _, err := mgr.ClientFor(42).ListOpenPullRequests(context.Background(), "qubitquilt", "boop"); err == nil {
			t.Fatal("expected error on 500, got nil")
		}
	})

	t.Run("page cap exceeded fails closed", func(t *testing.T) {
		mgr := newTestManagerWithTransport(t, baseURL, roundTripFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/app/installations/42/access_tokens" {
				return testJSONResponse(http.StatusOK, `{"token":"ghs_test","expires_at":"2030-01-01T00:00:00Z"}`), nil
			}
			return testJSONResponse(http.StatusOK, `[]`,
				[2]string{"Link", fmt.Sprintf(`<%s/repos/qubitquilt/boop/pulls?state=open&page=99>; rel="next"`, baseURL)},
			), nil
		}))
		_, err := mgr.ClientFor(42).ListOpenPullRequests(context.Background(), "qubitquilt", "boop")
		if err == nil || !strings.Contains(err.Error(), "page cap") {
			t.Fatalf("err = %v, want page cap error", err)
		}
	})
}
