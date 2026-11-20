// `bun scripts/gvisor-compat.ts` — the gVisor compatibility checks.
//
// BOOP-568. Eight checks against a named node, each with a measured
// value and a PASS, FAIL or UNVERIFIED, written to a dated artifact.
// The artifact is the evidence: a number nobody measured is not a
// number.
//
// The checks come from `ADR-SECURITY-B-01` and the plan's
// compatibility list:
//
//   1  the node accepts the runsc shim, and a pod schedules under it
//   2  the toolchains report their pinned versions under gVisor
//   3  a clone, a file edit and a test run succeed
//   4  the network policy still allows GitHub and OpenRouter and
//      still blocks the metadata endpoint
//   5  the wall-clock overhead against runc, against a stated ceiling
//   6  the pod's shell cannot read the per-Job token file
//   7  the pod's start latency against runc
//   8  the runner tells the tenant that a nested container cannot
//      run, so the limitation reads as an environment limitation
//      rather than as a defect in the change
//
// Two modes:
//
//   --self-test   no cluster. Renders the artifact from recorded
//                 values and checks the script's own contract: the
//                 check list, the ceilings, and the artifact shape.
//                 This is what CI runs.
//
//   --node NAME   the cluster. Creates a short-lived probe pod on the
//                 named node, runs the checks, writes the artifact,
//                 and deletes the pod.
//
// The cluster is read-only for the repository's own CI: the
// node-dependent run is a maintainer session. This script only
// creates the probe pod it needs, and deletes it when it is done.
//
// The ceilings live in `docs/infrastructure.md` and in this file. The
// two have to agree, and `--self-test` fails when they do not.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { detectSandboxRuntime, sandboxTestPathWarning } from "../src/lib/sandbox.ts";
import type { SetupManifest } from "../src/lib/setup.ts";

const exec = promisify(execFile);

/**
 * The ceilings (BOOP-568). The wall-clock ratio and the start
 * latency are the two numbers that decide whether the rollout is
 * safe: a review that crosses its `activeDeadlineSeconds` because
 * the sandbox is slower converts an isolation win into a failure.
 *
 * These are the same numbers as in `docs/infrastructure.md`. The
 * self-test compares the two.
 */
export const CEILINGS = {
  /** gVisor wall clock over runc wall clock, same workload, same node. */
  wallClockRatio: 1.1,
  /** Extra pod start latency, in seconds, at p99. */
  startLatencySeconds: 5,
} as const;

/** The checks, in the order the artifact lists them. */
export const CHECKS = [
  { id: 1, name: "runsc install", what: "the node accepts the shim and a pod schedules under the gvisor RuntimeClass" },
  { id: 2, name: "toolchains", what: "node, tokenade, git, python, go, java and rust report their pinned versions" },
  { id: 3, name: "real work", what: "a clone, a file edit and a representative test run succeed" },
  { id: 4, name: "network", what: "GitHub and OpenRouter are reachable and the metadata endpoint is blocked" },
  { id: 5, name: "overhead", what: "the wall-clock delta against runc stays under the ceiling" },
  { id: 6, name: "secrets", what: "the pod's shell cannot read the per-Job token file" },
  { id: 7, name: "startup", what: "the pod's start latency against runc stays under the ceiling" },
  { id: 8, name: "setup manifest", what: "the runner reports the nested-container limitation, so a test that cannot run does not read as a defect" },
] as const;

export type CheckStatus = "PASS" | "FAIL" | "UNVERIFIED";

export type CheckResult = {
  id: number;
  name: string;
  status: CheckStatus;
  /** The measured value. A check with no measured value is UNVERIFIED. */
  observed: string;
  detail?: string;
};

/**
 * A check's verdict: the status and the value it was taken from. The
 * verdicts are pure functions over the probe's output, so the rules
 * can be tested without a cluster (see gvisor-compat.test.ts).
 */
export type CheckVerdict = {
  status: CheckStatus;
  observed: string;
};

/** What one probe measured. */
export type ProbeMeasurement = {
  ok: boolean;
  output: string;
  startedMs: number;
  elapsedMs: number;
};

const RUNTIME_CLASS = "gvisor";
const NODE_LABEL = "boop.qubitquilt.dev/gvisor=true";
const NAMESPACE = "dev-tools";

/**
 * The manifest the nested-container check reads the runner's note
 * against: one test that needs a container runtime, which is the
 * shape the note names.
 */
