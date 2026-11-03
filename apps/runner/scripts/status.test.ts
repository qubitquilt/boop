// Tests for the preflight status (scripts/status.ts).
//
// Contract:
//   - keys reflect what's on disk / in env (OPENROUTER_API_KEY,
//     SKILL.md, agents.yaml presence)
//   - model rows resolve through the runner's real loader, and
//     source attribution is correct: env > agents.yaml > default
//   - the expert pool lists registry experts plus any
//     env-introduced expert keys
//   - the classifier row is informational (global model, no
//     per-agent override)

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { collectPreflight, formatPreflight, scopeMismatch } from "./status.ts";

async function fakeConfigSrc(withAgents: string | null): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "boop-status-"));
  const boopDir = path.join(root, "skills", "boop");
  await fs.mkdir(boopDir, { recursive: true });
  await fs.writeFile(path.join(boopDir, "SKILL.md"), "# skill");
  if (withAgents !== null) {
    await fs.writeFile(path.join(boopDir, "agents.yaml"), withAgents);
  }
  return root;
}

const GLOBAL = "openrouter/auto";

import type { PreflightStatus } from "./status.ts";
const keyRow = (s: PreflightStatus, name: string) => s.keys.find((k) => k.name === name);
const modelRow = (s: PreflightStatus, site: string) => s.modelRows.find((r) => r.site === site);

test("preflight: bare mount, no env overrides — everything resolves to the global default", async () => {
  const configSrc = await fakeConfigSrc(null);
  const status = await collectPreflight({ configSrc, env: { OPENROUTER_API_KEY: "k" }, globalModel: GLOBAL });

  assert.equal(keyRow(status, "OPENROUTER_API_KEY")?.ok, true);
  assert.equal(keyRow(status, "skill mount (SKILL.md)")?.ok, true);
  assert.match(keyRow(status, "agents.yaml")?.detail ?? "", /absent/);
  assert.equal(status.agentsFile.present, false);

  for (const site of ["walkthrough", "narrator", "ste_polisher"]) {
    const r = status.modelRows.find((x) => x.site === site);
    assert.equal(r?.model, GLOBAL);
    assert.equal(r?.modelSource, "default");
    assert.equal(r?.temperature, null);
    assert.equal(r?.temperatureSource, "default");
  }
  // The preflight expert pool is pinned by name, not by count: the
  // pin fails on a dropped lens, an added lens, and a swapped lens
  // (same count, different names). One deliberate edit per catalog
  // change — that edit is this contract moving. (The generated index
  // is byte-checked against the .md sources in CI; this pin is the
  // preflight side of that same contract.)
  const expertSites = status.modelRows.filter((r) => r.site.startsWith("expert:")).map((r) => r.site);
  const wantExperts = [
    "api-surface",
    "assertion-intent",
    "clarity-patterns",
    "complexity-hotspots",
    "composition-tests",
    "conditional-dispatch",
    "conditional-test-absence",
    "coupled-constants",
    "coupled-invariants",
    "cross-module-coupling",
    "dependency-testability",
    "doc-accuracy",
    "error-categorization",
    "error-info-hygiene",
    "factory-closure-capture",
    "infra-boundaries",
    "magic-values",
    "mixed-responsibilities",
    "module-cohesion",
    "naming-clarity",
    "naming-consistency",
    "recovery-resilience",
    "regex-literals",
    "scenario-walk",
    "silent-fallbacks",
    "substitutability",
    "test-gap-taxonomy",
    "threading-cancellation",
    "unhandled-failures",
  ].map((n) => `expert:${n}`).sort();
  assert.deepEqual([...expertSites].sort(), wantExperts);
  await fs.rm(configSrc, { recursive: true, force: true });
});

test("preflight: agents.yaml values attribute to the file layer", async () => {
  const yaml = [
    "walkthrough:",
    "  model: deepseek/deepseek-v4-flash-0731",
    "  temperature: 0.2",
    "experts:",
    "  silent-fallbacks:",
    "    model: z-ai/glm-5.2",
  ].join("\n");
  const configSrc = await fakeConfigSrc(yaml);
  const status = await collectPreflight({ configSrc, env: { OPENROUTER_API_KEY: "k" }, globalModel: GLOBAL });

  const wt = status.modelRows.find((r) => r.site === "walkthrough");
  assert.equal(wt?.model, "deepseek/deepseek-v4-flash-0731");
  assert.equal(wt?.modelSource, "agents.yaml");
  assert.equal(wt?.temperature, 0.2);
  assert.equal(wt?.temperatureSource, "agents.yaml");

  const rh = status.modelRows.find((r) => r.site === "expert:silent-fallbacks");
  assert.equal(rh?.model, "z-ai/glm-5.2");
  assert.equal(rh?.modelSource, "agents.yaml");
  assert.equal(rh?.temperature, null, "unset temp falls to model default");
  assert.equal(rh?.temperatureSource, "default");

  // Narrator untouched by the file → global default.
  const narrator = status.modelRows.find((r) => r.site === "narrator");
  assert.equal(narrator?.modelSource, "default");
  await fs.rm(configSrc, { recursive: true, force: true });
});

