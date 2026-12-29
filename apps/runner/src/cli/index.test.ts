import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { runCli, shortVersion } from "./index.ts";
import { saveSession } from "./session.ts";

test("shortVersion extracts git sha from describe and dev tags", () => {
  assert.equal(shortVersion("dev-a9f57d9"), "a9f57d9");
  assert.equal(shortVersion("v0.1.0-141-gdbeb110-dirty"), "gdbeb110");
  assert.equal(shortVersion("1.2.3"), "1.2.3");
});

test("runCli handles --version in any position and --short", async () => {
  let out = "";
  const code = await runCli(["runs", "--version", "--short"], {
    version: "v0.2.0-5-gabcdef1",
    stdout: (c) => { out += c; },
  });
  assert.equal(code, 0);
  assert.equal(out.trim(), "gabcdef1");
});

test("runCli wraps errors in JSON envelope under --json", async () => {
  let errOut = "";
  const code = await runCli(["--json", "unknown-cmd"], {
    stderr: (c) => { errOut += c; },
  });
  assert.equal(code, 1);
  const parsed = JSON.parse(errOut) as { error: { status: number; body: string } };
  assert.equal(parsed.error.status, 0);
  assert.match(parsed.error.body, /unknown command/);
});

test("runCli config show reports default https://app.booppr.com", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "boop-cli-"));
  try {
    let out = "";
    const code = await runCli(["config", "show", "--json"], {
      env: { XDG_CONFIG_HOME: dir },
      stdout: (c) => { out += c; },
    });
    assert.equal(code, 0);
    const cfg = JSON.parse(out) as { api_url: string };
    assert.equal(cfg.api_url, "https://app.booppr.com");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runCli dispatches tenant and admin API commands cleanly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "boop-cli-"));
  try {
    const env = { XDG_CONFIG_HOME: dir, BOOP_API_URL: "https://api.test", BOOP_TENANT_ID: "acme" };
    saveSession(
      {
        cookie_value: "t-jwt",
        admin_cookie_value: "a-jwt",
        tenant_id: "acme",
        role: "admin",
        issued_at: "2026-01-01T00:00:00Z",
        expires_at: "2099-01-01T00:00:00Z",
      },
      env,
    );

    const calls: Array<{ url: string; cookie: string }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      calls.push({
        url: String(url),
        cookie: (init?.headers as Record<string, string>)?.Cookie ?? "",
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    assert.equal(await runCli(["--json", "knowledge", "rules", "list"], { env, fetchImpl, stdout: () => undefined }), 0);
    assert.equal(await runCli(["--json", "goals", "list"], { env, fetchImpl, stdout: () => undefined }), 0);
    assert.equal(await runCli(["--json", "admin", "system", "health"], { env, fetchImpl, stdout: () => undefined }), 0);

    assert.deepEqual(calls, [
      { url: "https://api.test/api/tenants/acme/knowledge/rules", cookie: "boop_session=t-jwt" },
      { url: "https://api.test/api/tenants/acme/goals", cookie: "boop_session=t-jwt" },
      { url: "https://api.test/api/admin/system/health", cookie: "boop_admin_session=a-jwt" },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