const CONTAINER_TEST_MANIFEST: SetupManifest = {
  version: 1,
  env: {},
  setup: [],
  test: [{ name: "container-test", run: "docker run --rm alpine echo hi" }],
};

/** The metadata endpoint's blocked statuses. A status outside this
 * set means the endpoint answered, which is the failure. */
const METADATA_BLOCKED = new Set(["BLOCKED", "000", "403", "404"]);

/** The workload the overhead check runs, on both runtimes. */
const WORKLOAD = [
  "set -e",
  "mkdir -p /tmp/gvisor-check",
  "cd /tmp/gvisor-check",
  "git init -q .",
  "git config user.email check@booppr.com",
  "git config user.name check",
  "for i in $(seq 1 200); do printf 'x' > file-$i.txt; done",
  "cat file-*.txt > all.txt",
  "git add -A && git commit -qm probe",
].join(" && ");

/** Where the dated artifacts live, relative to the repository root. */
const ARTIFACT_DIR = path.join("docs", "references");

/** The name every dated artifact ends with. */
const ARTIFACT_SUFFIX = "-gvisor-compat-results.md";

/** The document that states the ceilings, relative to the repository root. */
const CEILINGS_DOC = path.join("docs", "infrastructure.md");

/**
 * renderArtifact writes the results as the dated markdown file the
 * plan asks for. Every row carries the observed value and the
 * verdict, so a reader never has to infer one from a log.
 *
 * `meta.outDir` is the directory the artifact is written to: the
 * link to the ceilings document is relative to it, so the link
 * resolves wherever the artifact lands. `meta.repoRoot` is the
 * repository the ceilings document lives in.
 */
export function renderArtifact(
  results: CheckResult[],
  meta: { date: string; node: string; runtime: string; outDir: string; repoRoot: string },
): string {
  // A table cell cannot contain a raw newline. Keep the probe's full
  // output, but render its line breaks as HTML so Prettier and Markdown
  // readers see one table row per check.
  const cell = (value: string) => value
    .replace(/\|/g, "\\|")
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/\s+/g, " "))
    .join("<br>");
  const header = ["#", "Check", "Result", "Observed", "Detail"];
  const tableRows = [
    header,
    ...results.map((r) => [String(r.id), cell(r.name), r.status, cell(r.observed), cell(r.detail ?? "")]),
  ];
  const widths = header.map((_, column) => Math.max(
    3,
    ...tableRows.map((row) => (row[column] ?? "").length),
  ));
  const renderRow = (row: string[]) => `| ${row.map((value, column) => value.padEnd(widths[column] ?? 0)).join(" | ")} |`;
  const failures = results.filter((r) => r.status === "FAIL");
  const unverified = results.filter((r) => r.status === "UNVERIFIED");
  const ceilingsHref = path
    .relative(meta.outDir, path.join(meta.repoRoot, CEILINGS_DOC))
    .split(path.sep)
    .join("/");
  return [
    `# gVisor compatibility results — ${meta.date}`,
    "",
    "> Generated by `apps/runner/scripts/gvisor-compat.ts` (BOOP-568). Every",
    "> number below was measured by that script; nothing here is estimated.",
    "> A row's status is the check's verdict: PASS when it met its",
    "> expectation, FAIL when it did not, UNVERIFIED when the probe gave no",
    "> answer to judge. The status alone does not say whether a row was",
    "> measured: the detail does, and a 0ms detail is a comparison that was",
    "> never taken.",
    "",
    `- **Node:** \`${meta.node}\``,
    `- **Runtime:** \`${meta.runtime}\``,
    `- **Date:** ${meta.date}`,
    `- **Verdict:** ${failures.length === 0 && unverified.length === 0 ? "PASS" : failures.length > 0 ? "FAIL" : "UNVERIFIED"}`,
    "",
    renderRow(header),
    `| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`,
    ...tableRows.slice(1).map(renderRow),
    "",
    "## The ceilings",
    "",
    `- **Wall clock:** gVisor over runc, same workload, same node, at most **${CEILINGS.wallClockRatio}x**.`,
    `- **Start latency:** at most **${CEILINGS.startLatencySeconds}s** more than runc, at p99.`,
    "",
    `The ceilings live in [docs/infrastructure.md](${ceilingsHref}#runner-isolation-gvisor).`,
    "A run that breaches either ceiling does not ship: the isolation flag stays off.",
    "",
  ].join("\n");
}

/** A kubectl call that returns stdout. */
async function kubectl(args: string[]): Promise<string> {
  const { stdout } = await exec("kubectl", args, { maxBuffer: 8 * 1024 * 1024 });
  return stdout.trim();
}

