package github

// The endpoint seam's own contract. These tests exist because the
// seam replaced four different mechanisms (two mutable URL vars, a
// swappable *http.Client, and hardcoded hosts inside go-github) —
// if FromBase is wrong, every test in the repo silently stops
// exercising what it thinks it is.

import (
	"strings"
	"testing"
)

func TestFromBase_DefaultsToRealGitHub(t *testing.T) {
	e, err := FromBase("")
	if err != nil {
		t.Fatalf("FromBase(\"\"): %v", err)
	}
	if e.Base != "https://api.github.com/" {
		t.Errorf("base = %q, want https://api.github.com/", e.Base)
	}
	// Real GitHub splits API and web onto two hosts; the OAuth
	// browser flow must not be pointed at api.github.com.
	if got := e.WebBase(); got != "https://github.com" {
		t.Errorf("WebBase = %q, want https://github.com", got)
	}
}

// F1: DefaultBase must be a LEGAL field value. It used to be
// "https://api.github.com" without the slash, so the obvious
// construction `Endpoints{Base: DefaultBase}` compiled and then
// produced "https://api.github.comuser" — a partial failure,
// because WebBase() looked correct while UserURL() was broken.
// Every builder concatenates straight onto Base, so this pins
// all of them, not just one.
func TestDefaultBase_IsALegalEndpointsFieldValue(t *testing.T) {
	e := Endpoints{Base: DefaultBase}
	for _, tc := range []struct{ name, got, want string }{
		{"UserURL", e.UserURL(), "https://api.github.com/user"},
		{"AppInfoURL", e.AppInfoURL(), "https://api.github.com/app"},
		{"InstallationsURL", e.InstallationsURL(), "https://api.github.com/app/installations"},
		{"OrgMembershipURL", e.OrgMembershipURL("acme", "ada"), "https://api.github.com/orgs/acme/memberships/ada"},
	} {
		if tc.got != tc.want {
			t.Errorf("%s = %q, want %q", tc.name, tc.got, tc.want)
		}
	}
	if strings.Contains(e.UserURL(), "comuser") {
		t.Errorf("UserURL lost its separator: %q", e.UserURL())
	}
	// And the same value must agree with what FromBase builds,
	// so the constant and the constructor cannot diverge.
	built, err := FromBase("")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	if built.Base != DefaultBase {
		t.Errorf("FromBase(\"\").Base = %q, DefaultBase = %q; the exported constant must be what the constructor produces", built.Base, DefaultBase)
	}
	if strings.HasSuffix(DefaultBase, "//") {
		t.Error("DefaultBase gained a double slash — call sites no longer append one")
	}
}

func TestFromBase_ZeroValueIsRealGitHub(t *testing.T) {
	// A Config that never called FromBase must still reach GitHub
	// rather than building URLs from an empty string.
	var e Endpoints
	if got := e.AppInfoURL(); got != "https://api.github.com/app" {
		t.Errorf("AppInfoURL = %q", got)
	}
	if got := e.InstallationsURL(); got != "https://api.github.com/app/installations" {
		t.Errorf("InstallationsURL = %q", got)
	}
	if got := e.AuthorizeURL(); got != "https://github.com/login/oauth/authorize" {
		t.Errorf("AuthorizeURL = %q", got)
	}
}

func TestFromBase_DerivesEveryURL(t *testing.T) {
	// One local host serving all three surfaces — the shape a
	// test stub presents, and the only non-github.com base this
	// receiver supports. See TestWebBase_EnterpriseIsUnsupported.
	e, err := FromBase("http://localhost:3300")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	for _, tc := range []struct{ name, got, want string }{
		{"AppInfo", e.AppInfoURL(), "http://localhost:3300/app"},
		{"Installations", e.InstallationsURL(), "http://localhost:3300/app/installations"},
		{"Authorize", e.AuthorizeURL(), "http://localhost:3300/login/oauth/authorize"},
		{"AccessToken", e.AccessTokenURL(), "http://localhost:3300/login/oauth/access_token"},
		{"User", e.UserURL(), "http://localhost:3300/user"},
		{"OrgMembership", e.OrgMembershipURL("qubitquilt", "ada"), "http://localhost:3300/orgs/qubitquilt/memberships/ada"},
		{"WebBase", e.WebBase(), "http://localhost:3300"},
	} {
		if tc.got != tc.want {
			t.Errorf("%s = %q, want %q", tc.name, tc.got, tc.want)
		}
	}
}

