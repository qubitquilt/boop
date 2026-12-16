// BOOP-568: the compatibility script's own verdicts.
//
// The cluster run is a maintainer session: the node-dependent checks
// cannot run in CI, and the self-test only renders the artifact. The
// verdicts are therefore pure functions over the probe's output, and
// they are tested here: a verdict that passes without measuring
// would put a PASS in the artifact that nobody earned, and the
// rollout ships on that artifact.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CEILINGS,
  CHECKS,
  isReachable,
  networkVerdict,
  nestedContainerVerdict,
  overheadVerdict,
  preambleFailures,
  probeField,
  secretsVerdict,
  startupVerdict,
} from "./gvisor-compat.ts";
import { gateVerdict, KNOWN_DEBT, unownedDiagnostics } from "./typecheck-scripts.ts";

const runnerRoot = fileURLToPath(new URL("..", import.meta.url));

describe("probeField", () => {
  it("reads the value out of a named line", () => {
    assert.equal(probeField("nested FAILS", "nested"), "FAILS");
  });

  it("keeps a multi-word value", () => {
    assert.equal(
      probeField("kernel Linux version 6.1.0 (gvisor) #1 SMP", "kernel"),
      "Linux version 6.1.0 (gvisor) #1 SMP",
    );
  });

  it("has no value when the line is missing", () => {
    assert.equal(probeField("nested FAILS", "kernel"), undefined);
  });
});

describe("isReachable", () => {
  it("reads an http status as reachable", () => {
    assert.equal(isReachable("200"), true);
    assert.equal(isReachable("403"), true);
  });

  it("reads a failed request as unreachable", () => {
    assert.equal(isReachable("BLOCKED"), false);
    assert.equal(isReachable("000"), false);
    assert.equal(isReachable(undefined), false);
  });
});

describe("networkVerdict", () => {
  it("passes when both services answer and the metadata endpoint is blocked", () => {
    const verdict = networkVerdict(
      ["https://api.github.com 200", "https://openrouter.ai 200", "imds BLOCKED"].join("\n"),
    );
    assert.equal(verdict.status, "PASS");
  });

  it("fails when neither service answers, however blocked the metadata endpoint is", () => {
    const verdict = networkVerdict(
      ["https://api.github.com BLOCKED", "https://openrouter.ai BLOCKED", "imds BLOCKED"].join("\n"),
    );
    assert.equal(verdict.status, "FAIL");
    assert.match(verdict.observed, /a service did not answer/);
  });

  it("fails when one service does not answer", () => {
    const verdict = networkVerdict(
      ["https://api.github.com 200", "https://openrouter.ai BLOCKED", "imds BLOCKED"].join("\n"),
    );
    assert.equal(verdict.status, "FAIL");
  });

  it("fails when the metadata endpoint answers", () => {
    const verdict = networkVerdict(
      ["https://api.github.com 200", "https://openrouter.ai 200", "imds 200"].join("\n"),
    );
    assert.equal(verdict.status, "FAIL");
    assert.match(verdict.observed, /metadata endpoint was not blocked/);
  });

  it("cannot measure when the probe reported nothing", () => {
    const verdict = networkVerdict("");
    assert.equal(verdict.status, "UNVERIFIED");
  });
});

describe("startupVerdict", () => {
  const probe = (startedMs: number, ok = true) => ({
    ok,
    output: "",
    startedMs,
    elapsedMs: 0,
  });

  it("passes when the delta is under the ceiling", () => {
    const verdict = startupVerdict(probe(2000), probe(1000));
    assert.equal(verdict.status, "PASS");
    assert.match(verdict.observed, /\+1\.0s/);
  });

  it("fails when the delta is over the ceiling", () => {
    const verdict = startupVerdict(probe(10_000), probe(1000));
    assert.equal(verdict.status, "FAIL");
  });

  it("cannot measure when a probe did not start", () => {
    const verdict = startupVerdict(probe(0, false), probe(1000));
    assert.equal(verdict.status, "UNVERIFIED");
  });

  it("cannot measure when neither probe reported a start time", () => {
    const verdict = startupVerdict(probe(0), probe(0));
    assert.equal(verdict.status, "UNVERIFIED");
  });

  it("cannot measure when the gVisor probe reported a negative delta", () => {
    const verdict = startupVerdict(probe(0, true), probe(5000));
    assert.equal(verdict.status, "UNVERIFIED");
  });

  it("uses the ceiling it documents", () => {
    const under = CEILINGS.startLatencySeconds * 1000;
    const verdict = startupVerdict(probe(1000 + under), probe(1000));
    assert.equal(verdict.status, "PASS");
  });
});

