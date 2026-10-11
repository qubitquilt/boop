package main

// BOOP-354: `boop retros list | get | themes`.
//
// Read-only by construction. There is deliberately no mutating subcommand:
// the runner-path Job is the only producer, and a `high` observation naming
// a code change is an invitation a person acts on after reading evidence —
// not something a CLI verb should make easy to apply on autopilot.
//
// The two anti-misreading guards are echoed into the human-readable output,
// because the CLI is a first-class reader here and a table that silently
// shows one big average would be the same mistake the API refuses to make.

import (
	"context"
	"flag"
	"fmt"
	"io"
	"text/tabwriter"

	"github.com/michaelruelas/boop-cli/internal/api"
	"github.com/michaelruelas/boop-cli/internal/client"
	"github.com/michaelruelas/boop-cli/internal/render"
)

func (c *cli) cmdRetros(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errUsage("boop retros: expected `list`, `get`, or `themes` (see `boop retros --help`)")
	}
	switch args[0] {
	case "list":
		return c.cmdRetrosList(ctx, args[1:])
	case "get":
		return c.cmdRetrosGet(ctx, args[1:])
	case "themes":
		return c.cmdRetrosThemes(ctx, args[1:])
	case "-h", "--help", "help":
		printRetrosUsage(c.stdout)
		return nil
	default:
		return errUsage(fmt.Sprintf(
			"boop retros: unknown subcommand %q (expected list, get, themes)", args[0]))
	}
}

func printRetrosUsage(w io.Writer) {
	fmt.Fprint(w, `usage: boop retros list [--stratum S] [--status S] [--limit N]
       boop retros get <retrospective-id>
       boop retros themes [--subsystem S] [--min-occurrences N]

Strata:    baseline, negative_reaction, low_feedback, prior_still_open, run_failed
Statuses:  pending, running, succeeded, failed, skipped

Only the 'baseline' stratum supports a population claim. The other four are
over-sampled relative to their population, so an unweighted average across
strata is not a number -- 'themes' therefore requires --subsystem or
--min-occurrences rather than silently serving the whole table.

Read-only: the runner-path retrospective Job is the only producer.
`)
}

