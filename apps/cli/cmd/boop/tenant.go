// Tenant + session commands (BOOP-289f/g/h): `boop tenant`,
// the session-aware client helpers, the tenant-scoped
// `boop prs` and `boop feedback`, and the role gate.

package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/michaelruelas/boop-cli/internal/client"
	"github.com/michaelruelas/boop-cli/internal/config"
	"github.com/michaelruelas/boop-cli/internal/render"
	"github.com/michaelruelas/boop-cli/internal/session"
)

// sessionCtx bundles what every session command needs: the
// resolved config, the loaded session, and a client that
// speaks the cookie. Commands call loadSessionContext once.
type sessionCtx struct {
	cfg *config.FileConfig
	s   *session.Session
}

// loadSessionContext loads config + session and fails
// closed with the login hint when either is missing. The
// 289k contract: a missing or expired session refuses to
// dispatch; a session whose tenant disagrees with the
// config's active tenant follows the session (the receiver
// validates the cookie anyway) but prints the drift.
func (c *cli) loadSessionContext() (*sessionCtx, error) {
	cfg, err := config.Load()
	if err != nil {
		return nil, err
	}
	s, err := session.Load()
	if err != nil {
		return nil, err
	}
	if s.Expired() {
		return nil, fmt.Errorf("boop: session expired (%s) — run `boop auth login %s`",
			s.ExpiresAt, orNone2(cfg.TenantID))
	}
	return &sessionCtx{cfg: &cfg, s: s}, nil
}

// clientFor builds the session-aware client with the
// auto-refresh callback wired to the session store
// (BOOP-289j): on a 401 the client re-issues via
// POST /auth/tenant/<slug>/refresh once, then replays.
func (sc *sessionCtx) clientFor() (*client.Client, error) {
	cli := client.New(sc.cfg.APIURL, "")
	refresh := func(ctx context.Context) (string, error) {
		fresh, err := cli.RefreshSession(ctx, sc.s.TenantID, sc.s.JWT)
		if err != nil {
			return "", err
		}
		sc.s.JWT = fresh.SessionJwt
		sc.s.ExpiresAt = fresh.ExpiresAt.Format(time.RFC3339)
		if serr := session.Save(sc.s); serr != nil {
			return fresh.SessionJwt, serr
		}
		return fresh.SessionJwt, nil
	}
	return cli.WithSession(sc.s.JWT, refresh), nil
}

// activeTenant returns the tenant the commands act in. The
// session's tenant claim wins when the config's tenant_id
// is empty (a fresh `auth login` without switch); when both
// exist they must agree, otherwise the config wins and the
// drift is reported once by the caller.
func (sc *sessionCtx) activeTenant() (string, error) {
	if sc.cfg.TenantID != "" {
		return sc.cfg.TenantID, nil
	}
	if sc.s.TenantID != "" {
		return sc.s.TenantID, nil
	}
	return "", errUsage("boop: no active tenant (run `boop tenant use <slug>`)")
}

// role returns the effective role for gating (289h). The
// session claim is fresher than the config cache; prefer it.
func (sc *sessionCtx) role() string {
	if sc.s.Role != "" {
		return sc.s.Role
	}
	return sc.cfg.TenantRole
}

// requireAdminRole is the 289h pre-check: refuse admin-only
// commands from a member session with the ticket's message
// instead of a confusing 403. Server RBAC (BOOP-251) stays
// the source of truth — this is purely UX.
func (sc *sessionCtx) requireAdminRole() error {
	if sc.role() == "admin" {
		return nil
	}
	return errUsage("boop: requires admin role (you hold " + roleOrNone(sc.role()) + " on " + orNone2(sc.cfg.TenantID) + ")")
}

func roleOrNone(r string) string {
	if r == "" {
		return "none"
	}
	return r
}

func orNone2(s string) string {
	if s == "" {
		return "(no tenant)"
	}
	return s
}

// --- tenant commands (289f) ---

func (c *cli) cmdTenant(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errUsage("boop tenant: expected `list`, `use`, `show`, `logout`, or `config` (see --help)")
	}
	switch args[0] {
	case "list":
		return c.cmdTenantList(ctx, args[1:])
	case "use":
		return c.cmdTenantUse(ctx, args[1:])
	case "show":
		return c.cmdTenantShow(ctx, args[1:])
	case "logout":
		return c.cmdTenantLogout(ctx, args[1:])
	case "config":
		return c.cmdTenantConfig(ctx, args[1:])
	case "-h", "--help", "help":
		printTenantUsage(c.stdout)
		return nil
	default:
		return errUsage(fmt.Sprintf("boop tenant: unknown subcommand %q", args[0]))
	}
}

// cmdTenantList calls GET /api/me/tenants and prints the
// memberships (slug, role, display name when present).
func (c *cli) cmdTenantList(ctx context.Context, args []string) error {
	if len(args) != 0 {
		return errUsage("boop tenant list: takes no arguments")
	}
	sc, err := c.loadSessionContext()
	if err != nil {
		return err
	}
	cli, err := sc.clientFor()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	resp, err := cli.MeTenants(ctx)
	if err != nil {
		return err
	}
	return render.Render(c.stdout, resp, c.asJSON)
}