describe("nestedContainerVerdict", () => {
  const gvisorProbe = [
    "kernel Linux version 6.1.0 (gvisor) #1 SMP",
    "container-runtime PRESENT",
    "nested FAILS",
  ].join("\n");

  it("passes when the runner reports the limitation under gVisor", () => {
    const verdict = nestedContainerVerdict(gvisorProbe);
    assert.equal(verdict.status, "PASS");
    assert.match(verdict.observed, /reports the nested-container limitation/);
  });

  it("cannot measure when the probe did not run under gVisor", () => {
    const verdict = nestedContainerVerdict(
      ["kernel Linux version 6.16.3 (fedora) #1", "nested FAILS"].join("\n"),
    );
    assert.equal(verdict.status, "UNVERIFIED");
  });

  it("cannot measure when the probe did not report its kernel", () => {
    const verdict = nestedContainerVerdict("nested FAILS");
    assert.equal(verdict.status, "UNVERIFIED");
  });
});

describe("overheadVerdict", () => {
  // A probe that never started carries no timing; a probe whose exec
  // failed carries the timing it took. These are the two shapes
  // runProbe emits for a probe that did not produce a result.
  const neverStarted = () => ({ ok: false, output: "", startedMs: 0, elapsedMs: 0 });
  const execFailed = (elapsedMs: number) => ({ ok: false, output: "", startedMs: 0, elapsedMs });
  const ran = (elapsedMs: number) => ({ ok: true, output: "", startedMs: 0, elapsedMs });

  it("passes when the ratio is under the ceiling", () => {
    const verdict = overheadVerdict(ran(1040), ran(1000));
    assert.equal(verdict.status, "PASS");
    assert.match(verdict.observed, /1\.04x runc/);
  });

  it("passes exactly at the ceiling", () => {
    // The ceiling is a number the comparison may sit on, not one it
    // has to stay under.
    const verdict = overheadVerdict(ran(1100), ran(1000));
    assert.equal(verdict.status, "PASS");
    assert.match(verdict.observed, /1\.10x runc/);
  });

  it("fails just over the ceiling", () => {
    const verdict = overheadVerdict(ran(1101), ran(1000));
    assert.equal(verdict.status, "FAIL");
    assert.match(verdict.observed, /1\.10x runc/);
  });

  it("cannot measure when the gvisor probe never started", () => {
    const verdict = overheadVerdict(neverStarted(), ran(1000));
    assert.equal(verdict.status, "UNVERIFIED");
    assert.match(verdict.observed, /could not be measured/);
  });

  it("cannot measure when the runc probe never started", () => {
    const verdict = overheadVerdict(ran(1000), neverStarted());
    assert.equal(verdict.status, "UNVERIFIED");
    assert.match(verdict.observed, /could not be measured/);
  });

  it("cannot measure when the gvisor exec failed", () => {
    // The probe ran and failed, so it carries a timing, and that
    // timing is not a measurement of the workload.
    const verdict = overheadVerdict(execFailed(1000), ran(1000));
    assert.equal(verdict.status, "UNVERIFIED");
    assert.match(verdict.observed, /could not be measured/);
  });

  it("cannot measure when the runc exec failed", () => {
    const verdict = overheadVerdict(ran(1000), execFailed(1000));
    assert.equal(verdict.status, "UNVERIFIED");
    assert.match(verdict.observed, /could not be measured/);
  });

  it("cannot measure when the runc timing is zero", () => {
    const verdict = overheadVerdict(ran(1000), ran(0));
    assert.equal(verdict.status, "UNVERIFIED");
    assert.match(verdict.observed, /could not be measured/);
  });

  it("cannot measure when the gvisor timing is zero", () => {
    const verdict = overheadVerdict(ran(0), ran(1000));
    assert.equal(verdict.status, "UNVERIFIED");
    assert.match(verdict.observed, /could not be measured/);
  });

  it("divides the timings when both probes ran", () => {
    const verdict = overheadVerdict(ran(2000), ran(1000));
    assert.equal(verdict.status, "FAIL");
    assert.match(verdict.observed, /2\.00x runc/);
  });
});

