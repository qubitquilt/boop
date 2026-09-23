// Package session holds the boop CLI's per-user session
// (BOOP-289c): the session JWT the receiver minted during
// the loopback OAuth flow, plus the tenant context the CLI
// acts in.
//
// Storage is a JSON file at session_file (default
// ~/.config/boop/session.json) written with mode 0600 — the
// JWT is a bearer credential for the whole tenant surface,
// so the file must not be world-readable. Setting
// BOOP_USE_KEYCHAIN=1 opts into the platform secret store
// (macOS `security`, Linux `secret-tool` via D-Bus); a
// failure there falls back to the file so a headless box or
// a missing keyring daemon never blocks a login.
//
// The session is short-lived (24h, matching the receiver
// cookie); the CLI refreshes on use through
// POST /auth/tenant/<slug>/refresh (BOOP-289j) rather than
// re-running the OAuth dance.
package session

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// Session is the on-disk (or keychain) shape.
type Session struct {
	// JWT is the boop_session value — the same string a
	// browser would carry in the cookie.
	JWT       string `json:"cookie_value"`
	CSRF      string `json:"csrf,omitempty"`
	TenantID  string `json:"tenant_id"`
	UserID    int64  `json:"user_id,omitempty"`
	Role      string `json:"role"`
	IssuedAt  string `json:"issued_at"`
	ExpiresAt string `json:"expires_at"`
}

// Expired reports whether the session's expires_at has
// passed. Unparseable or missing expiry counts as expired —
// the CLI fails closed rather than sending a possibly-dead
// token.
func (s *Session) Expired() bool {
	if s.ExpiresAt == "" {
		return true
	}
	exp, err := time.Parse(time.RFC3339, s.ExpiresAt)
	if err != nil {
		return true
	}
	return !time.Now().Before(exp)
}

// keychainService is the secret-store service name the
// keychain path stores under.
const keychainService = "boop-cli-session"

// DefaultFile mirrors the config file's XDG handling: the
// session lives next to config.json unless
// BOOP_SESSION_FILE overrides it (tests + agents set it per
// invocation).
func DefaultFile() (string, error) {
	if v := os.Getenv("BOOP_SESSION_FILE"); v != "" {
		return v, nil
	}
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(xdg, "boop", "session.json"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("session: resolve home dir: %w", err)
	}
	return filepath.Join(home, ".config", "boop", "session.json"), nil
}

// Load reads the session. Priority: keychain (when opted
// in), then the file. A missing session is
// ErrNoSession — callers turn that into the
// "run `boop auth login`" usage line.
func Load() (*Session, error) {
	if keychainEnabled() {
		if raw, err := keychainGet(); err == nil && raw != "" {
			var s Session
			if err := json.Unmarshal([]byte(raw), &s); err == nil {
				return &s, nil
			}
			// A malformed keychain entry falls through to
			// the file; the next Save overwrites it.
		}
	}
	path, err := DefaultFile()
	if err != nil {
		return nil, err
	}
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNoSession
	}
	if err != nil {
		return nil, fmt.Errorf("session: read %s: %w", path, err)
	}
	var s Session
	if err := json.Unmarshal(b, &s); err != nil {
		return nil, fmt.Errorf("session: parse %s: %w", path, err)
	}
	return &s, nil
}

// ErrNoSession means no stored session exists anywhere.
var ErrNoSession = errors.New("session: not logged in (run `boop auth login <tenant>`)")

// Save persists the session, keychain first when opted in.
// The file is always written too — it is the fallback when
// the keychain is unavailable, and `boop tenant logout`
// deletes it unconditionally.
func Save(s *Session) error {
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return fmt.Errorf("session: marshal: %w", err)
	}
	if keychainEnabled() {
		if kerr := keychainSet(string(b)); kerr == nil {
			return nil
		}
		// Fall through to the file on any keychain
		// failure (no daemon, wrong toolchain, sandbox).
	}
	path, err := DefaultFile()
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return fmt.Errorf("session: mkdir %s: %w", filepath.Dir(path), err)
	}
	// Mode 0600 before the first write so the secret never
	// briefly exists world-readable.
	if err := os.WriteFile(path, b, 0o600); err != nil {
		return fmt.Errorf("session: write %s: %w", path, err)
	}
	return nil
}

// Clear removes the session from both stores. A missing
// file is not an error — clearing an already-cleared
// session is the common logout shape.
func Clear() error {
	if keychainEnabled() {
		_ = keychainDelete()
	}
	path, err := DefaultFile()
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("session: remove %s: %w", path, err)
	}
	return nil
}

func keychainEnabled() bool {
	return os.Getenv("BOOP_USE_KEYCHAIN") == "1"
}

// keychainGet shells out to the platform secret tool. The
// subprocess approach keeps the module dependency-free (a
// cgo keyring binding would drag every cross-build through
// Xcode/D-Bus headers for an opt-in path).
func keychainGet() (string, error) {
	switch runtime.GOOS {
	case "darwin":
		out, err := exec.Command("security", "find-generic-password",
			"-s", keychainService, "-w").Output()
		if err != nil {
			return "", err
		}
		return strings.TrimSpace(string(out)), nil
	case "linux":
		out, err := exec.Command("secret-tool", "lookup", "service", keychainService).Output()
		if err != nil {
			return "", err
		}
		return strings.TrimSpace(string(out)), nil
	default:
		return "", fmt.Errorf("session: no keychain integration for %s", runtime.GOOS)
	}
}

func keychainSet(v string) error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("security", "add-generic-password",
			"-s", keychainService, "-a", "boop-cli",
			"-w", v, "-U").Run()
	case "linux":
		// secret-tool reads the secret payload from stdin.
		cmd := exec.Command("secret-tool", "store",
			"--label=boop CLI session", "service", keychainService)
		cmd.Stdin = strings.NewReader(v)
		return cmd.Run()
	default:
		return fmt.Errorf("session: no keychain integration for %s", runtime.GOOS)
	}
}

func keychainDelete() error {
	switch runtime.GOOS {
	case "darwin":
		return exec.Command("security", "delete-generic-password",
			"-s", keychainService).Run()
	case "linux":
		return exec.Command("secret-tool", "clear", "service", keychainService).Run()
	default:
		return fmt.Errorf("session: no keychain integration for %s", runtime.GOOS)
	}
}
