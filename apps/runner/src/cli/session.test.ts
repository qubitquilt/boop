import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { clearSession, isSessionExpired, loadSession, saveSession, sessionFilePath } from "./session.ts";

test("isSessionExpired fails closed on missing, invalid, and past timestamps", () => {
  assert.equal(isSessionExpired(undefined), true);
  assert.equal(isSessionExpired(""), true);
  assert.equal(isSessionExpired("not-a-date"), true);
  assert.equal(isSessionExpired("2000-01-01T00:00:00Z", Date.parse("2026-01-01T00:00:00Z")), true);
  assert.equal(isSessionExpired("2027-01-01T00:00:00Z", Date.parse("2026-01-01T00:00:00Z")), false);
});

test("saveSession / loadSession / clearSession round-trip with mode 0600", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "boop-sess-"));
  try {
    const env = { XDG_CONFIG_HOME: dir };
    const savedPath = saveSession(
      {
        cookie_value: "jwt-123",
        tenant_id: "acme",
        role: "admin",
        issued_at: "2026-01-01T00:00:00Z",
        expires_at: "2027-01-01T00:00:00Z",
      },
      env,
    );
    assert.equal(savedPath, sessionFilePath(env));
    assert.equal(fs.statSync(savedPath).mode & 0o777, 0o600);
    const loaded = loadSession(env);
    assert.equal(loaded?.cookie_value, "jwt-123");
    assert.equal(loaded?.tenant_id, "acme");
    assert.equal(loaded?.role, "admin");
    clearSession(env);
    assert.equal(loadSession(env), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
