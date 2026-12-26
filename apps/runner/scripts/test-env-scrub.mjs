// #1014: test-process environment scrub, loaded by the runner test
// commands via --import before any test file runs.
//
// A failing assertion can print the values it compared. If this
// process inherited a real GH_TOKEN (or any *_TOKEN / *_SECRET) from
// the host, a stray deepEqual over an env-shaped object would print
// that credential into the test log. Scrubbing at process start
// makes that impossible for the whole suite at once: a test that
// needs a credential-shaped value sets its own fixture value after
// this runs. Ambient GIT_CONFIG_* goes too: env config outranks
// every config file, so a host exporting a credential helper (or an
// incomplete GIT_CONFIG_COUNT) would otherwise rewrite credential
// lookup in tests that spawn real git.
//
// This mirrors stripAmbientGitEnv in src/lib/git.ts (production git
// children) and the at-load scrub in src/lib/git.test.ts (that file
// run standalone). Keep the three in step.
for (const key of Object.keys(process.env)) {
  if (
    key === "GIT_CONFIG" ||
    key.startsWith("GIT_CONFIG_") ||
    key.endsWith("_TOKEN") ||
    key.endsWith("_SECRET")
  ) {
    delete process.env[key];
  }
}
