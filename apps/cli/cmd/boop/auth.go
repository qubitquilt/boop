// auth login/logout (BOOP-289d): the loopback OAuth flow.
//
// The CLI starts a listener on 127.0.0.1:<random>, opens
// the receiver's per-tenant login with cli=1 + its CSRF
// state + the port, and waits for the browser to bounce
// back with the one-time exchange code. The receiver did
// the GitHub dance; the CLI only ever sees the receiver's
// code, never a GitHub credential.

package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"runtime"
	"time"

	"github.com/michaelruelas/boop-cli/internal/client"
	"github.com/michaelruelas/boop-cli/internal/config"
	"github.com/michaelruelas/boop-cli/internal/render"
	"github.com/michaelruelas/boop-cli/internal/session"
)

// loginTimeout bounds the whole flow: a human completing
// GitHub OAuth (possibly with 2FA) inside five minutes.
const loginTimeout = 5 * time.Minute

// cmdAuth dispatches `boop auth login|logout`.
func (c *cli) cmdAuth(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errUsage("boop auth: expected `login` or `logout` (see --help)")
	}
	switch args[0] {
	case "login":
		return c.cmdAuthLogin(ctx, args[1:])
	case "logout":
		return c.cmdAuthLogout(ctx, args[1:])
	case "-h", "--help", "help":
		printAuthUsage(c.stdout)
		return nil
	default:
		return errUsage(fmt.Sprintf("boop auth: unknown subcommand %q (expected login, logout)", args[0]))
	}
}

// cmdAuthLogout clears the local session and, best-effort,
// revokes the receiver-side jti (a dead session answers 400
// and the local clear is what matters).
func (c *cli) cmdAuthLogout(ctx context.Context, args []string) error {
	if len(args) != 0 {
		return errUsage("boop auth logout: takes no arguments")
	}
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	// Best-effort server-side revocation. Errors are
	// non-fatal: the local clear is the guarantee the user
	// asked for.
	if s, serr := session.Load(); serr == nil && s.JWT != "" {
		cli := client.New(cfg.APIURL, "")
		lctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		_ = cli.PostLogout(lctx, s.JWT)
		cancel()
	}
	if err := session.Clear(); err != nil {
		return err
	}
	if c.asJSON {
		return render.Render(c.stdout, map[string]string{"status": "logged out"}, true)
	}
	fmt.Fprintln(c.stdout, "logged out (session cleared)")
	return nil
}