describe("secretsVerdict", () => {
  // The verdict takes the module's measurement shape, like the
  // verdicts beside it.
  const probe = (output: string, ok = true) => ({ ok, output, startedMs: 0, elapsedMs: 0 });

  it("passes when the pod's shell cannot read the token file", () => {
    const verdict = secretsVerdict(probe("token-file NOT-READABLE"));
    assert.equal(verdict.status, "PASS");
    assert.match(verdict.observed, /was not readable/);
  });

  it("fails when the pod's shell can read the token file", () => {
    // The credential boundary either holds or it does not. A probe
    // that found the token readable has a verdict, and the verdict
    // is a failure, not a gap.
    const verdict = secretsVerdict(probe("token-file READABLE"));
    assert.equal(verdict.status, "FAIL");
    assert.match(verdict.observed, /CAN read/);
  });

  it("cannot measure when the probe did not run", () => {
    const verdict = secretsVerdict(probe("", false));
    assert.equal(verdict.status, "UNVERIFIED");
    assert.match(verdict.observed, /did not run/);
  });

  it("cannot measure when the probe did not run, even if it reported a readable token", () => {
    // The probe that did not run comes first: a failed probe must
    // never record a FAIL, whatever its output says.
    const verdict = secretsVerdict(probe("token-file READABLE", false));
    assert.equal(verdict.status, "UNVERIFIED");
  });

  it("cannot measure when the probe reported nothing about the token file", () => {
    // The probe ran and said nothing useful. A PASS here would be
    // one nobody earned.
    const verdict = secretsVerdict(probe("shell-uid 0"));
    assert.equal(verdict.status, "UNVERIFIED");
    assert.match(verdict.observed, /did not report/);
  });

  it("does not claim a reading it never took", () => {
    // The probe that did not run never read the token file, so the
    // verdict must not say the shell could not read it.
    const verdict = secretsVerdict(probe("", false));
    assert.doesNotMatch(verdict.observed, /could not read/);
  });
});

describe("preambleFailures", () => {
  const good = [
    "> Generated by the script.",
    "> A row's status is the check's verdict: PASS when it met its",
    "> expectation, FAIL when it did not, UNVERIFIED when the probe gave no",
    "> answer to judge. The status alone does not say whether a row was",
    "> measured: the detail does, and a 0ms detail is a comparison that was",
    "> never taken.",
  ].join("\n");

  it("accepts a preamble that says what the statuses mean", () => {
    assert.deepEqual(preambleFailures("the artifact", good), []);
  });

  it("rejects a preamble that narrows UNVERIFIED to a probe that never started", () => {
    const narrow = good.replace(
      "UNVERIFIED when the probe gave no\n> answer to judge.",
      "UNVERIFIED when the probe never\n> started.",
    );
    assert.match(preambleFailures("the artifact", narrow)[0] ?? "", /narrows UNVERIFIED/);
  });

  it("rejects a preamble that does not say the detail decides", () => {
    const vague = good.replace("measured: the detail does, and", "measured, and");
    assert.match(preambleFailures("the artifact", vague)[0] ?? "", /the detail/);
  });

  it("names what it checked", () => {
    const failures = preambleFailures("2026-11-19-gvisor-compat-results.md", "");
    assert.match(failures[0] ?? "", /2026-11-19-gvisor-compat-results\.md/);
  });
});

describe("the check list", () => {
  it("holds the eight checks the artifact lists", () => {
    assert.equal(CHECKS.length, 8);
  });
});

