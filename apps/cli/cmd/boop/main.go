// Command boop is the CLI for inspecting and managing the boop
// receiver. It is intended for two audiences:
//
//   - AI agents (the primary use case): machine-parseable output via
//     `--json`, env-var configuration, no interactive prompts.
//   - Humans doing ad-hoc investigation: human-readable tables by
//     default, with `--json` as an escape hatch for piping to jq.
//
// Usage:
//
//	boop reviews                       list active/recent/failed reviews
//	boop health                        check the receiver is up
//	boop installations                 list GitHub App installations
//	boop runs list [flags]             list runs (filterable)
//	boop runs get <run-id>             show a single run + telemetry
//	boop runs rerun <run-id> --reason  re-run a terminal run
//	boop runs prompt <run-id>          a review's findings as an agent fix-prompt (BOOP-481)
//	boop stats [flags]                 dashboard aggregations
//	boop config show                   show resolved config
//	boop config path                   show the config file path
//	boop config write --runner-token   write config.json
//	boop rules check <file>            show the per-language rule for a file
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/michaelruelas/boop-cli/internal/client"
	"github.com/michaelruelas/boop-cli/internal/config"
	"github.com/michaelruelas/boop-cli/internal/render"
	"github.com/michaelruelas/boop-cli/internal/session"
)

// version is set at build time via -ldflags.
var version = "dev"

// shortVersion extracts the commit SHA from a version string like
// "v0.1.0-141-gdbeb110-dirty" and returns just "gdbeb110". Falls
// back to the whole string when no SHA pattern is found.
func shortVersion(v string) string {
	// Pattern: "v0.1.0-141-gdbeb110-dirty" → "gdbeb110"
	// Pattern: "dev-a9f57d9" (CI main builds) → "a9f57d9"
	if strings.HasPrefix(v, "dev-") {
		if s := v[len("dev-"):]; s != "" {
			return s
		}
	}
	if i := strings.LastIndex(v, "-g"); i >= 0 {
		s := v[i+1:]
		if j := strings.Index(s, "-"); j >= 0 {
			s = s[:j]
		}
		if s != "" {
			return s
		}
	}
	return v
}

// cli is the top-level command. All subcommands register as methods
// on it so they share the --json flag, the http client, and the
// context timeout.
type cli struct {
	stdout, stderr io.Writer
	args           []string
	asJSON         bool
	timeout        time.Duration
}

func main() {
	c := &cli{stdout: os.Stdout, stderr: os.Stderr}
	if err := runMain(c, os.Args[1:]); err != nil {
		// runMain already printed the error to c.stderr.
		os.Exit(1)
	}
}