// cmdAuthLogin runs the loopback flow for one tenant slug.
func (c *cli) cmdAuthLogin(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("auth login", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var noSwitch bool
	fs.BoolVar(&noSwitch, "no-switch", false, "do not make the tenant active after login")
	if err := fs.Parse(args); err != nil {
		return errUsage("boop auth login: " + err.Error())
	}
	rest := fs.Args()
	if len(rest) != 1 {
		return errUsage("boop auth login: expected exactly one tenant slug argument")
	}
	slug := rest[0]

	cfg, err := config.Load()
	if err != nil {
		return err
	}

	// 1. Loopback listener on an ephemeral port. The
	// listener serves exactly one redirect before it
	// shuts down.
	state, err := randomState()
	if err != nil {
		return fmt.Errorf("boop: mint csrf state: %w", err)
	}
	codeCh := make(chan string, 1)
	errCh := make(chan error, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /callback", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("state") != state {
			// A probe or a mangled redirect; the CLI
			// keeps waiting for the real one.
			http.Error(w, "state mismatch", http.StatusBadRequest)
			return
		}
		code := r.URL.Query().Get("code")
		if code == "" {
			http.Error(w, "missing code", http.StatusBadRequest)
			return
		}
		fmt.Fprint(w, "<html><body><h2>authorized</h2><p>Return to the terminal to continue.</p></body></html>\n")
		codeCh <- code
	})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("boop: loopback listener: %w", err)
	}
	defer ln.Close()
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() { errCh <- srv.Serve(ln) }()
	defer srv.Close()
	port := ln.Addr().(*net.TCPAddr).Port

	// 2. Open the receiver's login with the loopback
	// context. The receiver checks the CLI allow-list here,
	// so a revoked client fails before GitHub is involved.
	// browserOpener is the seam tests use to simulate the
	// browser: the production value shells out to the
	// platform launcher, the test override fetches the URL
	// directly (no real browser exists on CI).
	loginURL := fmt.Sprintf("%s/auth/tenant/%s/login?%s",
		cfg.APIURL, url.PathEscape(slug), url.Values{
			"cli":       {"1"},
			"client_id": {cfg.OAuthClientID},
			"state":     {state},
			"port":      {fmt.Sprintf("%d", port)},
		}.Encode())
	if c.asJSON {
		fmt.Fprintf(c.stdout, `{"login_url":%q}`+"\n", loginURL)
	} else {
		fmt.Fprintf(c.stdout, "opening %s\n", loginURL)
		fmt.Fprintf(c.stdout, "if the browser does not open, paste the URL above.\n")
	}
	_ = browserOpener(loginURL)

	// 3. Wait for the browser to hit the listener.
	ctx, cancel := context.WithTimeout(ctx, loginTimeout)
	defer cancel()
	var code string
	select {
	case code = <-codeCh:
	case err := <-errCh:
		return fmt.Errorf("boop: loopback server: %w", err)
	case <-ctx.Done():
		return fmt.Errorf("boop: login timed out after %s (no browser redirect)", loginTimeout)
	}

	// 4. Trade the code for a session.
	cli := client.New(cfg.APIURL, "")
	xctx, xcancel := context.WithTimeout(ctx, c.timeout)
	defer xcancel()
	payload, err := cli.CLIExchange(xctx, slug, code, state)
	if err != nil {
		return err
	}

	// 5. Persist + switch.
	s := &session.Session{
		JWT:       payload.SessionJwt,
		TenantID:  payload.TenantId,
		Role:      string(payload.Role),
		IssuedAt:  time.Now().UTC().Format(time.RFC3339),
		ExpiresAt: payload.ExpiresAt.Format(time.RFC3339),
	}
	if err := session.Save(s); err != nil {
		return err
	}
	if !noSwitch {
		cfg.TenantID = payload.TenantId
		cfg.TenantRole = string(payload.Role)
		if err := updateConfigTenant(cfg); err != nil {
			return err
		}
	}
	return render.Render(c.stdout, map[string]string{
		"tenant":    payload.TenantId,
		"role":      string(payload.Role),
		"expires":   payload.ExpiresAt.Format(time.RFC3339),
		"switched":  fmt.Sprintf("%t", !noSwitch),
		"session":   mustSessionPath(),
	}, c.asJSON)
}

// updateConfigTenant writes only the tenant fields back to
// the config file, preserving the rest of the file's
// contents (the D1 schema's load-modify-save).
func updateConfigTenant(cfg config.FileConfig) error {
	return config.Write(cfg)
}

// randomState mints the CLI's CSRF state.
func randomState() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// browserOpener is the openBrowser seam (test hook).
var browserOpener = openBrowser

// openBrowser opens the URL in the default browser. Errors
// are swallowed — the printed URL is the fallback path, and
// a headless agent copies it anyway.
func openBrowser(target string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("open", target).Start()
	case "linux":
		return exec.Command("xdg-open", target).Start()
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", target).Start()
	default:
		return fmt.Errorf("no browser launcher for %s", runtime.GOOS)
	}
}

func mustSessionPath() string {
	p, err := session.DefaultFile()
	if err != nil {
		return "(unknown)"
	}
	return p
}

func printAuthUsage(w io.Writer) {
	fmt.Fprint(w, `boop auth — login/logout against the receiver

Usage:
  boop auth login <tenant-slug> [--no-switch]
  boop auth logout

"auth login" starts the loopback OAuth flow: a browser opens,
you approve the tenant's GitHub App, and the CLI stores the
session (~/.config/boop/session.json, mode 0600). The session
expires in 24h; the CLI refreshes it on use.
`)
}
