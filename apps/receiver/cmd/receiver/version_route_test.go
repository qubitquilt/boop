package main

import (
	"bytes"
	"encoding/json"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"

	"github.com/michaelruelas/boop-receiver/internal/auth"
	"github.com/michaelruelas/boop-receiver/internal/kms"
	"github.com/michaelruelas/boop-receiver/internal/webhook"
)

// newVersionRouteHandler builds the receiver handler the way main
// does (real constructor, stub kubeconfig the health/version routes
// never dial), minus the data layer the stamp route never touches.
func newVersionRouteHandler(t *testing.T) *webhook.Handler {
	t.Helper()
	stub := filepath.Join(t.TempDir(), "kubeconfig")
	body := "apiVersion: v1\n" +
		"kind: Config\n" +
		"clusters:\n" +
		"- cluster:\n" +
		"    server: https://127.0.0.1:1\n" +
		"  name: test\n" +
		"contexts:\n" +
		"- context:\n" +
		"    cluster: test\n" +
		"    user: test\n" +
		"  name: test\n" +
		"current-context: test\n" +
		"users:\n" +
		"- name: test\n" +
		"  user:\n" +
		"    token: test\n"
	if err := os.WriteFile(stub, []byte(body), 0o600); err != nil {
		t.Fatalf("write the stub kubeconfig: %v", err)
	}
	t.Setenv("KUBECONFIG", stub)
	sessions, err := auth.NewSessionManager("test-secret")
	if err != nil {
		t.Fatalf("build the session manager: %v", err)
	}
	h, err := webhook.NewHandler(webhook.Config{
		Version:     "9.9.9-test",
		Commit:      "abc123testcommit",
		KMSProvider: kms.NewNoop(),
		Sessions:    sessions,
	}, nil, discardLogger())
	if err != nil {
		t.Fatalf("build the handler: %v", err)
	}
	return h
}

// TestVersionRoute_Unauthenticated exercises the exact registration
// main wires (registerUnauthenticatedRoutes) through a real mux and
// server: GET /api/version answers 200 {version,commit} with no
// session cookie, and a bogus cookie changes nothing. Wrapping the
// route in session middleware would fail both.
func TestVersionRoute_Unauthenticated(t *testing.T) {
	h := newVersionRouteHandler(t)
	mux := http.NewServeMux()
	registerUnauthenticatedRoutes(mux, h)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	cases := []struct {
		name   string
		cookie *http.Cookie
	}{
		{name: "no cookie"},
		{name: "bogus session cookie", cookie: &http.Cookie{Name: auth.SessionCookieName, Value: "bogus.jwt.value"}},
		{name: "bogus admin cookie", cookie: &http.Cookie{Name: auth.AdminSessionCookieName, Value: "bogus.jwt.value"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req, err := http.NewRequest(http.MethodGet, srv.URL+"/api/version", nil)
			if err != nil {
				t.Fatalf("build request: %v", err)
			}
			if tc.cookie != nil {
				req.AddCookie(tc.cookie)
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("GET /api/version: %v", err)
			}
			defer func() { _ = resp.Body.Close() }()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status = %d, want 200", resp.StatusCode)
			}
			var got webhook.VersionResponse
			if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
				t.Fatalf("decode: %v", err)
			}
			if got.Version != "9.9.9-test" || got.Commit != "abc123testcommit" {
				t.Errorf("body = %+v, want the Config stamp", got)
			}
		})
	}
}

// TestVersionRoute_RegisteredUnwrappedInMain pins the production
// wiring the way TestArtifactRouteBoundary does: main.go must
// register GET /api/version as the bare h.Version (no session or
// Accept wrapper) and must call registerUnauthenticatedRoutes.
func TestVersionRoute_RegisteredUnwrappedInMain(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "main.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]string{}
	helperCalls := 0
	ast.Inspect(file, func(node ast.Node) bool {
		call, ok := node.(*ast.CallExpr)
		if !ok {
			return true
		}
		if id, ok := call.Fun.(*ast.Ident); ok && id.Name == "registerUnauthenticatedRoutes" {
			helperCalls++
		}
		selector, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || selector.Sel.Name != "HandleFunc" || len(call.Args) != 2 {
			return true
		}
		literal, ok := call.Args[0].(*ast.BasicLit)
		if !ok || literal.Kind != token.STRING {
			return true
		}
		pattern, err := strconv.Unquote(literal.Value)
		if err != nil {
			t.Fatal(err)
		}
		var handler bytes.Buffer
		if err := format.Node(&handler, fset, call.Args[1]); err != nil {
			t.Fatal(err)
		}
		found[pattern] = handler.String()
		return true
	})
	if got := found["GET /api/version"]; got != "h.Version" {
		t.Errorf("GET /api/version registration = %q, want bare h.Version (unauthenticated)", got)
	}
	if helperCalls == 0 {
		t.Error("main.go never calls registerUnauthenticatedRoutes")
	}
}