// runMain is the testable entry point. It parses flags, dispatches the
// subcommand, and returns an error on failure. The caller supplies the
// raw args (os.Args[1:]) so tests can inject synthetic values without
// touching the global os.Args.
func runMain(c *cli, raw []string) error {
	// Pre-scan for --json and --version so they work in any
	// position (e.g. `boop runs --json list`). Flag.Parse stops
	// at the first non-flag arg, so --json after a subcommand
	// would be invisible to the global flag set. We use a
	// separate var for the pre-scan to avoid flag registration
	// overwriting c.asJSON with the default value (false).
	filtered := make([]string, 0, len(raw))
	jsonSeen := false
	versionSeen := false
	for _, a := range raw {
		switch a {
		case "--json":
			jsonSeen = true
		case "--version":
			versionSeen = true
		default:
			filtered = append(filtered, a)
		}
	}

	fs := flag.NewFlagSet("boop", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.DurationVar(&c.timeout, "timeout", 30*time.Second, "request timeout")
	shortFlag := fs.Bool("short", false, "print short version (SHA only)")
	helpFlag := fs.Bool("help", false, "print usage and exit")
	fs.Parse(filtered)

	// Apply pre-scan results after Parse so they don't get
	// clobbered by flag registration defaults.
	c.asJSON = jsonSeen
	if versionSeen {
		if *shortFlag {
			fmt.Fprintln(c.stdout, shortVersion(version))
		} else {
			fmt.Fprintln(c.stdout, version)
		}
		return nil
	}
	if *helpFlag || isHelpArg(filtered) {
		printUsage(c.stdout)
		return nil
	}
	c.args = fs.Args()
	ctx := context.Background()
	if err := c.run(ctx); err != nil {
		printErr(c.stderr, err, c.asJSON)
		return err
	}
	return nil
}

// isHelpArg reports whether the (already-stripped-of-flags) args
// begin with a help-style token. This is the fallback when flag.Parse
// hasn't consumed -h (e.g. when the user wrote `boop help review`).
func isHelpArg(args []string) bool {
	return len(args) > 0 && (args[0] == "-h" || args[0] == "--help" || args[0] == "help")
}

// run dispatches to the subcommand. Each subcommand is a method so
// the --json/timeout flags are already parsed. Unknown subcommands
// print usage.
func (c *cli) run(ctx context.Context) error {
	if len(c.args) == 0 {
		return errUsage("boop: no command given (try --help)")
	}
	cmd := c.args[0]
	rest := c.args[1:]
	switch cmd {
	case "auth":
		return c.cmdAuth(ctx, rest)
	case "tenant":
		return c.cmdTenant(ctx, rest)
	case "reviews":
		return c.cmdReviews(ctx, rest)
	case "health":
		return c.cmdHealth(ctx, rest)
	case "installations":
		return c.cmdInstallations(ctx, rest)
	case "runs":
		return c.cmdRuns(ctx, rest)
	case "prs":
		return c.cmdPRs(ctx, rest)
	case "feedback":
		return c.cmdFeedback(ctx, rest)
	case "stats":
		return c.cmdStats(ctx, rest)
	case "config":
		return c.cmdConfig(ctx, rest)
	case "retros":
		return c.cmdRetros(ctx, rest)
	case "rules":
		return c.cmdRules(ctx, rest)
	case "-h", "--help", "help":
		printUsage(c.stdout)
		return nil
	default:
		return errUsage(fmt.Sprintf("boop: unknown command %q (try --help)", cmd))
	}
}

// clientFor builds an api.Client from the resolved config. The
// receiver token is optional — only POST endpoints require it, and
// those check at request time.
func (c *cli) client() (*client.Client, error) {
	cfg, err := config.Load()
	if err != nil {
		return nil, err
	}
	cli := client.New(cfg.APIURL)
	// Mark the rerun POST endpoint as idempotent so transient 5xx
	// errors are retried automatically.
	cli = cli.WithIdempotentPOST("/api/runs/")
	return cli, nil
}

// --- health ---

func (c *cli) cmdHealth(ctx context.Context, args []string) error {
	if len(args) != 0 {
		return errUsage("boop health: takes no arguments")
	}
	cli, err := c.client()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	h, err := cli.Health(ctx)
	if err != nil {
		return err
	}
	return render.Render(c.stdout, h, c.asJSON)
}

// --- reviews ---

func (c *cli) cmdReviews(ctx context.Context, args []string) error {
	if len(args) != 0 {
		return errUsage("boop reviews: takes no arguments")
	}
	// BOOP-144: gated on the platform-admin middlewares.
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
	r, err := cli.ListReviews(ctx)
	if err != nil {
		if apiErr, ok := err.(*client.ErrAPI); ok && apiErr.StatusCode == 403 {
			return fmt.Errorf("boop: platform admin required (this session cannot read reviews)")
		}
		return err
	}
	return render.Render(c.stdout, r, c.asJSON)
}

// --- installations ---

func (c *cli) cmdInstallations(ctx context.Context, args []string) error {
	if len(args) != 0 {
		return errUsage("boop installations: takes no arguments")
	}
	// BOOP-144: gated on the platform-admin middlewares.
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
	r, err := cli.ListInstallations(ctx)
	if err != nil {
		if apiErr, ok := err.(*client.ErrAPI); ok && apiErr.StatusCode == 403 {
			return fmt.Errorf("boop: platform admin required (this session cannot read installations)")
		}
		return err
	}
	return render.Render(c.stdout, r, c.asJSON)
}

// --- runs ---

func (c *cli) cmdRuns(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errUsage("boop runs: expected `list`, `get`, `rerun`, or `prompt` (see `boop runs --help`)")
	}
	switch args[0] {
	case "list":
		return c.cmdRunsList(ctx, args[1:])
	case "get":
		return c.cmdRunsGet(ctx, args[1:])
	case "rerun":
		return c.cmdRunsRerun(ctx, args[1:])
	case "prompt":
		return c.cmdRunsPrompt(ctx, args[1:])
	case "-h", "--help", "help":
		printRunsUsage(c.stdout)
		return nil
	default:
		return errUsage(fmt.Sprintf("boop runs: unknown subcommand %q (expected list, get, rerun, prompt)", args[0]))
	}
}