test("preflight: BOOP_AGENT_* env vars win over agents.yaml", async () => {
  const yaml = [
    "narrator:",
    "  model: z-ai/glm-5.2",
    "  temperature: 0.3",
    "experts:",
    "  assertion-intent:",
    "    model: tencent/hy3",
  ].join("\n");
  const configSrc = await fakeConfigSrc(yaml);
  const status = await collectPreflight({
    configSrc,
    env: {
      OPENROUTER_API_KEY: "k",
      BOOP_AGENT_NARRATOR_MODEL: "anthropic/claude-3.5-sonnet",
      BOOP_AGENT_EXPERT_ASSERTION_INTENT_TEMPERATURE: "0.5",
    },
    globalModel: GLOBAL,
  });

  const narrator = status.modelRows.find((r) => r.site === "narrator");
  assert.equal(narrator?.model, "anthropic/claude-3.5-sonnet");
  assert.equal(narrator?.modelSource, "env");
  assert.equal(narrator?.temperature, 0.3, "file temp survives when env only overrides model");
  assert.equal(narrator?.temperatureSource, "agents.yaml");

  const tq = status.modelRows.find((r) => r.site === "expert:assertion-intent");
  assert.equal(tq?.model, "tencent/hy3", "file model survives when env only overrides temp");
  assert.equal(tq?.modelSource, "agents.yaml");
  assert.equal(tq?.temperature, 0.5);
  assert.equal(tq?.temperatureSource, "env");
  await fs.rm(configSrc, { recursive: true, force: true });
});

test("preflight: env can introduce an expert key that is not in agents.yaml or the registry", async () => {
  const configSrc = await fakeConfigSrc(null);
  const status = await collectPreflight({
    configSrc,
    env: {
      OPENROUTER_API_KEY: "k",
      BOOP_AGENT_EXPERT_SECURITY_AUDIT_MODEL: "openai/gpt-5-mini",
    },
    globalModel: GLOBAL,
  });
  const rowX = status.modelRows.find((r) => r.site === "expert:security-audit");
  assert.ok(rowX, "env-introduced expert listed");
  assert.equal(rowX?.model, "openai/gpt-5-mini");
  assert.equal(rowX?.modelSource, "env");
  await fs.rm(configSrc, { recursive: true, force: true });
});

test("preflight: missing key + classifier row shape", async () => {
  const configSrc = await fakeConfigSrc(null);
  const status = await collectPreflight({ configSrc, env: {}, globalModel: GLOBAL });
  assert.equal(keyRow(status, "OPENROUTER_API_KEY")?.ok, false);
  assert.match(keyRow(status, "OPENROUTER_API_KEY")?.detail ?? "", /MISSING/);
  assert.equal(status.keys.every((k) => k.ok === false ? k.name === "OPENROUTER_API_KEY" : true), true);

  const cls = status.modelRows.find((r) => r.site === "classifier");
  assert.equal(cls?.model, GLOBAL);
  assert.equal(cls?.modelSource, "default");
  assert.equal(cls?.temperature, null);
  await fs.rm(configSrc, { recursive: true, force: true });
});

test("formatPreflight: stable, aligned lines", async () => {
  const configSrc = await fakeConfigSrc(null);
  const status = await collectPreflight({ configSrc, env: { OPENROUTER_API_KEY: "k" }, globalModel: GLOBAL });
  const lines = formatPreflight(status);
  assert.ok(lines[0].startsWith("ok  OPENROUTER_API_KEY"));
  assert.ok(lines.some((l) => l.includes("resolved models")));
  // The models section aligns site names with padEnd.
  const rowLine = lines.find((l) => l.includes("walkthrough"));
  assert.match(rowLine ?? "", /openrouter\/auto \(default\)/);
  assert.match(rowLine ?? "", /temp=model default/);
  await fs.rm(configSrc, { recursive: true, force: true });
});

// The scope gate (status.ts:scopeMismatch). It is the check that
// keeps a review from grading the wrong files: the staged range's
// file count against the PR's own count from the API.
test("scopeMismatch: a range far wider than the PR is a mismatch", () => {
  // The 2026-10-21 case: a 14-file PR staged as 10,801 files.
  assert.equal(scopeMismatch(10801, 14), true);
  assert.equal(scopeMismatch(9477, 14), true);
});

test("scopeMismatch: a range that matches the PR is not a mismatch", () => {
  assert.equal(scopeMismatch(14, 14), false);
  assert.equal(scopeMismatch(13, 14), false);
  // The range is narrower than the PR — the selector's own
  // exclusions (binary, secret, too_large) can do that.
  assert.equal(scopeMismatch(9, 14), false);
});

test("scopeMismatch: an all-renames PR is not a mismatch", () => {
  // The local count is taken with --no-renames, so a renamed file
  // counts twice where GitHub counts it once. Every file renamed
  // is exactly 2x — and the comparison is strict, so it passes.
  assert.equal(scopeMismatch(28, 14), false);
  assert.equal(scopeMismatch(29, 14), true);
});

test("scopeMismatch: an unknown or empty GitHub count is not a mismatch", () => {
  assert.equal(scopeMismatch(100, null), false);
  assert.equal(scopeMismatch(100, undefined), false);
  assert.equal(scopeMismatch(100, 0), false);
  assert.equal(scopeMismatch(100, Number.NaN), false);
});