// cmdRetrosList proxies GET /api/admin/retrospectives.
func (c *cli) cmdRetrosList(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("retros list", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var (
		o      client.ListAdminRetrospectivesOpts
		from   string
		to     string
		cursor string
	)
	fs.StringVar(&o.Stratum, "stratum", "", "filter by stratum")
	fs.StringVar(&o.Status, "status", "", "filter by status")
	fs.StringVar(&o.TenantID, "tenant", "", "filter by tenant id")
	fs.StringVar(&from, "from", "", "inclusive lower bound (RFC3339)")
	fs.StringVar(&to, "to", "", "inclusive upper bound (RFC3339)")
	fs.StringVar(&cursor, "cursor", "", "keyset cursor from a previous page")
	fs.IntVar(&o.Limit, "limit", 0, "page size (1..200, default 50)")
	if err := fs.Parse(args); err != nil {
		return errUsage("boop retros list: " + err.Error())
	}
	if err := validateRFC3339("from", from); err != nil {
		return err
	}
	if err := validateRFC3339("to", to); err != nil {
		return err
	}
	o.From, o.To, o.Cursor = from, to, cursor

	resp, err := c.retroClient(ctx)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	out, err := resp.ListAdminRetrospectives(ctx, o)
	if err != nil {
		return err
	}
	if c.asJSON {
		return render.Render(c.stdout, out, true)
	}
	return renderRetrosList(c.stdout, out)
}

// cmdRetrosGet proxies GET /api/admin/retrospectives/{id}.
func (c *cli) cmdRetrosGet(ctx context.Context, args []string) error {
	if len(args) != 1 {
		return errUsage("boop retros get: expected exactly one retrospective-id argument")
	}
	resp, err := c.retroClient(ctx)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	out, err := resp.GetAdminRetrospective(ctx, args[0])
	if err != nil {
		return err
	}
	if c.asJSON {
		return render.Render(c.stdout, out, true)
	}
	return renderRetrosDetail(c.stdout, out)
}

// cmdRetrosThemes proxies GET /api/admin/retro-themes.
func (c *cli) cmdRetrosThemes(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("retros themes", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var (
		o     client.ListAdminRetroThemesOpts
		since string
	)
	fs.StringVar(&o.Subsystem, "subsystem", "", "filter by subsystem")
	fs.StringVar(&since, "since", "", "lower bound on last_seen_at (RFC3339)")
	fs.IntVar(&o.MinOccurrences, "min-occurrences", 0, "only themes seen at least N times")
	fs.IntVar(&o.Limit, "limit", 0, "page size (1..500, default 50)")
	if err := fs.Parse(args); err != nil {
		return errUsage("boop retros themes: " + err.Error())
	}
	if err := validateRFC3339("since", since); err != nil {
		return err
	}
	o.Since = since
	// The client refuses an unfiltered read locally, so the user gets a
	// precise message instead of a round trip and a 400.
	if o.Subsystem == "" && o.MinOccurrences <= 0 {
		return errUsage("boop retros themes: pass --subsystem or --min-occurrences " +
			"(an unweighted rollup across all strata is not a supported read)")
	}
	resp, err := c.retroClient(ctx)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	out, err := resp.ListAdminRetroThemes(ctx, o)
	if err != nil {
		return err
	}
	if c.asJSON {
		return render.Render(c.stdout, out, true)
	}
	return renderRetroThemes(c.stdout, out)
}

// retroClient resolves the admin-scoped client. Retrospectives are PLATFORM
// data, so this deliberately does NOT go through activeTenant(): there is no
// tenant to select and no tenant-scoped endpoint to call.
func (c *cli) retroClient(ctx context.Context) (*client.Client, error) {
	sc, err := c.loadSessionContext()
	if err != nil {
		return nil, err
	}
	return sc.clientFor()
}

// --- human-readable rendering -------------------------------------------

func renderRetrosList(w io.Writer, out *api.AdminRetrospectivesResponse) error {
	if out.WindowSeed != nil && *out.WindowSeed != "" {
		fmt.Fprintf(w, "sample window: %s\n", *out.WindowSeed)
	}
	// The refusal, in the reader's face rather than in a doc they may not read.
	if !out.PopulationClaimSupported {
		fmt.Fprintf(w, "NOTE: this read does not support a population claim "+
			"(only the 'baseline' stratum does).\n")
	}
	if len(out.SampledRunsByStratum) > 0 {
		fmt.Fprintln(w, "sampled runs by stratum:")
		for _, s := range []string{"baseline", "negative_reaction", "low_feedback", "prior_still_open", "run_failed"} {
			if n, ok := out.SampledRunsByStratum[s]; ok {
				fmt.Fprintf(w, "  %-20s %d\n", s, n)
			}
		}
		fmt.Fprintln(w)
	}
	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "STRATUM\tSTATUS\tPR\tFINDINGS\tTP/FP/MISMATCH\tOBS\tCOST\tID")
	for _, r := range out.Retrospectives {
		fmt.Fprintf(tw, "%s\t%s\t%s/%s#%d\t%d\t%d/%d/%d\t%d\t$%.4f\t%s\n",
			r.Stratum, r.Status, r.ReviewedOwner, r.ReviewedRepo, r.ReviewedPr,
			r.FindingsTotal, r.TruePositives, r.FalsePositives, r.SeverityMismatch,
			r.ObservationsCount, r.RetroCostUsd, r.Id)
	}
	return tw.Flush()
}

func renderRetrosDetail(w io.Writer, out *api.AdminRetrospectiveDetail) error {
	r := out.Retrospective
	fmt.Fprintf(w, "%s  stratum=%s  status=%s\n", r.Id, r.Stratum, r.Status)
	if r.Error != nil && *r.Error != "" {
		fmt.Fprintf(w, "error: %s\n", *r.Error)
	}
	fmt.Fprintf(w, "run:      %s/%s#%d @ %s\n", r.ReviewedOwner, r.ReviewedRepo, r.ReviewedPr, r.ReviewedSha)
	fmt.Fprintf(w, "window:   %s\n", r.WindowSeed)
	fmt.Fprintf(w, "findings: %d (TP %d, FP %d, severity mismatch %d)\n",
		r.FindingsTotal, r.TruePositives, r.FalsePositives, r.SeverityMismatch)
	fmt.Fprintf(w, "cost:     $%.4f (%d in / %d out) model=%s\n",
		r.RetroCostUsd, r.RetroInputTokens, r.RetroOutputTokens, orDash(strVal(r.Model)))
	if !out.PopulationClaimSupported {
		fmt.Fprintf(w, "NOTE: %s does not support a population claim.\n", r.Stratum)
	}
	if len(out.Observations) == 0 {
		fmt.Fprintln(w, "\n(no observations)")
		return nil
	}
	fmt.Fprintln(w)
	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "SEVERITY\tSUBSYSTEM\tSIGNATURE\tCLAIM\tEVIDENCE")
	for _, o := range out.Observations {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\n", o.Severity, o.Subsystem, o.Signature, o.Claim, joinOrNone(o.Evidence))
	}
	return tw.Flush()
}

func renderRetroThemes(w io.Writer, out *api.AdminRetroThemesResponse) error {
	if !out.PopulationClaimSupported {
		fmt.Fprintln(w, "NOTE: a theme rollup spans strata, so this never supports a population claim.")
	}
	tw := tabwriter.NewWriter(w, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "OCCURRENCES\tRUNS\tH/M/L\tSUBSYSTEM\tSIGNATURE\tSAMPLE CLAIM")
	for _, t := range out.Themes {
		fmt.Fprintf(tw, "%d\t%d\t%d/%d/%d\t%s\t%s\t%s\n",
			t.Occurrences, t.DistinctRuns, t.RunsHigh, t.RunsMedium, t.RunsLow,
			t.Subsystem, t.Signature, orDash(strVal(t.SampleClaim)))
	}
	return tw.Flush()
}

// strVal nil-derefs the generated spec's optional strings — the
// hand-written mirrors these renderers replaced used plain strings.
func strVal(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func orDash(s string) string {
	if s == "" {
		return "—"
	}
	return s
}

func joinOrNone(items []string) string {
	if len(items) == 0 {
		return "—"
	}
	out := items[0]
	for _, s := range items[1:] {
		out += "; " + s
	}
	return out
}