// cmdRunsList is tenant-scoped since BOOP-46: it proxies
// GET /api/tenants/<id>/runs (the same surface the runs
// page uses). The legacy /api/runs proxy retired with the
// dashboard (BOOP-45); rerun keeps the legacy POST path
// through the 289e deprecation window.
func (c *cli) cmdRunsList(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("runs list", flag.ContinueOnError)
	// We capture errors into a discard to avoid flag.FlagSet
	// printing its own usage text on -h; the errUsage handler
	// below prints our usage instead.
	fs.SetOutput(io.Discard)
	var (
		o        client.TenantRunOpts
		mine     bool
		trigBy   bool
		limit    int
		from, to string
	)
	fs.StringVar(&o.Owner, "owner", "", "filter by owner (exact match)")
	fs.StringVar(&o.Repo, "repo", "", "filter by repo (exact match)")
	fs.StringVar(&o.Status, "status", "", "filter by status (pending/running/succeeded/failed)")
	fs.BoolVar(&mine, "mine", false, "only runs triggered by the logged-in user")
	fs.BoolVar(&trigBy, "triggered-by", false, "alias of --mine (spec's query param name)")
	fs.StringVar(&o.Cursor, "cursor", "", "paginated cursor from a previous --next")
	fs.IntVar(&limit, "limit", 0, "page size (1..200, default 50)")
	fs.StringVar(&from, "from", "", "inclusive lower bound (RFC3339)")
	fs.StringVar(&to, "to", "", "inclusive upper bound (RFC3339)")
	if err := fs.Parse(args); err != nil {
		return errUsage("boop runs list: " + err.Error())
	}
	if err := validateRFC3339("from", from); err != nil {
		return err
	}
	if err := validateRFC3339("to", to); err != nil {
		return err
	}
	o.From, o.To = from, to
	o.Mine = mine
	o.TriggeredBy = trigBy
	o.Limit = limit

	sc, err := c.loadSessionContext()
	if err != nil {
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
	resp, err := cli.ListTenantRuns(ctx, tenant, o)
	if err != nil {
		return err
	}
	return render.Render(c.stdout, resp, c.asJSON)
}

// validateRFC3339 checks an optional RFC3339 flag value. The
// tenant surface's opts carry the raw strings (the spec's
// query params are strings); the receiver 400s on unparseable
// values, but catching it here saves the round trip.
func validateRFC3339(label, s string) error {
	if s == "" {
		return nil
	}
	if _, err := time.Parse(time.RFC3339, s); err != nil {
		return fmt.Errorf("boop: --%s: parse %q: expected RFC3339 (e.g. 2006-01-02T15:04:05Z): %w", label, s, err)
	}
	return nil
}

// parseTime parses an RFC3339 string into the target, skipping when
// the string is empty. Returns a user-facing error on parse failure.
func parseTime(label, s string, dst *time.Time) error {
	if s == "" {
		return nil
	}
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		return fmt.Errorf("boop: --%s: parse %q: expected RFC3339 (e.g. 2006-01-02T15:04:05Z): %w", label, s, err)
	}
	*dst = t
	return nil
}

// cmdRunsGet shows one run through the tenant surface
// (GET /api/tenants/<id>/runs/<runID>, BOOP-38 shape).
func (c *cli) cmdRunsGet(ctx context.Context, args []string) error {
	if len(args) != 1 {
		return errUsage("boop runs get: expected exactly one run-id argument")
	}
	runID := args[0]
	sc, err := c.loadSessionContext()
	if err != nil {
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
	resp, err := cli.GetTenantRun(ctx, tenant, runID)
	if err != nil {
		if apiErr, ok := err.(*client.ErrAPI); ok && apiErr.StatusCode == 404 {
			if c.asJSON {
				return err
			}
			return fmt.Errorf("boop: run %q not found on tenant %q (check the id; runs are GC'd after retention)", runID, tenant)
		}
		return err
	}
	return render.Render(c.stdout, resp, c.asJSON)
}

// splitPositional lifts an optional leading positional argument out
// of a subcommand's args. flag.Parse stops at the first non-flag
// argument, so `cmd <arg> --flag v` would leave the flag unparsed and
// `cmd --flag v <arg>` would leave the positional buried; lifting the
// leading positional out first lets both orders parse the same way —
// the audience here is agents, which type flags in either order.
func splitPositional(args []string) (head, rest []string) {
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		return args[:1], args[1:]
	}
	return nil, args
}