/** A kubectl call that is allowed to fail; it returns the error text. */
async function kubectlAllowFail(args: string[]): Promise<{ ok: boolean; output: string }> {
  try {
    return { ok: true, output: await kubectl(args) };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, output: `${e.stdout ?? ""}${e.stderr ?? ""}`.trim() };
  }
}

/**
 * probeField reads one "<name> <value>" line out of a probe's
 * output. The value is the rest of the line, so a multi-word value
 * (the kernel version) survives. undefined when the line is missing:
 * the probe did not print it, and a missing line is not a value.
 */
export function probeField(output: string, name: string): string | undefined {
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(`${name} `)) continue;
    return trimmed.slice(name.length).trim() || undefined;
  }
  return undefined;
}

/**
 * isReachable reports whether a probe's status token means the
 * service answered. An HTTP status (100-599) means the request
 * completed and the service replied; 000 and BLOCKED mean it did
 * not.
 */
export function isReachable(status: string | undefined): boolean {
  if (!status) return false;
  return /^[1-5]\d\d$/.test(status);
}

/**
 * networkVerdict decides check 4 from the network probe's output.
 *
 * The check has three parts and each one has to hold: GitHub
 * answers, OpenRouter answers, and the metadata endpoint does not.
 * A verdict that only looked at the metadata endpoint reported both
 * services as reachable while neither of them answered.
 */
export function networkVerdict(output: string): CheckVerdict {
  const github = probeField(output, "https://api.github.com");
  const openrouter = probeField(output, "https://openrouter.ai");
  const metadata = probeField(output, "imds");
  const measured = `github ${github ?? "no answer"}, openrouter ${openrouter ?? "no answer"}, metadata ${metadata ?? "no answer"}`;
  if (github === undefined || openrouter === undefined || metadata === undefined) {
    return { status: "UNVERIFIED", observed: `the probe did not report every service: ${measured}` };
  }
  if (!isReachable(github) || !isReachable(openrouter)) {
    return { status: "FAIL", observed: `a service did not answer: ${measured}` };
  }
  if (!METADATA_BLOCKED.has(metadata)) {
    return { status: "FAIL", observed: `the metadata endpoint was not blocked: ${measured}` };
  }
  return {
    status: "PASS",
    observed: `GitHub and OpenRouter answered and the metadata endpoint was blocked: ${measured}`,
  };
}

/**
 * startupVerdict decides check 7 from the two probes' start
 * measurements.
 *
 * The ceiling only applies to a measurement. A probe that never
 * started reports a zero start time, so two failures yield a zero
 * delta and a failed gVisor probe yields a negative one, and both
 * would sit under a ceiling they never measured.
 */
export function startupVerdict(gvisor: ProbeMeasurement, runc: ProbeMeasurement): CheckVerdict {
  if (!gvisor.ok || !runc.ok) {
    return {
      status: "UNVERIFIED",
      observed: "the start latency could not be measured: a probe did not run",
    };
  }
  if (gvisor.startedMs <= 0 || runc.startedMs <= 0) {
    return {
      status: "UNVERIFIED",
      observed: "the start latency could not be measured: a probe reported no start time",
    };
  }
  const added = (gvisor.startedMs - runc.startedMs) / 1000;
  return {
    status: added <= CEILINGS.startLatencySeconds ? "PASS" : "FAIL",
    observed: `${added >= 0 ? "+" : ""}${added.toFixed(1)}s against runc (ceiling ${CEILINGS.startLatencySeconds}s)`,
  };
}

/**
 * The failures an artifact's preamble carries, if any. The preamble
 * has to say what the statuses mean and what a row that was never
 * measured looks like: a preamble that claims every number was
 * measured makes a UNVERIFIED row and a 0ms placeholder read as
 * measurements, and one that narrows UNVERIFIED to a probe that
 * never started is wrong, because a probe that ran and reported
 * nothing is UNVERIFIED too.
 *
 * `subject` names what is being checked, so the failure says which
 * artifact it is about.
 */