func TestFromBase_NormalizesTrailingSlash(t *testing.T) {
	// go-github composes request paths with ResolveReference, so a
	// base without a trailing slash loses its last path segment.
	// This is the bug that made the old Transport-rewriting hack
	// necessary, so it is pinned here.
	for _, in := range []string{"http://localhost:3300", "http://localhost:3300/"} {
		e, err := FromBase(in)
		if err != nil {
			t.Fatalf("FromBase(%q): %v", in, err)
		}
		if e.Base != "http://localhost:3300/" {
			t.Errorf("FromBase(%q).Base = %q, want a trailing slash", in, e.Base)
		}
		if got := e.APIClientBase().String(); got != "http://localhost:3300/" {
			t.Errorf("FromBase(%q).APIClientBase = %q", in, got)
		}
	}
}

func TestFromBase_PreservesPathPrefix(t *testing.T) {
	// A base carrying a path prefix keeps it. Dropping it would
	// silently 404 every call against such a host.
	e, err := FromBase("https://ghe.example.com/api/v3")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	if got := e.AppInfoURL(); got != "https://ghe.example.com/api/v3/app" {
		t.Errorf("AppInfoURL = %q, want the /api/v3 prefix preserved", got)
	}
	if got := e.APIClientBase().String(); got != "https://ghe.example.com/api/v3/" {
		t.Errorf("APIClientBase = %q", got)
	}
}

// F2: GitHub Enterprise is not supported, and the WebBase doc
// now says so instead of implying it works. This test records
// WHY, so the limitation is visible rather than discovered by
// someone who read the old comment and pointed
// BOOP_GITHUB_BASE_URL at an enterprise host.
//
// GHE serves its REST API under /api/v3 but its OAuth browser
// flow at the host root. Deriving the web base from the API base
// therefore yields a URL under /api/v3 that 404s.
//
// The test asserts the CURRENT (broken-for-GHE) shape on
// purpose. If someone implements prefix stripping to support
// GHE, this fails and they update it deliberately — alongside
// the doc comment, the release notes, and a real GHE to test
// against. A silent fix here would claim support nobody has
// verified.
func TestWebBase_EnterpriseIsUnsupported(t *testing.T) {
	e, err := FromBase("https://ghe.example.com/api/v3")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	// The API half is correct — this is the part that works.
	if got := e.UserURL(); got != "https://ghe.example.com/api/v3/user" {
		t.Errorf("UserURL = %q, want the /api/v3 prefix preserved", got)
	}
	// The browser half is wrong for GHE, and deliberately left so.
	if got := e.AuthorizeURL(); got == "https://ghe.example.com/login/oauth/authorize" {
		t.Skip("GHE web-flow support appears implemented — update WebBase's doc and remove this note")
	}
	if got := e.AuthorizeURL(); got != "https://ghe.example.com/api/v3/login/oauth/authorize" {
		t.Errorf("AuthorizeURL = %q; if GHE support landed, the assertion above moved — re-read the WebBase doc", got)
	}
}

func TestFromBase_RejectsBadInput(t *testing.T) {
	// main.go falls back to real GitHub on any of these, so a
	// misconfigured env var degrades instead of failing boot.
	for _, tc := range []struct{ name, in string }{
		{"no scheme", "localhost:3300"},
		{"wrong scheme", "ftp://localhost"},
		{"no host", "http://"},
		{"query string", "http://localhost:3300/?a=1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := FromBase(tc.in); err == nil {
				t.Errorf("FromBase(%q) = nil error, want a rejection", tc.in)
			}
		})
	}
}

func TestFromBase_TrimsWhitespace(t *testing.T) {
	// Env vars read from files routinely carry a trailing newline.
	e, err := FromBase("  http://localhost:3300\n")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	if e.Base != "http://localhost:3300/" {
		t.Errorf("base = %q", e.Base)
	}
}

func TestOrgMembershipURL_EscapesSegments(t *testing.T) {
	// These segments are interpolated into a URL the receiver then
	// hands an access token to; a login containing a slash must not
	// be able to redirect the call.
	e, err := FromBase("http://localhost:3300")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	got := e.OrgMembershipURL("org name", "a/../b")
	if want := "http://localhost:3300/orgs/org%20name/memberships/a%2F..%2Fb"; got != want {
		t.Errorf("OrgMembershipURL = %q, want %q", got, want)
	}
}

func TestRealGitHub_MatchesFromBaseEmpty(t *testing.T) {
	// main.go compares against RealGitHub().Base to decide whether
	// to warn about an override; if the two ever diverge, every
	// deployment warns.
	fromEmpty, err := FromBase("")
	if err != nil {
		t.Fatalf("FromBase: %v", err)
	}
	if fromEmpty.Base != RealGitHub().Base {
		t.Errorf("FromBase(\"\").Base = %q, RealGitHub().Base = %q", fromEmpty.Base, RealGitHub().Base)
	}
}
