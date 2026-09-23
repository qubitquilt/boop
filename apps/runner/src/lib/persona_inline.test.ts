// Tests for the BOOP-273d per-tenant inline config wiring
// (2026-09-16 review, B1): the receiver inlines the tenant's
// persona / models / default_skill_set / custom_skills docs as
// Job env vars; the runner consumes each at its seam.

import { test } from "node:test";
import assert from "node:assert/strict";

import { renderPersonaDoc } from "./openrouter/prompt.ts";
import { parseCustomSkillsDoc, runExperts, selectSkills } from "./experts.ts";
import { applyInlineModelsDoc, type AgentSettings } from "./agents_config.ts";
import { loadConfig } from "./config.ts";

const noopLog = () => {};

// --- renderPersonaDoc -----------------------------------------------------

test("renderPersonaDoc: flattens the tenant persona document into persona markdown", () => {
  const raw = JSON.stringify({
    name: "Boop",
    voice: "deadpan terrier: dry, terse, evidence-first",
    signature: "🐾 B.",
    vocabulary: ["sniff", "paws"],
    sample_lines: {
      tldr_openers: ["Ruh-roh.", "Sniff sniff..."],
      praise_openers: ["Who's a good PR?"],
      closing_emotes: ["*wags tail*"],
    },
  });
  const out = renderPersonaDoc(raw);
  assert.ok(out, "a well-formed doc renders");
  assert.match(out, /# Boop's bark/);
  assert.match(out, /deadpan terrier/);
  assert.match(out, /## TL;DR openers/);
  assert.match(out, /- "Ruh-roh\."/);
  assert.match(out, /## Closing flourish/);
  assert.match(out, /Signature: 🐾 B\./);
});

test("renderPersonaDoc: corrupt or contentless documents return null", () => {
  assert.equal(renderPersonaDoc("{not json"), null);
  assert.equal(renderPersonaDoc(`"bare string"`), null);
  assert.equal(renderPersonaDoc(`{}`), null);
  assert.equal(renderPersonaDoc(JSON.stringify([])), null);
});

test("renderPersonaDoc: a voice-only document is usable content", () => {
  const out = renderPersonaDoc(JSON.stringify({ voice: "terse and kind" }));
  assert.ok(out);
  assert.match(out, /terse and kind/);
});

// --- parseCustomSkillsDoc + panel plumbing --------------------------------

test("parseCustomSkillsDoc: decodes {name, prompt} entries and skips junk", () => {
  const { skills, error } = parseCustomSkillsDoc(
    JSON.stringify([
      { name: "perf-sniffer", prompt: "check allocation paths" },
      { name: "", prompt: "junk" },
      { name: "no-prompt" },
      { prompt: "no name" },
    ]),
  );
  assert.equal(error, "");
  assert.deepEqual(skills, { "perf-sniffer": "check allocation paths" });

  assert.equal(parseCustomSkillsDoc("{bad").error, "not valid JSON");
  assert.equal(parseCustomSkillsDoc("{}").error, "not a JSON array of {name, prompt}");
  assert.deepEqual(parseCustomSkillsDoc(null).skills, {});
  assert.equal(parseCustomSkillsDoc(null).error, "");
});

test("runExperts dispatches a tenant custom skill through expertOverrides", async () => {
  // The custom skill is not in the registry, so defaultExpert
  // must consult deps.expertOverrides BEFORE the registry throw.
  // The stubbed callOpenRouter never fires — the override fn
  // wins — and the finding flows back with the skill name.
  const findings = [
    { id: "custom-1", expert: "tenant-custom", severity: "optional", title: "t", body: "b" },
  ];
  const deps = {
    fs: { readFile: async () => "" },
    log: () => {},
    errlog: () => {},
    expertOverrides: {
      "tenant-custom": async () => ({ findings }),
    },
    paths: { repoDir: "/work/repo", configSrc: "/cfg" },
  } as never;
  const result = await runExperts(["tenant-custom"], {} as never, deps, {});
  assert.deepEqual(result.failed, []);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].expert, "tenant-custom");
});

test("selectSkills caps the classifier panel at MAX_DISPATCH_SKILLS", () => {
  assert.equal(selectSkills(["a", "b", "c", "d", "e"]).length, 3);
});

// --- applyInlineModelsDoc -------------------------------------------------

const baseSettings = {
  walkthrough: { model: null, temperature: null },
  narrator: { model: "base/narrator", temperature: null },
  ste_polisher: { model: null, temperature: null },
  experts: {},
} as AgentSettings;

test("applyInlineModelsDoc: maps known stages and treats other names as skills", () => {
  const { settings, entries } = applyInlineModelsDoc(
    baseSettings,
    JSON.stringify([
      { stage: "narrator", model: "tenant/narrator", temperature: 0.1 },
      { stage: "regression-hunter", model: "tenant/regression" },
    ]),
  );
  assert.equal(entries, 3);
  assert.equal(settings.narrator.model, "tenant/narrator");
  assert.equal(settings.narrator.temperature, 0.1);
  assert.equal(settings.experts["regression-hunter"].model, "tenant/regression");
  // Untouched role keeps its base value.
  assert.equal(settings.walkthrough.model, null);
});

test("applyInlineModelsDoc: corrupt doc is inert (entries = -1), base settings preserved", () => {
  const { entries, settings } = applyInlineModelsDoc(baseSettings, "{bad");
  assert.equal(entries, -1);
  assert.equal(settings.narrator.model, "base/narrator");
});

// --- loadConfig surfaces the inline env vars ------------------------------

test("loadConfig: the four inline docs land as raw strings", () => {
  const cfg = loadConfig({
    PR_OWNER: "a", PR_REPO: "b", PR_NUMBER: "1",
    PR_HEAD_SHA: "s", PR_BASE_REF: "main",
    BOOP_PERSONA_JSON: '{"name":"Boop"}',
    BOOP_MODELS_JSON: "[]",
    BOOP_DEFAULT_SKILL_SET_JSON: '["silent-fallbacks"]',
    BOOP_CUSTOM_SKILLS_JSON: "[]",
  } as NodeJS.ProcessEnv);
  assert.equal(cfg.personaJson, '{"name":"Boop"}');
  assert.equal(cfg.modelsJson, "[]");
  assert.equal(cfg.defaultSkillSetJson, '["silent-fallbacks"]');
  assert.equal(cfg.customSkillsJson, "[]");
  // Absent vars → null (built-in defaults apply).
  const bare = loadConfig({
    PR_OWNER: "a", PR_REPO: "b", PR_NUMBER: "1",
    PR_HEAD_SHA: "s", PR_BASE_REF: "main",
  } as NodeJS.ProcessEnv);
  assert.equal(bare.personaJson, null);
  assert.equal(bare.modelsJson, null);
  assert.equal(bare.defaultSkillSetJson, null);
  assert.equal(bare.customSkillsJson, null);
});

test("BOOP-291f: the persona bundle siblings ride the env", () => {
  const cfg = loadConfig({
    PR_OWNER: "a", PR_REPO: "b", PR_NUMBER: "1",
    PR_HEAD_SHA: "s", PR_BASE_REF: "main",
    BOOP_PERSONA_JSON: '{"name":"Boop"}',
    BOOP_PERSONA_ADDENDUM_JSON: '{"notes":"deadpan"}',
    BOOP_PERSONA_SLUG: "lighthearted",
  } as NodeJS.ProcessEnv);
  assert.equal(cfg.personaJson, '{"name":"Boop"}');
  assert.equal(cfg.personaAddendumJson, '{"notes":"deadpan"}');
  assert.equal(cfg.personaSlug, "lighthearted");
  const bare = loadConfig({
    PR_OWNER: "a", PR_REPO: "b", PR_NUMBER: "1",
    PR_HEAD_SHA: "s", PR_BASE_REF: "main",
  } as NodeJS.ProcessEnv);
  assert.equal(bare.personaAddendumJson, null);
  assert.equal(bare.personaSlug, null);
});