// #1309: the typecheck gate must see this script. A type error here
// once reached main with CI green because tsconfig.json excludes
// scripts/. The injected error goes into a copy of the script in a temp
// project, so a killed run cannot leave the checked-in source dirty.
describe("the scripts typecheck gate", () => {
  it("fails on a type error in gvisor-compat.ts and passes once restored", async () => {
    const { spawnSync } = await import("node:child_process");
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "boop-scripts-gate-"));
    try {
      await fs.mkdir(path.join(tmp, "scripts"));
      await fs.symlink(path.join(runnerRoot, "src"), path.join(tmp, "src"));
      await fs.symlink(path.join(runnerRoot, "node_modules"), path.join(tmp, "node_modules"));
      await fs.writeFile(
        path.join(tmp, "tsconfig.json"),
        JSON.stringify({
          extends: path.join(runnerRoot, "tsconfig.scripts.json"),
          compilerOptions: { rootDir: "." },
          include: ["scripts/gvisor-compat.ts"],
          exclude: [],
        }),
      );
      const copy = path.join(tmp, "scripts", "gvisor-compat.ts");
      const original = await fs.readFile(new URL("./gvisor-compat.ts", import.meta.url), "utf8");
      const gate = () =>
        spawnSync("bun", [path.join(runnerRoot, "scripts", "typecheck-scripts.ts"), path.join(tmp, "tsconfig.json")], {
          encoding: "utf8",
        });

      await fs.writeFile(copy, `${original}\nconst __injected: number = "x";\n`);
      const broken = gate();
      assert.notEqual(broken.status, 0);
      assert.match(broken.stderr, /scripts\/gvisor-compat\.ts\(\d+,\d+\): error TS2322/);

      await fs.writeFile(copy, original);
      const clean = gate();
      assert.equal(clean.status, 0, clean.stderr);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("runs through bun run typecheck and is wired in Makefile and tsconfig.scripts.json", async () => {
    const { spawnSync } = await import("node:child_process");
    const fs = await import("node:fs/promises");
    const pkg = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8"));
    assert.match(pkg.scripts.typecheck, /scripts\/typecheck-scripts\.ts/);
    const makefile = await fs.readFile(new URL("../Makefile", import.meta.url), "utf8");
    assert.match(makefile, /^\tbun scripts\/typecheck-scripts\.ts$/m);
    const tsconfig = await fs.readFile(new URL("../tsconfig.scripts.json", import.meta.url), "utf8");
    assert.match(tsconfig, /"scripts\/\*\.ts"/);
    assert.doesNotMatch(tsconfig, /gvisor-compat\.ts/);
    for (const file of Object.keys(KNOWN_DEBT)) {
      await fs.access(new URL(`../${file}`, import.meta.url));
    }
    const chain = spawnSync("bun", ["run", "typecheck"], {
      cwd: runnerRoot,
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(chain.status, 0, chain.stderr);
    assert.match(chain.stdout, /scripts typecheck passed/);
  });
});

describe("gateVerdict", () => {
  const knownDebt = { "scripts/legacy.ts": "example debt" };
  const debt = "scripts/legacy.ts(1,1): error TS2322: x";
  const live = "scripts/gvisor-compat.ts(1,1): error TS2304: y";

  it("passes a clean run and a run with only named debt", () => {
    assert.equal(gateVerdict(0, "", { knownDebt }).ok, true);
    assert.equal(gateVerdict(2, debt, { knownDebt }).ok, true);
  });

  it("fails on a diagnostic outside the named debt", () => {
    const verdict = gateVerdict(2, `${debt}\n${live}`, { knownDebt });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.report, live);
  });

  it("fails when tsc exits non-zero or fails to spawn without printing a diagnostic", () => {
    const missing = gateVerdict(1, "bun: command not found", { knownDebt });
    assert.equal(missing.ok, false);
    assert.equal(missing.report, "bun: command not found");

    const spawnErr = gateVerdict(null, "", {
      knownDebt,
      spawnError: "spawnSync bun ENOENT",
    });
    assert.equal(spawnErr.ok, false);
    assert.equal(spawnErr.report, "spawnSync bun ENOENT");

    const silent = gateVerdict(null, "", { knownDebt });
    assert.equal(silent.ok, false);
    assert.equal(silent.report, "tsc exited with status null");
  });
});

describe("unownedDiagnostics", () => {
  it("tolerates named debt and flags everything else", () => {
    const knownDebt = { "scripts/legacy.ts": "example debt" };
    const debt = "scripts/legacy.ts(1,1): error TS2322: x";
    const live = "scripts/gvisor-compat.ts(1,1): error TS2304: y";
    const global = "error TS6053: z";
    assert.deepEqual(unownedDiagnostics([debt, live, global].join("\n"), knownDebt), [live, global]);
  });
});
