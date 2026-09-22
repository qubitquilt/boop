import { load } from "js-yaml";
import schema from "./setup-manifest.schema.json";

/**
 * BOOP-283 D3: client-side setup-manifest validation. The
 * editor accepts YAML (what .boop/setup.yaml actually is)
 * or JSON; this module parses, shape-checks against the
 * extracted schema (setup-manifest.schema.json — hand
 * mirrored from apps/runner/src/lib/setup.ts; one fixture
 * is pinned against both sides' rules in
 * setup-manifest.test.ts), and returns field errors for
 * the editor's error list. No endpoint call — the browser
 * owns the parse.
 *
 * js-yaml v5: named `load` import (no default export), merge
 * keys stay literal so the schema's unknown-key check rejects
 * them (the runner's subset parser never supported `<<`), and
 * nesting is capped by the default maxDepth of 100.
 */

export type SetupStep = {
  name: string;
  run: string;
  depends_on?: string[];
  cache_key_files?: string[];
  timeout?: number;
};

export type SetupManifest = {
  version: number;
  env?: Record<string, string>;
  setup: SetupStep[];
  test?: SetupStep[];
};

export type SetupIssue = { path: string; message: string };

const STEP_MAX_TIMEOUT_MS = 30 * 60 * 1000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function validateStep(step: unknown, path: string, issues: SetupIssue[]): void {
  if (!isRecord(step)) {
    issues.push({ path, message: "must be an object" });
    return;
  }
  if (typeof step["name"] !== "string" || step["name"].length === 0) {
    issues.push({ path: `${path}.name`, message: "name is required" });
  }
  if (typeof step["run"] !== "string" || step["run"].length === 0) {
    issues.push({ path: `${path}.run`, message: "run is required" });
  }
  for (const key of ["depends_on", "cache_key_files"] as const) {
    const v = step[key];
    if (v !== undefined) {
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.length === 0)) {
        issues.push({ path: `${path}.${key}`, message: "must be an array of non-empty strings" });
      }
    }
  }
  const timeout = step["timeout"];
  if (timeout !== undefined) {
    if (typeof timeout !== "number" || timeout <= 0) {
      issues.push({ path: `${path}.timeout`, message: "timeout must be a positive number of milliseconds" });
    } else if (timeout > STEP_MAX_TIMEOUT_MS) {
      issues.push({
        path: `${path}.timeout`,
        message: `timeout exceeds the runner's 30-minute clamp (${STEP_MAX_TIMEOUT_MS}ms)`,
      });
    }
  }
  for (const key of Object.keys(step)) {
    if (!(key in schema.$defs.step.properties)) {
      issues.push({ path: `${path}.${key}`, message: `unknown step key (allowed: ${Object.keys(schema.$defs.step.properties).join(", ")})` });
    }
  }
}

/**
 * validateSetupManifestYAML parses + validates the editor
 * text. Returns the parsed manifest (null when unparseable)
 * and the issue list.
 */
export function validateSetupManifestYAML(text: string): { manifest: SetupManifest | null; issues: SetupIssue[] } {
  const issues: SetupIssue[] = [];
  let doc: unknown;
  try {
    doc = load(text);
  } catch (err) {
    issues.push({ path: "$", message: `YAML parse error: ${err instanceof Error ? err.message : String(err)}` });
    return { manifest: null, issues };
  }
  if (!isRecord(doc)) {
    issues.push({ path: "$", message: "the manifest must be a mapping" });
    return { manifest: null, issues };
  }
  if (doc["version"] !== schema.properties.version.const) {
    issues.push({ path: "$.version", message: "version must be 1 (the runner's SETUP_MANIFEST_VERSION)" });
  }
  if (!Array.isArray(doc["setup"])) {
    issues.push({ path: "$.setup", message: "setup steps are required (an empty list is legal)" });
  } else {
    doc["setup"].forEach((step, i) => validateStep(step, `$.setup[${i}]`, issues));
  }
  if (doc["test"] !== undefined) {
    if (!Array.isArray(doc["test"])) {
      issues.push({ path: "$.test", message: "test must be an array of steps" });
    } else {
      doc["test"].forEach((step, i) => validateStep(step, `$.test[${i}]`, issues));
    }
  }
  if (doc["env"] !== undefined && !isRecord(doc["env"])) {
    issues.push({ path: "$.env", message: "env must be a string → string mapping" });
  }
  return { manifest: doc as unknown as SetupManifest, issues };
}
