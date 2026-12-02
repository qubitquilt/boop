// Tests for the BOOP-30 per-tenant inline config wiring
// (2026-09-16 review, B1): the receiver inlines the tenant's
// persona / models / default_skill_set / custom_skills docs as
// Job env vars; the runner consumes each at its seam.

import { test } from "node:test";
import assert from "node:assert/strict";

import { renderPersonaDoc } from "./openrouter/prompt.ts";
import { makeCustomExpert, parseCustomSkillsDoc, runExperts, selectSkills } from "./experts.ts";
import { MAX_DISPATCH_SKILLS, SKILL_NAMES } from "./experts/registry.ts";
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
    },
  });
  const out = renderPersonaDoc(raw);
  assert.ok(out, "a well-formed doc renders");
  assert.match(out, /# Boop's bark/);
  assert.match(out, /deadpan terrier/);
  assert.match(out, /## TL;DR openers/);
  assert.match(out, /- "Ruh-roh\."/);
  assert.ok(
    !out.includes("Closing flourish"),
    "the closing-flourish section is gone",
  );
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
  const { lenses, error } = parseCustomSkillsDoc(
    JSON.stringify([
      { name: "perf-sniffer", prompt: "check allocation paths" },
      { name: "", prompt: "junk" },
      { name: "no-prompt" },
      { prompt: "no name" },
    ]),
  );
  assert.equal(error, "");
  // The parser builds a null-prototype map (GH-956), so spread it
  // into a plain object before comparing shapes.
  assert.deepEqual({ ...lenses }, {
    "perf-sniffer": { name: "perf-sniffer", prompt: "check allocation paths" },
  });

  const badJson = parseCustomSkillsDoc("{bad");
  const notArray = parseCustomSkillsDoc("{}");
  const nullDoc = parseCustomSkillsDoc(null);
  assert.equal(badJson.error, "not valid JSON");
  assert.equal(notArray.error, "not a JSON array of {name, prompt}");
  assert.equal(nullDoc.error, "");
  for (const doc of [badJson, notArray, nullDoc]) {
    assert.equal(Object.getPrototypeOf(doc.lenses), null);
    assert.deepEqual(Object.keys(doc.lenses), []);
  }
});

// BOOP-341: the v2 first-class per-lens model/temperature ride
// the parsed entry, so makeCustomExpert can honor them without
// re-reading the document.
test("parseCustomSkillsDoc: carries the v2 per-lens model and temperature", () => {
  const { lenses, error } = parseCustomSkillsDoc(
    JSON.stringify([
      { name: "pinned", prompt: "body", model: "anthropic/claude-sonnet-4", temperature: 0.7 },
      { name: "model-only", prompt: "body", model: "  openai/gpt-5  " },
      // Wrong-typed and out-of-band overrides fall through to the
      // inherited setting rather than pinning a broken call. The
      // receiver rejects both on write; this guards a hand-built
      // BOOP_CUSTOM_SKILLS_JSON.
      { name: "bad-model", prompt: "body", model: 42 },
      { name: "blank-model", prompt: "body", model: "   " },
      { name: "bad-temp", prompt: "body", temperature: "hot" },
      { name: "hot-temp", prompt: "body", temperature: 2.5 },
      // `null` is what a NaN actually serializes to — JSON has no NaN
      // literal, so an inbound document can only carry null, a string,
      // or a number here. This pins the null case the wire can really
      // deliver; an earlier version of this fixture wrote
      // `Number.NaN` and silently tested null while claiming to pin a
      // NaN parse path that cannot exist.
      { name: "null-temp", prompt: "body", temperature: null },
    ]),
  );
  assert.equal(error, "");
  assert.deepEqual(lenses["pinned"], {
    name: "pinned",
    prompt: "body",
    model: "anthropic/claude-sonnet-4",
    temperature: 0.7,
  });
  // Trimmed on the way in — the model id goes straight to the API.
  assert.equal(lenses["model-only"].model, "openai/gpt-5");
  for (const name of ["bad-model", "blank-model", "bad-temp", "hot-temp", "null-temp"]) {
    assert.equal("model" in lenses[name], false, `${name} must not carry a model`);
    assert.equal("temperature" in lenses[name], false, `${name} must not carry a temperature`);
  }
});

