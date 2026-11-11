// Tenant-scoped data commands (BOOP-46): `boop runs
// list|get` against /api/tenants/<id>/runs, `boop prs`,
// and `boop feedback`.

package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"unicode"

	"github.com/michaelruelas/boop-cli/internal/api"
	"github.com/michaelruelas/boop-cli/internal/client"
	"github.com/michaelruelas/boop-cli/internal/render"
)

// --- prs (289g) ---

func (c *cli) cmdPRs(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errUsage("boop prs: expected `list`, `review`, or `prompt` (see --help)")
	}
	switch args[0] {
	case "list":
		return c.cmdPRsList(ctx, args[1:])
	case "review":
		return c.cmdPRsReview(ctx, args[1:])
	case "prompt":
		return c.cmdPRsPrompt(ctx, args[1:])
	case "-h", "--help", "help":
		printPRsUsage(c.stdout)
		return nil
	default:
		return errUsage(fmt.Sprintf("boop prs: unknown subcommand %q (expected list, review, prompt)", args[0]))
	}
}

func (c *cli) cmdPRsList(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("prs list", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var (
		repo   string
		status string
		limit  int
	)
	fs.StringVar(&repo, "repo", "", "filter by repo (exact match)")
	fs.StringVar(&status, "status", "", "filter by review status (none|running|succeeded|failed)")
	fs.IntVar(&limit, "limit", 0, "page size (1..200, default 50)")
	if err := fs.Parse(args); err != nil {
		return errUsage("boop prs list: " + err.Error())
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
	resp, err := cli.ListTenantPRs(ctx, tenant, client.TenantPROpts{Repo: repo, Status: status, Limit: limit})
	if err != nil {
		return err
	}
	return render.Render(c.stdout, resp, c.asJSON)
}

// cmdPRsReview triggers the on-demand review for
// <owner>/<repo>#<N> and reports the new run id.
func (c *cli) cmdPRsReview(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("prs review", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	if err := fs.Parse(args); err != nil {
		return errUsage("boop prs review: " + err.Error())
	}
	rest := fs.Args()
	if len(rest) != 1 {
		return errUsage(`boop prs review: expected <owner>/<repo>#<number> (e.g. qubitquilt/boop#191)`)
	}
	owner, repo, number, err := parsePRRef(rest[0])
	if err != nil {
		return errUsage("boop prs review: " + err.Error())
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
	resp, err := cli.TriggerReview(ctx, tenant, owner, repo, number)
	if err != nil {
		if apiErr, ok := err.(*client.ErrAPI); ok {
			switch apiErr.StatusCode {
			case http.StatusTooManyRequests:
				return fmt.Errorf("boop: rate limited (10 reviews/hour/tenant cap): %s", apiErr.Body)
			case http.StatusConflict:
				return fmt.Errorf("boop: a run for this head SHA already exists (duplicate submission): %s", apiErr.Body)
			}
		}
		return err
	}
	if c.asJSON {
		return render.Render(c.stdout, resp, true)
	}
	fmt.Fprintf(c.stdout, "run accepted: %s (status %s)\n", orNone3(deref(resp.RunId)), orNone3(deref(resp.Status)))
	fmt.Fprintf(c.stdout, "follow up with: boop runs get %s\n", orNone3(deref(resp.RunId)))
	return nil
}

// cmdPRsPrompt fetches the PR-scope agent fix prompt
// (GET /api/tenants/<id>/prs/<owner>/<repo>/<number>/fix-prompt,
// BOOP-481) and writes the prompt text — and nothing else — to
// stdout, so an agent can pipe or capture it. --json prints the full
// response envelope instead.
func (c *cli) cmdPRsPrompt(ctx context.Context, args []string) error {
	head, rest := splitPositional(args)
	fs := flag.NewFlagSet("prs prompt", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var state, severity string
	fs.StringVar(&state, "state", "", "open|resolved|not-verifiable|all (default open)")
	fs.StringVar(&severity, "severity", "", "comma-separated subset of blocking,follow-up,optional,info (default all)")
	if err := fs.Parse(rest); err != nil {
		return errUsage("boop prs prompt: " + err.Error())
	}
	positionals := append(append([]string{}, head...), fs.Args()...)
	if len(positionals) != 1 {
		return errUsage(`boop prs prompt: expected <owner>/<repo>#<number> (e.g. qubitquilt/boop#191)`)
	}
	owner, repo, number, err := parsePRRef(positionals[0])
	if err != nil {
		return errUsage("boop prs prompt: " + err.Error())
	}
	switch state {
	case "", "open", "resolved", "not-verifiable", "all":
	default:
		return errUsage("boop prs prompt: --state must be one of: open, resolved, not-verifiable, all")
	}
	if severity != "" {
		for _, part := range strings.Split(severity, ",") {
			switch strings.TrimSpace(part) {
			case "blocking", "follow-up", "optional", "info":
			default:
				return errUsage(fmt.Sprintf("boop prs prompt: --severity: unknown severity %q (must be a comma-separated subset of: blocking, follow-up, optional, info)", part))
			}
		}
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
	resp, err := cli.GetTenantPRFixPrompt(ctx, tenant, owner, repo, number, state, severity)
	if err != nil {
		if apiErr, ok := err.(*client.ErrAPI); ok && apiErr.StatusCode == 404 && !c.asJSON {
			return fmt.Errorf("boop: PR %s not found on tenant %q (the PR must have been reviewed at least once)", positionals[0], tenant)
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

// parsePRRef splits `owner/repo#123` into its three parts.
func parsePRRef(ref string) (owner, repo string, number int, err error) {
	if strings.IndexFunc(ref, unicode.IsSpace) >= 0 {
		return "", "", 0, fmt.Errorf("expected <owner>/<repo>#<number>, got %q: contains whitespace", ref)
	}
	hashIdx := -1
	for i := len(ref) - 1; i >= 0; i-- {
		if ref[i] == '#' {
			hashIdx = i
			break
		}
	}
	if hashIdx < 0 {
		return "", "", 0, fmt.Errorf("expected <owner>/<repo>#<number>, got %q: missing '#'", ref)
	}
	if hashIdx == 0 {
		return "", "", 0, fmt.Errorf("expected <owner>/<repo>#<number>, got %q: missing owner", ref)
	}
	if hashIdx == len(ref)-1 {
		return "", "", 0, fmt.Errorf("expected <owner>/<repo>#<number>, got %q: missing number", ref)
	}
	if strings.Contains(ref[:hashIdx], "#") {
		return "", "", 0, fmt.Errorf("expected <owner>/<repo>#<number>, got %q: extra '#' in owner/repo", ref)
	}
	slash := -1
	for i := hashIdx - 1; i >= 0; i-- {
		if ref[i] == '/' {
			slash = i
			break
		}
	}
	if slash < 0 {
		return "", "", 0, fmt.Errorf("expected <owner>/<repo>#<number>, got %q: missing '/'", ref)
	}
	if slash == 0 {
		return "", "", 0, fmt.Errorf("expected <owner>/<repo>#<number>, got %q: missing owner", ref)
	}
	if slash+1 >= hashIdx {
		return "", "", 0, fmt.Errorf("expected <owner>/<repo>#<number>, got %q: missing repo", ref)
	}
	if strings.Contains(ref[:slash], "/") {
		return "", "", 0, fmt.Errorf("expected <owner>/<repo>#<number>, got %q: owner contains '/'", ref)
	}
	n, parseErr := parsePositiveInt(ref[hashIdx+1:])
	if parseErr != nil {
		return "", "", 0, fmt.Errorf("expected <owner>/<repo>#<number>, got %q: %v", ref, parseErr)
	}
	return ref[:slash], ref[slash+1 : hashIdx], n, nil
}

// parsePositiveInt accepts only a whole base-10 integer with no
// surrounding whitespace, suffix, or leading '+', and requires it to
// be positive. fmt.Sscanf would silently accept "3x" as 3; a malformed
// finding pk must be a usage error, not feedback against another row.
func parsePositiveInt(v string) (int, error) {
	n, err := strconv.Atoi(v)
	if strings.HasPrefix(v, "+") || err != nil || n < 1 {
		return 0, fmt.Errorf("must be a positive integer, got %q", v)
	}
	return n, nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func orNone3(s string) string {
	if s == "" {
		return "(pending id)"
	}
	return s
}

// --- feedback (289g) ---

func (c *cli) cmdFeedback(ctx context.Context, args []string) error {
	if len(args) == 0 || args[0] != "post" {
		return errUsage("boop feedback: expected `post <run-id>` (see --help)")
	}
	return c.cmdFeedbackPost(ctx, args[1:])
}

func (c *cli) cmdFeedbackPost(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errUsage("boop feedback post: expected <run-id> (see --help)")
	}
	// The positional run-id comes first (matching `runs
	// rerun`'s shape); flags parse the remainder.
	runID := args[0]
	rest := args[1:]
	fs := flag.NewFlagSet("feedback post", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var (
		rating   int
		category string
		comment  string
		findings multiFlag
	)
	fs.IntVar(&rating, "rating", 0, "required: 1-5 (5 = exactly right)")
	fs.StringVar(&category, "category", "", "required: wrong|noisy|missed|outdated|other")
	fs.StringVar(&comment, "comment", "", "free-text context")
	fs.Var(&findings, "finding", "finding id the feedback targets (repeatable)")
	if err := fs.Parse(rest); err != nil {
		return errUsage("boop feedback post: " + err.Error())
	}
	if len(fs.Args()) != 0 {
		return errUsage("boop feedback post: unexpected arguments after flags")
	}
	if rating < 1 || rating > 5 {
		return errUsage("boop feedback post: --rating is required (1-5)")
	}
	switch category {
	case "wrong", "noisy", "missed", "outdated", "other":
	default:
		return errUsage("boop feedback post: --category is required (wrong|noisy|missed|outdated|other)")
	}
	findingPks, err := findings.values()
	if err != nil {
		return errUsage("boop feedback post: " + err.Error())
	}
	req := api.FeedbackRequest{
		Rating:     rating,
		Category:   api.FeedbackRequestCategory(category),
		Comment:    &comment,
		FindingPks: findingPks,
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
	resp, err := cli.PostFeedback(ctx, tenant, runID, req)
	if err != nil {
		return err
	}
	return render.Render(c.stdout, resp, c.asJSON)
}

// multiFlag collects repeatable --finding flags.
type multiFlag []string

func (m *multiFlag) String() string { return "" }

func (m *multiFlag) Set(v string) error {
	*m = append(*m, v)
	return nil
}

func (m *multiFlag) values() (*[]int, error) {
	if len(*m) == 0 {
		return nil, nil
	}
	out := make([]int, 0, len(*m))
	for _, v := range *m {
		n, err := parsePositiveInt(v)
		if err != nil {
			return nil, fmt.Errorf("--finding %s", err)
		}
		out = append(out, n)
	}
	return &out, nil
}

var _ = json.Marshal

func printPRsUsage(w io.Writer) {
	fmt.Fprint(w, `boop prs — tracked PRs, the on-demand review trigger, and the fix prompt

Usage:
  boop prs list [--repo R] [--status S] [--limit N]
  boop prs review <owner>/<repo>#<number>
  boop prs prompt <owner>/<repo>#<number> [--state open|resolved|not-verifiable|all] [--severity blocking,follow-up,optional,info]

"prs review" posts to the tenant's review trigger; the
receiver rate-limits at 10 reviews/hour/tenant and answers
with the new run id.

"prs prompt" (BOOP-481) renders the PR's findings across every
review as the instructional prompt a coding agent works from.
Default prints the prompt text only (pipe or capture it);
--json prints the full response envelope. Default filter is
state=open with every severity.
`)
}