// cmdTenantUse verifies membership and writes the active
// tenant + role into the config file.
func (c *cli) cmdTenantUse(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("tenant use", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	if err := fs.Parse(args); err != nil {
		return errUsage("boop tenant use: " + err.Error())
	}
	rest := fs.Args()
	if len(rest) != 1 {
		return errUsage("boop tenant use: expected exactly one tenant slug")
	}
	slug := rest[0]
	sc, err := c.loadSessionContext()
	if err != nil {
		return err
	}
	cli, err := sc.clientFor()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	memberships, err := cli.MeTenants(ctx)
	if err != nil {
		return err
	}
	var role string
	for _, m := range memberships.Tenants {
		if m.Id != nil && *m.Id == slug {
			if m.Role != nil {
				role = string(*m.Role)
			}
			break
		}
	}
	if role == "" {
		return fmt.Errorf("boop: no membership on %q for this session (try `boop tenant list`)", slug)
	}
	sc.cfg.TenantID = slug
	sc.cfg.TenantRole = role
	if err := config.Write(*sc.cfg); err != nil {
		return err
	}
	if c.asJSON {
		return render.Render(c.stdout, map[string]string{"tenant": slug, "role": role}, true)
	}
	fmt.Fprintf(c.stdout, "active tenant: %s (role: %s)\n", slug, role)
	return nil
}

// cmdTenantShow prints the active tenant, role, and session
// expiry.
func (c *cli) cmdTenantShow(ctx context.Context, args []string) error {
	if len(args) != 0 {
		return errUsage("boop tenant show: takes no arguments")
	}
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	s, err := session.Load()
	if err != nil {
		return err
	}
	out := map[string]string{
		"tenant":     orNone2(cfg.TenantID),
		"role":       roleOrNone(firstNonEmpty(s.Role, cfg.TenantRole)),
		"expires_at": s.ExpiresAt,
	}
	if c.asJSON {
		return render.Render(c.stdout, out, true)
	}
	fmt.Fprintf(c.stdout, "tenant:      %s\n", out["tenant"])
	fmt.Fprintf(c.stdout, "role:        %s\n", out["role"])
	fmt.Fprintf(c.stdout, "expires_at:  %s\n", s.ExpiresAt)
	return nil
}

func firstNonEmpty(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// cmdTenantLogout is the tenant-scoped alias of
// `boop auth logout` (289f's wording); both clear the
// session store and revoke the jti best-effort.
func (c *cli) cmdTenantLogout(ctx context.Context, args []string) error {
	return c.cmdAuthLogout(ctx, args)
}

// cmdTenantConfig is the admin-only config mirror
// (289h): `boop tenant config set <field> <json-value>`
// PATCHes /api/tenants/<id>/config/<field>. A member
// session is refused locally with "requires admin role"
// before any HTTP happens.
func (c *cli) cmdTenantConfig(ctx context.Context, args []string) error {
	if len(args) == 0 || args[0] != "set" {
		return errUsage("boop tenant config: expected `set <field> <json-value>`")
	}
	rest := args[1:]
	if len(rest) != 2 {
		return errUsage("boop tenant config set: expected <field> <json-value>")
	}
	field, rawValue := rest[0], rest[1]
	var doc json.RawMessage
	if !strings.HasPrefix(rawValue, "{") && !strings.HasPrefix(rawValue, "[") {
		// A bare string is the common case; wrap it so the
		// FieldDocument schema is honored.
		b, _ := json.Marshal(rawValue)
		doc = b
	} else if !json.Valid([]byte(rawValue)) {
		return errUsage("boop tenant config set: <json-value> is not valid JSON")
	} else {
		doc = json.RawMessage(rawValue)
	}

	sc, err := c.loadSessionContext()
	if err != nil {
		return err
	}
	if err := sc.requireAdminRole(); err != nil {
		return err
	}
	tenant, err := sc.activeTenant()
	if err != nil {
		return err
	}
	cli, err := sc.clientFor()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	var out json.RawMessage
	if err := cli.PatchTenantConfigField(ctx, tenant, field, doc, &out); err != nil {
		return err
	}
	if c.asJSON {
		_, _ = c.stdout.Write(out)
		fmt.Fprintln(c.stdout)
		return nil
	}
	fmt.Fprintf(c.stdout, "updated %s on %s\n", field, tenant)
	return nil
}

func printTenantUsage(w io.Writer) {
	fmt.Fprint(w, `boop tenant — memberships and the active tenant

Usage:
  boop tenant list                 Memberships of the logged-in user
  boop tenant use <slug>           Make <slug> the active tenant
  boop tenant show                 Active tenant, role, session expiry
  boop tenant logout               Clear the session
  boop tenant config set <field> <json-value>
                                   Admin only: merge-patch one config field
`)
}
