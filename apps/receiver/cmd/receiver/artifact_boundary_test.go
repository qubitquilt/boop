package main

import (
	"bytes"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"strconv"
	"strings"
	"testing"
)

// Pin the production mux wiring without booting the receiver or Postgres.
// Behavioral handler tests cover denial and projection separately.
func TestArtifactRouteBoundary(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "main.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]string{}
	ast.Inspect(file, func(node ast.Node) bool {
		call, ok := node.(*ast.CallExpr)
		if !ok || len(call.Args) != 2 {
			return true
		}
		selector, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || selector.Sel.Name != "HandleFunc" {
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
	const base = "/api/tenants/{id}/runs/{runID}/artifacts"
	for _, pattern := range []string{base, base + "/{rest...}"} {
		if found[pattern] != "h.TenantArtifacts" {
			t.Errorf("removed artifact path %q is not an unconditional denial: %s", pattern, found[pattern])
		}
	}
	for pattern, handler := range found {
		if strings.Contains(pattern, "/api/tenants/") && strings.Contains(pattern, "/artifacts") && handler != "h.TenantArtifacts" {
			t.Errorf("tenant artifact bypass %q: %s", pattern, handler)
		}
	}
	summary := found["GET /api/tenants/{id}/runs/{runID}/summary"]
	if !strings.Contains(summary, "RequireSession") || !strings.Contains(summary, "RequireTenantRole(store.RoleMember, h.TenantRunSummary)") {
		t.Errorf("summary missing live member gate: %s", summary)
	}
	detail := found["GET /api/tenants/{id}/runs/{runID}/events/{spanID}/detail"]
	if !strings.Contains(detail, "RequireSession") || !strings.Contains(detail, "RequireTenantRole(store.RoleMember, h.TenantRunEventDetail)") {
		t.Errorf("span detail missing live member gate: %s", detail)
	}
	raw := found["GET /api/admin/runs/{id}/artifacts/{artifactId}/raw"]
	if raw != "authHandler.RequireSession(authHandler.RequirePlatformAdmin(h.AdminRunArtifactRaw))" {
		t.Errorf("admin raw route changed: %s", raw)
	}
	if found["GET /api/runs/{id}/artifacts/presign-get"] != "h.PresignGet" {
		t.Error("runner token-gated presign route changed")
	}
}
