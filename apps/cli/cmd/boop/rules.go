package main

// BOOP-305: `boop rules check <file>`.
//
// A local debug command. It reads the per-language rule catalog off
// the disk and prints the rule that wins a file, and where it came
// from. It does not call the receiver API: the rules are the
// runner's prompt layer, not tenant data.
//
// The rules directory is found by walking up from the working
// directory, so the command works from anywhere inside a checkout.
// --rules-dir and BOOP_RULES_DIR override the search.
//
// The runner resolves the same catalog with the same matcher, so what
// this command prints is what the runner does with that file.

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"

	"github.com/michaelruelas/boop-cli/internal/render"
	"github.com/michaelruelas/boop-cli/internal/rules"
)

func (c *cli) cmdRules(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errUsage("boop rules: expected `check` (see `boop rules --help`)")
	}
	switch args[0] {
	case "check":
		return c.cmdRulesCheck(ctx, args[1:])
	case "-h", "--help", "help":
		printRulesUsage(c.stdout)
		return nil
	default:
		return errUsage(fmt.Sprintf("boop rules: unknown subcommand %q (expected check)", args[0]))
	}
}

func printRulesUsage(w io.Writer) {
	fmt.Fprint(w, `usage: boop rules check <file> [--rules-dir DIR]

Prints the per-language rule that wins <file>, and the rule file it
came from. A local command: it reads the rule catalog from disk and
does not call the receiver API.

The rules directory is searched upward from the working directory.
--rules-dir or BOOP_RULES_DIR overrides the search.
`)
}

// cmdRulesCheck resolves one file against the rule catalog.
//
// The file comes first and the flags after it, the same shape as
// `boop runs rerun <run-id> --reason`: Go's flag package stops at
// the first non-flag argument, so a flag written before the file
// would be read as the file.
func (c *cli) cmdRulesCheck(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errUsage("boop rules check: expected <file> (see --help)")
	}
	path := args[0]
	fs := flag.NewFlagSet("rules check", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	rulesDir := fs.String("rules-dir", "", "the rules directory to read")
	if err := fs.Parse(args[1:]); err != nil {
		return errUsage("boop rules check: " + err.Error())
	}
	if fs.NArg() > 0 {
		return errUsage("boop rules check: unexpected arguments (one file, then flags)")
	}

	dir, err := resolveRulesDir(*rulesDir)
	if err != nil {
		return err
	}
	catalog, err := rules.LoadCatalog(dir)
	if err != nil {
		return err
	}
	if len(catalog.Files) == 0 {
		return fmt.Errorf("boop rules check: no rule files in %s", dir)
	}
	out := rules.CheckFile(catalog, dir, path)
	return render.Render(c.stdout, &out, c.asJSON)
}

// resolveRulesDir finds the rule catalog: the flag, then the
// environment, then the checkout above the working directory.
func resolveRulesDir(flagValue string) (string, error) {
	if flagValue != "" {
		return flagValue, nil
	}
	if env := os.Getenv("BOOP_RULES_DIR"); env != "" {
		return env, nil
	}
	wd, err := os.Getwd()
	if err != nil {
		return "", fmt.Errorf("boop rules check: resolve working directory: %w", err)
	}
	dir, ok := rules.FindRulesDir(wd)
	if !ok {
		return "", fmt.Errorf("boop rules check: no rules directory found above %s "+
			"(expected %s; pass --rules-dir or set BOOP_RULES_DIR)",
			wd, rules.DefaultRulesDirRelative)
	}
	return dir, nil
}