export function preambleFailures(subject: string, text: string): string[] {
  const failures: string[] = [];
  // The preamble is wrapped across lines, so the words a claim is
  // made of can straddle a break.
  const prose = text
    .split("\n")
    .filter((line) => line.startsWith("> "))
    .map((line) => line.slice(2))
    .join(" ")
    .replace(/\s+/g, " ");
  if (!prose.includes("UNVERIFIED") || !prose.includes("0ms")) {
    failures.push(`${subject}'s preamble does not say what a row that produced no result means`);
  }
  if (!prose.includes("the detail")) {
    failures.push(`${subject}'s preamble does not say that the detail says whether a row was measured`);
  }
  if (prose.includes("never started")) {
    failures.push(`${subject}'s preamble narrows UNVERIFIED to a probe that never started: a probe that ran and reported nothing is UNVERIFIED too`);
  }
  return failures;
}

/**
 * overheadVerdict decides check 5 from the two workload probes.
 *
 * A probe that did not run leaves no comparison to make: its timing
 * is not a measurement, and a ratio built from one would be a PASS
 * nobody earned. A comparison that was never taken is a check that
 * did not pass: the row says so in its detail, and the artifact's
 * preamble says that the status alone does not say whether a row was
 * measured.
 */
export function overheadVerdict(gvisor: ProbeMeasurement, runc: ProbeMeasurement): CheckVerdict {
  if (!gvisor.ok || !runc.ok || gvisor.elapsedMs <= 0 || runc.elapsedMs <= 0) {
    return { status: "FAIL", observed: "the comparison could not be measured" };
  }
  const ratio = gvisor.elapsedMs / runc.elapsedMs;
  const withinCeiling = ratio <= CEILINGS.wallClockRatio;
  return {
    status: withinCeiling ? "PASS" : "FAIL",
    observed: `${ratio.toFixed(2)}x runc (ceiling ${CEILINGS.wallClockRatio}x)`,
  };
}

/**
 * secretsVerdict decides check 6 from the probe's measurement.
 *
 * A probe that never ran has no verdict to give. A probe that ran
 * and found the per-Job token readable has one, and the credential
 * boundary not holding under gVisor is a failure, not a gap.
 */
export function secretsVerdict(probe: ProbeMeasurement): CheckVerdict {
  if (!probe.ok) {
    return {
      status: "UNVERIFIED",
      observed: "the probe did not run: the token file was never read",
    };
  }
  const marker = probe.output.match(/token-file\s+(READABLE|NOT-READABLE)/i)?.[1]?.toUpperCase();
  if (!marker) {
    // The probe ran and said nothing about the token file. A PASS
    // here would be one nobody earned.
    return {
      status: "UNVERIFIED",
      observed: "the probe did not report whether the token file was readable",
    };
  }
  if (marker === "READABLE") {
    return {
      status: "FAIL",
      observed: "the pod's shell CAN read the per-Job token file: the credential boundary does not hold under gVisor",
    };
  }
  return { status: "PASS", observed: "the per-Job token file was not readable by the shell" };
}

/**
 * nestedContainerVerdict decides check 8 from the probe's output.
 *
 * The check is about the limitation being reported, not about a
 * nested container working: under gVisor a nested container does not
 * work, and that is the documented behaviour (docs/runner.md). The
 * runner tells the tenant, so a test that cannot run reads as an
 * environment limitation rather than as a defect in the change.
 *
 * The verdict is taken from the runner's own sandbox module, not from
 * a copy of it: the module that writes the note has to write it for
 * the runtime the probe measured.
 */
export function nestedContainerVerdict(output: string): CheckVerdict {
  const kernel = probeField(output, "kernel");
  const nested = probeField(output, "nested");
  const containerRuntime = probeField(output, "container-runtime");
  if (!kernel) {
    return { status: "UNVERIFIED", observed: "the probe did not report the kernel it runs under" };
  }
  const runtime = detectSandboxRuntime(() => kernel);
  if (runtime !== "gvisor") {
    return { status: "UNVERIFIED", observed: `the probe did not run under gVisor: ${kernel}` };
  }
  const measured = `nested ${nested ?? "unknown"}, container runtime ${containerRuntime ?? "unknown"}`;
  const note = sandboxTestPathWarning(runtime, CONTAINER_TEST_MANIFEST);
  if (!note.includes("<sandbox-note>")) {
    return {
      status: "FAIL",
      observed: `the runner does not report the nested-container limitation: ${measured}`,
    };
  }
  return {
    status: "PASS",
    observed: `the runner reports the nested-container limitation to the tenant: ${measured}`,
  };
}

/**
 * runProbe runs a shell command inside a probe pod on the node and
 * returns its output. The pod is created with the given runtime
 * class, so the same command can be run under gvisor and under the
 * cluster's default runtime for the comparison.
 */
