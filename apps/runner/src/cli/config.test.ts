import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { configPath, DEFAULT_API_URL, loadCliConfig, WELL_KNOWN_CLIENT_ID, writeCliConfig } from "./config.ts";

test("loadCliConfig defaults to https://app.booppr.com and boop-cli", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "boop-cfg-"));
  try {
    const cfg = loadCliConfig({ XDG_CONFIG_HOME: dir });
    assert.equal(cfg.api_url, DEFAULT_API_URL);
    assert.equal(cfg.api_url, "https://app.booppr.com");
    assert.equal(cfg.oauth_client_id, WELL_KNOWN_CLIENT_ID);
    assert.equal(cfg.offline, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("writeCliConfig round-trips and env overrides win", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "boop-cfg-"));
  try {
    const env = { XDG_CONFIG_HOME: dir };
    const written = writeCliConfig(
      { api_url: "https://example.test///", tenant_id: "acme", tenant_role: "admin" },
      env,
    );
    assert.equal(written, configPath(env));
    const stat = fs.statSync(written);
    assert.equal(stat.mode & 0o777, 0o600);

    const loaded = loadCliConfig(env);
    assert.equal(loaded.api_url, "https://example.test");
    assert.equal(loaded.tenant_id, "acme");
    assert.equal(loaded.tenant_role, "admin");

    const overridden = loadCliConfig({
      XDG_CONFIG_HOME: dir,
      BOOP_API_URL: "http://localhost:8080/",
      BOOP_TENANT_ID: "beta",
      BOOP_OFFLINE: "1",
    });
    assert.equal(overridden.api_url, "http://localhost:8080");
    assert.equal(overridden.tenant_id, "beta");
    assert.equal(overridden.offline, true);

    // Empty env var must not blank populated file value.
    const emptyEnv = loadCliConfig({ XDG_CONFIG_HOME: dir, BOOP_API_URL: "", BOOP_TENANT_ID: "" });
    assert.equal(emptyEnv.api_url, "https://example.test");
    assert.equal(emptyEnv.tenant_id, "acme");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