// BOOP-341: duplicate names collapse last-wins, matching migrateV34
// so a row normalized by the migration dispatches the same entry the
// runner would have picked before it.
test("parseCustomSkillsDoc: duplicate names keep the last entry", () => {
  const { lenses } = parseCustomSkillsDoc(
    JSON.stringify([
      { name: "dup", prompt: "first" },
      { name: "dup", prompt: "second" },
      { name: " dup ", prompt: "third" },
    ]),
  );
  assert.equal(Object.keys(lenses).length, 1);
  assert.equal(lenses["dup"].prompt, "third");
});

// GH-956: a plain `{}` routes `lenses["__proto__"] = lens` through
// the inherited setter, so the lens changes the map's prototype
// instead of becoming a dispatchable key. The null-prototype map
// keeps the name as an ordinary own property — and last-wins still
// applies to it.
test("parseCustomSkillsDoc: keeps a __proto__-named lens as an own key", () => {
  const { lenses, error } = parseCustomSkillsDoc(
    JSON.stringify([
      { name: "__proto__", prompt: "first body" },
      { name: "__proto__", prompt: "second body" },
    ]),
  );
  assert.equal(error, "");
  assert.equal(Object.getPrototypeOf(lenses), null);
  assert.equal(Object.prototype.hasOwnProperty.call(lenses, "__proto__"), true);
  assert.deepEqual(Object.keys(lenses), ["__proto__"]);
  assert.equal(lenses["__proto__"].name, "__proto__");
  assert.equal(lenses["__proto__"].prompt, "second body");
});

test("parseCustomSkillsDoc output dispatches through the expertOverrides seam", async () => {
  // This isolates the parser-to-runExperts seam by constructing
  // deps.expertOverrides directly. Production runReview assembly and
  // execution are covered by the GH-956 run() test in index.test.ts,
  // stacked on GH-953 (#954). Before GH-956 the parser dropped the lens,
  // so the map was empty and runExperts threw "unknown expert: __proto__".
  const { lenses } = parseCustomSkillsDoc(
    JSON.stringify([{ name: "__proto__", prompt: "check the prototype chain" }]),
  );
  const expertOverrides = Object.fromEntries(
    Object.values(lenses).map((lens) => [lens.name, makeCustomExpert(lens)]),
  );
  assert.equal(
    Object.prototype.hasOwnProperty.call(expertOverrides, "__proto__"),
    true,
    "the override map must carry __proto__ as an own key",
  );

  let calls = 0;
  const deps = {
    fs: { readFile: async () => "contract body" },
    log: () => {},
    errlog: () => {},
    env: {},
    paths: { repoDir: "/work/repo", configSrc: "/cfg" },
    expertOverrides,
    callOpenRouter: async () => {
      calls++;
      return {
        text: JSON.stringify({
          findings: [
            {
              id: "proto-lens-1",
              severity: "optional",
              title: "the __proto__ lens ran",
              body: "the custom lens executed",
            },
          ],
        }),
        model: "test/custom-lens-model",
        usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 },
      };
    },
  } as never;
  const result = await runExperts(["__proto__"], {} as never, deps, {});

  assert.deepEqual(result.failed, []);
  assert.equal(calls, 1, "the tenant lens must reach the expert call");
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0]?.expert, "__proto__");
  assert.equal(result.findings[0]?.id, "proto-lens-1");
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
  // A short ranked list passes through whole; a long one is cut at
  // the ceiling.
  assert.equal(selectSkills(["a", "b", "c", "d", "e"]).length, 5);
  assert.equal(selectSkills([...SKILL_NAMES]).length, MAX_DISPATCH_SKILLS);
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

test("BOOP-48: the persona bundle siblings ride the env", () => {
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