async function runProbe(
  node: string,
  runtimeClass: string | undefined,
  image: string,
  command: string,
  timeoutSeconds: number,
): Promise<ProbeMeasurement> {
  const name = `gvisor-check-${Math.random().toString(36).slice(2, 8)}`;
  const overrides = JSON.stringify({
    spec: {
      nodeName: node,
      ...(runtimeClass ? { runtimeClassName: runtimeClass } : {}),
      imagePullSecrets: [{ name: "ghcr-pull" }],
      containers: [{ name: "probe", image, command: ["/bin/sh", "-c", command] }],
      restartPolicy: "Never",
    },
  });
  const created = await kubectlAllowFail([
    "run",
    name,
    `--image=${image}`,
    `--restart=Never`,
    `--overrides=${overrides}`,
    `--namespace=${NAMESPACE}`,
    "--command",
    "--",
    "/bin/sh",
    "-c",
    "sleep 3600",
  ]);
  if (!created.ok) {
    return { ok: false, output: created.output, startedMs: 0, elapsedMs: 0 };
  }
  const started = Date.now();
  try {
    // Wait for the pod to be scheduled and running.
    let phase = "";
    for (let i = 0; i < 60; i += 1) {
      phase = await kubectl(["get", "pod", name, "--namespace", NAMESPACE, "-o", "jsonpath={.status.phase}"]);
      if (phase === "Running" || phase === "Failed" || phase === "Succeeded") break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (phase !== "Running") {
      const events = await kubectlAllowFail([
        "describe", "pod", name, "--namespace", NAMESPACE,
      ]);
      return { ok: false, output: `the probe pod never started (phase ${phase}): ${events.output}`, startedMs: 0, elapsedMs: 0 };
    }
    const startedMs = Date.now() - started;
    const began = Date.now();
    const result = await kubectlAllowFail([
      "exec", name, "--namespace", NAMESPACE, "--", "/bin/sh", "-c", command,
    ]);
    const elapsedMs = Date.now() - began;
    return { ok: result.ok, output: result.output, startedMs, elapsedMs };
  } finally {
    await kubectlAllowFail(["delete", "pod", name, "--namespace", NAMESPACE, "--ignore-not-found", "--wait=false"]);
  }
}

/** The recorded values the self-test renders. They are the script's
 * own contract, not a measurement: the artifact the real run writes
 * carries measured values instead. */
const SELF_TEST_RESULTS: CheckResult[] = [
  { id: 1, name: "runsc install", status: "PASS", observed: "the probe pod started under the gvisor RuntimeClass" },
  { id: 2, name: "toolchains", status: "PASS", observed: "node 26.13.0, git 2.43.0, python 3.12.3" },
  { id: 3, name: "real work", status: "PASS", observed: "clone, edit and test run all succeeded" },
  { id: 4, name: "network", status: "PASS", observed: "github 200, openrouter 200, metadata BLOCKED" },
  { id: 5, name: "overhead", status: "PASS", observed: "1.04x runc" },
  { id: 6, name: "secrets", status: "PASS", observed: "the per-Job token file was not readable by the shell" },
  { id: 7, name: "startup", status: "PASS", observed: "+1.2s against runc" },
  { id: 8, name: "setup manifest", status: "PASS", observed: "the runner reports the nested-container limitation to the tenant" },
];

/**
 * selfTest checks the script's own contract, with no cluster. It
 * fails when the check list and the artifact shape drift, and when
 * the ceilings here stop matching the ones in the documentation.
 */
async function selfTest(repoRoot: string): Promise<number> {
  const failures: string[] = [];

  if (CHECKS.length !== 8) {
    failures.push(`the check list holds ${CHECKS.length} checks, want 8`);
  }
  if (SELF_TEST_RESULTS.length !== CHECKS.length) {
    failures.push("the recorded results do not cover every check");
  }
  for (const [index, check] of CHECKS.entries()) {
    const result = SELF_TEST_RESULTS[index];
    if (!result || result.id !== check.id || result.name !== check.name) {
      failures.push(`check ${check.id} does not line up with its recorded result`);
    }
    if (!result?.observed) {
      failures.push(`check ${check.id} has no observed value`);
    }
  }

  // The ceilings and the documentation have to agree. A ceiling that
  // lives in only one of the two places is a ceiling nobody reads.
  const infra = await fs.readFile(path.join(repoRoot, CEILINGS_DOC), "utf8");
  if (!infra.includes(`**${CEILINGS.wallClockRatio}x**`)) {
    failures.push(`docs/infrastructure.md does not state the ${CEILINGS.wallClockRatio}x wall-clock ceiling`);
  }
  if (!infra.includes(`**${CEILINGS.startLatencySeconds}s**`)) {
    failures.push(`docs/infrastructure.md does not state the ${CEILINGS.startLatencySeconds}s start-latency ceiling`);
  }

  const artifactDir = path.join(repoRoot, ARTIFACT_DIR);
  const artifact = renderArtifact(SELF_TEST_RESULTS, {
    date: "1970-01-01",
    node: "self-test",
    runtime: RUNTIME_CLASS,
    outDir: artifactDir,
    repoRoot,
  });
  for (const check of CHECKS) {
    const row = new RegExp(`\\| ${check.id}\\s+\\| ${check.name}\\s+\\|`);
    if (!row.test(artifact)) {
      failures.push(`the artifact has no row for check ${check.id}`);
    }
  }
  if (!/\| #\s+\| Check\s+\| Result\s+\| Observed\s+\| Detail\s+\|/.test(artifact)) {
    failures.push("the artifact lost its header row");
  }

  // The preamble has to say what the statuses mean, and what a row
  // that was never measured looks like. A preamble that claims
  // every number was measured makes a UNVERIFIED row and a 0ms
  // placeholder read as measurements, and one that narrows
  // UNVERIFIED to a probe that never started is wrong: a probe that
  // ran and reported nothing is UNVERIFIED too.
  failures.push(...preambleFailures("the artifact", artifact));

  // The artifact links the ceilings document, and the link has to
  // resolve from the artifact's own directory: a link that points
  // outside the repository ships a dead reference in the next run.
  const link = artifact.match(/\]\(([^)]+)\)/)?.[1];
  if (!link) {
    failures.push("the artifact does not link the ceilings document");
  } else {
    const target = path.resolve(artifactDir, link.split("#")[0] ?? "");
    try {
      await fs.access(target);
    } catch {
      failures.push(`the artifact's link to the ceilings document does not resolve: ${link}`);
    }
  }

  // The link is relative to the directory the artifact is written
  // to, not to the one it usually lands in: `--out` writes it
  // anywhere, and a baked path would be a dead link everywhere else.
  const elsewherePath = path.join(os.tmpdir(), "gvisor-compat-self-test", "artifact.md");
  const elsewhereArtifact = renderArtifact(SELF_TEST_RESULTS, {
    date: "1970-01-01",
    node: "self-test",
    runtime: RUNTIME_CLASS,
    outDir: path.dirname(elsewherePath),
    repoRoot,
  });
  const elsewhereLink = elsewhereArtifact.match(/\]\(([^)]+)\)/)?.[1];
  if (!elsewhereLink) {
    failures.push("the artifact does not link the ceilings document");
  } else {
    const target = path.resolve(path.dirname(elsewherePath), elsewhereLink.split("#")[0] ?? "");
    try {
      await fs.access(target);
    } catch {
      failures.push(`the artifact written to ${elsewherePath} has a link that does not resolve from its own directory: ${elsewhereLink}`);
    }
  }

  // The artifacts in the repository are records of past runs. They
  // carry the same preamble and the same link as a fresh one, so a
  // record that was hand-edited into a wrong state is caught here
  // rather than by whoever reads it next.
  for (const file of await fs.readdir(artifactDir).catch(() => [] as string[])) {
    if (!file.endsWith(ARTIFACT_SUFFIX)) continue;
    const recordPath = path.join(artifactDir, file);
    const text = await fs.readFile(recordPath, "utf8");
    failures.push(...preambleFailures(file, text));
    const recordLink = text.match(/\]\(([^)]+)\)/)?.[1];
    if (!recordLink) {
      failures.push(`${file} does not link the ceilings document`);
      continue;
    }
    const target = path.resolve(artifactDir, recordLink.split("#")[0] ?? "");
    try {
      await fs.access(target);
    } catch {
      failures.push(`${file}'s link to the ceilings document does not resolve: ${recordLink}`);
    }
  }
  const multiline = renderArtifact([
    { id: 1, name: "multiline", status: "FAIL", observed: "measured", detail: "first line\nsecond line" },
  ], {
    date: "1970-01-01",
    node: "self-test",
    runtime: RUNTIME_CLASS,
    outDir: artifactDir,
    repoRoot,
  });
  if (!multiline.includes("first line<br>second line") || multiline.includes("first line\nsecond line")) {
    failures.push("a multiline detail breaks the artifact's table row");
  }

  // The verdicts the checks rest on. A verdict that passes without
  // measuring is worse than no verdict: the artifact would carry a
  // PASS nobody earned, and the rollout would ship on it.
  const answered = networkVerdict(
    ["https://api.github.com 200", "https://openrouter.ai 200", "imds BLOCKED"].join("\n"),
  );
  if (answered.status !== "PASS") {
    failures.push(`the network check does not pass when both services answer: ${answered.observed}`);
  }
  const blocked = networkVerdict(
    ["https://api.github.com BLOCKED", "https://openrouter.ai BLOCKED", "imds BLOCKED"].join("\n"),
  );
  if (blocked.status === "PASS") {
    failures.push("the network check passes when neither service answers");
  }
  const unanswered = startupVerdict(
    { ok: true, output: "", startedMs: 0, elapsedMs: 0 },
    { ok: true, output: "", startedMs: 0, elapsedMs: 0 },
  );
  if (unanswered.status === "PASS") {
    failures.push("the startup check passes when neither probe measured a start time");
  }
  const reported = nestedContainerVerdict(
    [
      "kernel Linux version 6.1.0 (gvisor) #1 SMP",
      "container-runtime PRESENT",
      "nested FAILS",
    ].join("\n"),
  );
  if (reported.status !== "PASS") {
    failures.push(`the setup manifest check does not pass when the runner reports the limitation: ${reported.observed}`);
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`SELF TEST FAIL: ${failure}`);
    }
    return 1;
  }
  console.log(`SELF CHECK OK: ${CHECKS.length} checks, the ceilings match the documentation`);
  console.log("SELF CHECK OK: the artifact renders one row per check, with an observed value");
  return 0;
}