// cmdRunsPrompt fetches the run-scope agent fix prompt
// (GET /api/tenants/<id>/runs/<runID>/fix-prompt, BOOP-481) and
// writes the prompt text — and nothing else — to stdout, so an agent
// can pipe or capture it. --json prints the full response envelope
// (findings, counts, filter echo) instead.
func (c *cli) cmdRunsPrompt(ctx context.Context, args []string) error {
	head, rest := splitPositional(args)
	fs := flag.NewFlagSet("runs prompt", flag.ContinueOnError)
	// Errors land in a discard; errUsage prints our usage instead.
	fs.SetOutput(io.Discard)
	var include string
	fs.StringVar(&include, "include", "", "actionable|posted|all (default actionable)")
	if err := fs.Parse(rest); err != nil {
		return errUsage("boop runs prompt: " + err.Error())
	}
	positionals := append(append([]string{}, head...), fs.Args()...)
	if len(positionals) != 1 {
		return errUsage("boop runs prompt: expected exactly one <run-id> argument")
	}
	runID := positionals[0]
	switch include {
	case "", "actionable", "posted", "all":
	default:
		return errUsage("boop runs prompt: --include must be one of: actionable, posted, all")
	}

	sc, err := c.loadSessionContext()
	if err != nil {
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
	resp, err := cli.GetTenantRunFixPrompt(ctx, tenant, runID, include)
	if err != nil {
		if apiErr, ok := err.(*client.ErrAPI); ok && apiErr.StatusCode == 404 && !c.asJSON {
			return fmt.Errorf("boop: run %q not found on tenant %q (check the id; runs are GC'd after retention)", runID, tenant)
		}
		return err
	}
	if c.asJSON {
		return render.Render(c.stdout, resp, true)
	}
	// Prompt text only: the agent pipes or captures stdout.
	_, err = fmt.Fprint(c.stdout, resp.Prompt)
	return err
}

func (c *cli) cmdRunsRerun(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errUsage("boop runs rerun: expected <run-id> (see --help)")
	}
	runID := args[0]
	rest := args[1:]

	fs := flag.NewFlagSet("runs rerun", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var reason string
	var yes bool
	fs.StringVar(&reason, "reason", "", "required: why you're re-running (free text, for the audit log)")
	fs.BoolVar(&yes, "yes", false, "skip the preview and confirm directly")
	if err := fs.Parse(rest); err != nil {
		return errUsage("boop runs rerun: " + err.Error())
	}
	if reason == "" {
		return errUsage("boop runs rerun: --reason is required")
	}

	// BOOP-144: rerun is a platform-admin session command —
	// the receiver gates both rerun URLs on
	// RequireSession(RequirePlatformAdmin), and the legacy
	// RUNNER_TOKEN path is gone. A 403 says what the caller
	// needs: platform admin required.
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

	if !yes {
		// Show the preview, then require explicit confirmation.
		preview, err := cli.RerunPreview(ctx, runID)
		if err != nil {
			if apiErr, ok := err.(*client.ErrAPI); ok {
				switch apiErr.StatusCode {
				case 403:
					return fmt.Errorf("boop: platform admin required (this session cannot re-run runs)")
				case 404:
					return fmt.Errorf("boop: run %q not found", runID)
				}
			}
			return err
		}
		if err := render.Render(c.stdout, preview, c.asJSON); err != nil {
			return err
		}
		fmt.Fprintln(c.stdout, "\nto confirm, re-run with --yes and a --reason:")
		fmt.Fprintf(c.stdout, "  boop runs rerun %s --reason %q --yes\n", runID, reason)
		return nil
	}

	resp, err := cli.Rerun(ctx, runID, reason)
	if err != nil {
		if apiErr, ok := err.(*client.ErrAPI); ok {
			switch apiErr.StatusCode {
			case 403:
				return fmt.Errorf("boop: platform admin required (this session cannot re-run runs)")
			case 404:
				return fmt.Errorf("boop: run %q not found", runID)
			case 409:
				return fmt.Errorf("boop: run %q is not in a terminal state (cannot re-run an in-flight review)", runID)
			case 400:
				return fmt.Errorf("boop: %s", apiErr.Body)
			}
		}
		return err
	}
	return render.Render(c.stdout, resp, c.asJSON)
}

// --- stats ---

func (c *cli) cmdStats(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("stats", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	o := client.StatsOpts{}
	var from, to, bucket string
	fs.StringVar(&from, "from", "", "inclusive lower bound (RFC3339, default 30d ago)")
	fs.StringVar(&to, "to", "", "inclusive upper bound (RFC3339, default now)")
	fs.StringVar(&bucket, "bucket", "day", "time bucket: hour|day|week")
	if err := fs.Parse(args); err != nil {
		return errUsage("boop stats: " + err.Error())
	}
	if err := parseTime("from", from, &o.From); err != nil {
		return err
	}
	if err := parseTime("to", to, &o.To); err != nil {
		return err
	}
	o.Bucket = bucket

	// BOOP-144: stats is a platform-admin session command —
	// the legacy ungated GET is gated now.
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
	r, err := cli.Stats(ctx, o)
	if err != nil {
		if apiErr, ok := err.(*client.ErrAPI); ok && apiErr.StatusCode == 403 {
			return fmt.Errorf("boop: platform admin required (this session cannot read platform stats)")
		}
		return err
	}
	return render.Render(c.stdout, r, c.asJSON)
}

// --- config ---

func (c *cli) cmdConfig(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errUsage("boop config: expected `show`, `path`, or `set` (see --help)")
	}
	switch args[0] {
	case "show":
		return c.cmdConfigShow(ctx, args[1:])
	case "path":
		return c.cmdConfigPath(ctx, args[1:])
	case "set":
		return c.cmdConfigSet(ctx, args[1:])
	case "-h", "--help", "help":
		printConfigUsage(c.stdout)
		return nil
	default:
		return errUsage(fmt.Sprintf("boop config: unknown subcommand %q (expected show, path, set)", args[0]))
	}
}

func (c *cli) cmdConfigShow(ctx context.Context, args []string) error {
	if len(args) != 0 {
		return errUsage("boop config show: takes no arguments")
	}
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	path, _ := config.Path()
	sessState := "(none)"
	if s, serr := session.Load(); serr == nil {
		if s.Expired() {
			sessState = "expired"
		} else {
			sessState = "present (" + s.ExpiresAt + ")"
		}
	}
	fmt.Fprintf(c.stdout, "config file:      %s\n", path)
	fmt.Fprintf(c.stdout, "api_url:          %s\n", cfg.APIURL)
	fmt.Fprintf(c.stdout, "session file:     %s\n", mustSessionPath())
	fmt.Fprintf(c.stdout, "session:          %s\n", sessState)
	fmt.Fprintf(c.stdout, "tenant_id:        %s\n", orNone(cfg.TenantID))
	fmt.Fprintf(c.stdout, "tenant_role:      %s\n", orNone(cfg.TenantRole))
	fmt.Fprintf(c.stdout, "oauth_client_id:  %s\n", cfg.OAuthClientID)
	// BOOP-144: the runner-token line is gone — the CLI no
	// longer has a runner-token field to show.
	return nil
}

func (c *cli) cmdConfigPath(ctx context.Context, args []string) error {
	if len(args) != 0 {
		return errUsage("boop config path: takes no arguments")
	}
	path, err := config.Path()
	if err != nil {
		return err
	}
	fmt.Fprintln(c.stdout, path)
	return nil
}

func (c *cli) cmdConfigSet(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("config set", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var (
		apiURL   string
		sessionF string
		clientID string
	)
	fs.StringVar(&apiURL, "api-url", "", "receiver base URL")
	fs.StringVar(&sessionF, "session-file", "", "path to the session JSON file")
	fs.StringVar(&clientID, "oauth-client-id", "", "the CLI's public OAuth client id (default boop-cli)")
	if err := fs.Parse(args); err != nil {
		return errUsage("boop config set: " + err.Error())
	}
	if fs.NArg() > 0 {
		return errUsage("boop config set: unexpected arguments (flags only)")
	}
	if apiURL == "" && sessionF == "" && clientID == "" {
		return errUsage("boop config set: nothing to set (try --api-url, --session-file, --oauth-client-id)")
	}
	if apiURL != "" {
		u, err := url.Parse(apiURL)
		if err != nil || u.Scheme == "" || u.Host == "" {
			return errUsage(fmt.Sprintf("boop config set: --api-url: invalid URL %q", apiURL))
		}
	}
	cfg, err := config.Load()
	if err != nil {
		return err
	}
	if apiURL != "" {
		cfg.APIURL = apiURL
	}
	if sessionF != "" {
		cfg.SessionFile = sessionF
	}
	if clientID != "" {
		cfg.OAuthClientID = clientID
	}
	if err := config.Write(cfg); err != nil {
		return err
	}
	fmt.Fprintf(c.stdout, "wrote %s\n", mustConfigPath())
	return nil
}

func orNone(s string) string {
	if s == "" {
		return "(unset)"
	}
	return s
}

func mustConfigPath() string {
	p, _ := config.Path()
	return p
}

func mask(s string) string {
	if s == "" {
		return "(empty)"
	}
	return strings.Repeat("•", len(s))
}

// --- usage / errors ---

type usageError struct{ msg string }

func errUsage(msg string) error { return &usageError{msg: msg} }

func (e *usageError) Error() string { return e.msg }

// printErr renders an error to stderr. Flag/usage errors print the
// short usage hint; API errors print the receiver's body verbatim.
// When asJSON is true the error is wrapped in a JSON envelope so
// agents can parse errors structurally instead of grepping text.
func printErr(w io.Writer, err error, asJSON bool) {
	if asJSON {
		body := err.Error()
		status := 0
		if ae, ok := err.(*client.ErrAPI); ok {
			status = ae.StatusCode
		}
		b, _ := json.Marshal(map[string]any{
			"error": map[string]any{
				"status": status,
				"body":   body,
			},
		})
		fmt.Fprintln(w, string(b))
		return
	}
	if ue, ok := err.(*usageError); ok {
		fmt.Fprintln(w, ue.msg)
		fmt.Fprintln(w, "run `boop --help` for usage")
		return
	}
	fmt.Fprintln(w, err)
}

func printUsage(w io.Writer) {
	io.WriteString(w, `boop — BoopPr receiver CLI

Usage:
  boop <command> [flags]

Commands:
  auth login      Log in to a tenant via the browser (loopback OAuth; BOOP-46)
  auth logout     Clear the local session
  tenant list     Show the logged-in user's memberships
  tenant use      Make a tenant active (boop tenant use <slug>)
  tenant show     Active tenant, role, session expiry
  tenant config set  Admin only: merge-patch one tenant config field
  reviews         List active/recent/failed review Jobs (K8s snapshot; legacy)
  health          Check the receiver is up
  installations   List GitHub App installations (legacy)
  runs list       List the active tenant's runs (--repo --status --mine --from --to --limit --cursor)
  runs get        Show a single run by id (+ telemetry)
  runs rerun      Re-run a terminal run (legacy token path; deprecated)
  prs list        The active tenant's tracked PRs
  prs review      Trigger a review for <owner>/<repo>#<number>
  feedback post   Record review feedback on a run
  stats           Platform aggregations (legacy)
  config show     Show resolved config
  config path     Print the config file path
  config set      Write config fields (--api-url --session-file --oauth-client-id)
  retros list     Platform retrospective read (admin)
  rules check     Show the per-language rule that wins a file (local; no API)

Flags (global):
  --json          Output raw JSON instead of human tables
  --timeout       Request timeout (default 30s)
  --version       Print version and exit
`)
}

func printRunsUsage(w io.Writer) {
	io.WriteString(w, `boop runs — subcommand required

Usage:
  boop runs list [flags]
  boop runs get <run-id>
  boop runs rerun <run-id> --reason <text> [--yes]
  boop runs prompt <run-id> [--include actionable|posted|all]

Flags for "runs list" (tenant-scoped; requires a session — see "boop auth login"):
  --owner       Filter by owner (exact match)
  --repo        Filter by repo (exact match)
  --status      Filter by status (pending|running|succeeded|failed)
  --mine        Only runs triggered by the logged-in user
  --triggered-by  Alias of --mine (the spec's query param name)
  --from        Inclusive lower bound (RFC3339)
  --to          Inclusive upper bound (RFC3339)
  --cursor      Paginated cursor from a previous --next
  --limit       Page size (1..200, default 50)

Flags for "runs rerun":
  --reason   Required. Why you're re-running (audit log).
  --yes      Skip the preview and confirm directly.

"runs prompt" (BOOP-481): one review's findings rendered as the
instructional prompt a coding agent works from. Default prints the
prompt text only (pipe or capture it); --json prints the full
response envelope (findings, counts, filter echo). Default filter
is actionable: the findings that survived the kill filter and the
validator, posted or not.
`)
}

func printConfigUsage(w io.Writer) {
	io.WriteString(w, `boop config — subcommands: show, path, set

Usage:
  boop config show
  boop config path
  boop config set [--api-url URL] [--session-file PATH] [--oauth-client-id ID]

Authentication lives in the session, not the config: run
"boop auth login <tenant>". The legacy --runner-token flag
is retired from the write surface (BOOP-46).
`)
}
