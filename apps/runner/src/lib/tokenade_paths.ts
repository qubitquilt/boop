// Repo-relative path policy for the structural index: which changed
// paths are test files, how two producers' spellings compare, and how a
// path is handed to a CLI that reads a leading "-" as a flag.

/**
 * Test-file convention, by path. The index reports dependents, not
 * tests, so "affected tests" is the dependent set narrowed to paths a
 * test runner would pick up. Covers the layouts the repos this runner
 * reviews use: JS/TS suffixes, Go and Python and Ruby suffixes, and
 * test/ and tests/ directories.
 */
const TEST_PATH =
  /(^|\/)(__tests__|tests?|specs?)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rb)$|(^|\/)test_[^/]*\.py$|_spec\.rb$/;

export function isTestPath(p: string): boolean {
  return TEST_PATH.test(p);
}

/** Compare repo-relative paths across the two producers. */
export function normalizeRepoPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * A path the CLI would read as a flag is prefixed with `./`. The CLI
 * accepts no `--` separator for `impact`. Named for the guard, not for
 * general path conversion.
 */
export function flagSafePath(p: string): string {
  return p.startsWith("-") ? `./${p}` : p;
}