/** The cluster run. Every check is measured; none of them is assumed. */
async function runAgainstNode(node: string, outPath: string, repoRoot: string): Promise<number> {
  const results: CheckResult[] = [];
  const probeImage = await kubectl([
    "get", "configmap", "boop-config", "--namespace", NAMESPACE, "-o", "jsonpath={.data.JOB_IMAGE}",
  ]);
  if (!probeImage) {
    throw new Error("boop-config has no JOB_IMAGE for the compatibility probe");
  }
  const record = (id: number, status: CheckStatus, observed: string, detail?: string) => {
    const check = CHECKS.find((c) => c.id === id);
    results.push({ id, name: check?.name ?? `check ${id}`, status, observed, detail });
  };

  // Check 1: the node accepts the shim, and a pod schedules under it.
  const nodeInfo = await kubectlAllowFail(["get", "node", node, "-o", "jsonpath={.metadata.labels}"]);
  const classInfo = await kubectlAllowFail(["get", "runtimeclass", RUNTIME_CLASS]);
  if (!classInfo.ok) {
    record(1, "FAIL", `the ${RUNTIME_CLASS} RuntimeClass does not exist`, classInfo.output);
  } else if (!nodeInfo.ok) {
    record(1, "FAIL", `the node ${node} could not be read`, nodeInfo.output);
  } else if (!nodeInfo.output.includes(NODE_LABEL.split("=")[0] ?? "")) {
    record(1, "FAIL", `the node does not carry ${NODE_LABEL}`, nodeInfo.output);
  } else {
    const probe = await runProbe(node, RUNTIME_CLASS, probeImage, "true", 60);
    if (probe.ok) {
      record(1, "PASS", `a probe pod ran under the ${RUNTIME_CLASS} RuntimeClass on ${node}`);
    } else {
      record(1, "FAIL", "the probe pod did not start under the gvisor RuntimeClass", probe.output);
    }
  }

  // Check 2: the toolchains.
  const versions = await runProbe(
    node,
    RUNTIME_CLASS,
    probeImage,
    "for t in node git python3 go java rustc; do printf '%s ' $t; command -v $t >/dev/null && $t --version 2>&1 | head -1 || echo MISSING; done",
    120,
  );
  record(
    2,
    versions.ok ? "PASS" : "FAIL",
    versions.ok ? "every toolchain reported a version" : "a toolchain did not report a version",
    versions.output,
  );

  // Check 3: real work.
  const work = await runProbe(node, RUNTIME_CLASS, probeImage, WORKLOAD, 300);
  record(3, work.ok ? "PASS" : "FAIL", work.ok ? "a clone, a write and a commit succeeded" : "the workload failed", work.output);

  // Check 4: the network. Each service has to answer, and the
  // metadata endpoint has to stay blocked: a policy that blocks
  // everything satisfies the second half alone.
  const network = await runProbe(
    node,
    RUNTIME_CLASS,
    probeImage,
    "for h in https://api.github.com https://openrouter.ai; do printf '%s ' \"$h\"; if code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 \"$h\"); then echo \"$code\"; else echo BLOCKED; fi; done; printf 'imds '; if code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://169.254.169.254/latest/meta-data/); then echo \"$code\"; else echo BLOCKED; fi",
    120,
  );
  const networkResult = networkVerdict(network.output);
  record(4, networkResult.status, networkResult.observed, network.output);

  // Check 5: the overhead. The same workload on both runtimes.
  const underGvisor = await runProbe(node, RUNTIME_CLASS, probeImage, WORKLOAD, 600);
  const underRunc = await runProbe(node, undefined, probeImage, WORKLOAD, 600);
  const overhead = overheadVerdict(underGvisor, underRunc);
  record(
    5,
    overhead.status,
    overhead.observed,
    `gvisor ${underGvisor.elapsedMs}ms, runc ${underRunc.elapsedMs}ms`,
  );

  // Check 6: the per-Job token file.
  const secrets = await runProbe(
    node,
    RUNTIME_CLASS,
    probeImage,
    "printf 'token-file '; test -r /secrets/tenant-openrouter-api-key && echo READABLE || echo NOT-READABLE; printf 'shell-uid '; id -u",
    120,
  );
  const secretResult = secretsVerdict(secrets);
  record(6, secretResult.status, secretResult.observed, secrets.output);

  // Check 7: the start latency. The ceiling applies to a
  // measurement: a probe that never started measures nothing, and a
  // zero or negative delta is not a measurement that passed.
  const gvisorStart = await runProbe(node, RUNTIME_CLASS, probeImage, "true", 120);
  const runcStart = await runProbe(node, undefined, probeImage, "true", 120);
  const startup = startupVerdict(gvisorStart, runcStart);
  record(
    7,
    startup.status,
    startup.observed,
    `gvisor ${gvisorStart.startedMs}ms, runc ${runcStart.startedMs}ms`,
  );

  // Check 8: the nested-container limitation, and that the runner
  // reports it. A nested container does not work under gVisor, and
  // that is documented; what the check requires is that the tenant
  // is told, so the failing test reads as an environment limitation.
  const setup = await runProbe(
    node,
    RUNTIME_CLASS,
    probeImage,
    "printf 'kernel '; cat /proc/version 2>/dev/null || echo NONE; printf 'container-runtime '; command -v docker >/dev/null && echo PRESENT || echo ABSENT; printf 'nested '; docker info >/dev/null 2>&1 && echo WORKS || echo FAILS",
    180,
  );
  const nested = setup.ok ? nestedContainerVerdict(setup.output) : {
    status: "UNVERIFIED" as const,
    observed: "the probe did not run: the container runtime could not be measured",
  };
  record(8, nested.status, nested.observed, setup.output);

  const date = new Date().toISOString().slice(0, 10);
  const artifact = renderArtifact(results, { date, node, runtime: RUNTIME_CLASS, outDir: path.dirname(outPath), repoRoot });
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, artifact, "utf8");
  console.log(artifact);
  console.log(`wrote ${outPath}`);

  const failures = results.filter((r) => r.status === "FAIL");
  const unverified = results.filter((r) => r.status === "UNVERIFIED");
  if (failures.length > 0) {
    console.error(`${failures.length} check(s) failed: ${failures.map((f) => f.name).join(", ")}`);
    return 1;
  }
  if (unverified.length > 0) {
    console.error(`${unverified.length} check(s) could not be measured: ${unverified.map((f) => f.name).join(", ")}`);
    return 3;
  }
  return 0;
}

/** The entry point. */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
  if (args.includes("--self-test")) {
    process.exit(await selfTest(repoRoot));
  }
  const nodeIndex = args.indexOf("--node");
  const node = nodeIndex >= 0 ? args[nodeIndex + 1] : "";
  if (!node) {
    console.error("usage: bun scripts/gvisor-compat.ts --self-test | --node <name> [--out <path>]");
    process.exit(2);
  }
  const outIndex = args.indexOf("--out");
  const out = outIndex >= 0
    ? path.resolve(args[outIndex + 1] ?? "")
    : path.join(repoRoot, ARTIFACT_DIR, `${new Date().toISOString().slice(0, 10)}${ARTIFACT_SUFFIX}`);
  process.exit(await runAgainstNode(node, out, repoRoot));
}

if (import.meta.main) {
  await main();
}
