import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import net from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { findBusyPorts } from "./guard-ports.mjs";

/**
 * Pins the preflight's occupied-port branch. Without it, a probe that
 * always reports "free" would silently re-admit the stale-server reuse
 * the guard exists to stop.
 */

const SCRIPT = fileURLToPath(new URL("./guard-ports.mjs", import.meta.url));

function listen() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function run(port) {
  return spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    // A custom port list keeps the test off the fixed e2e ports, so it is
    // safe beside a running dev server.
    env: { ...process.env, E2E_GUARD_PORTS: String(port), CI: "" },
  });
}

test("findBusyPorts reports a bound port and clears once it closes", async () => {
  const server = await listen();
  const port = server.address().port;
  try {
    assert.deepEqual(await findBusyPorts([port]), [port]);
  } finally {
    await close(server);
  }
  assert.deepEqual(await findBusyPorts([port]), []);
});

test("the preflight exits 1 and names an occupied port", async () => {
  const server = await listen();
  const port = server.address().port;
  try {
    const result = run(port);
    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(String(port)));
  } finally {
    await close(server);
  }
});

test("the preflight exits 0 when the port is free", async () => {
  const server = await listen();
  const port = server.address().port;
  await close(server);

  const result = run(port);
  assert.equal(result.status, 0);
  assert.equal(result.stderr.trim(), "");
});

test("the preflight fails closed on a malformed override", () => {
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, E2E_GUARD_PORTS: "oops", CI: "" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /non-numeric/);
});

test("the preflight fails closed on an empty override", () => {
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, E2E_GUARD_PORTS: " , ", CI: "" },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /empty/);
});

test("the preflight fails closed on an out-of-range port", () => {
  // 0 would probe nothing and exit 0; 99999 would throw a raw
  // ERR_SOCKET_BAD_PORT from net, outside main's catch. Both must route
  // through the clean exit 1.
  for (const value of ["0", "99999"]) {
    const result = spawnSync(process.execPath, [SCRIPT], {
      encoding: "utf8",
      env: { ...process.env, E2E_GUARD_PORTS: value, CI: "" },
    });
    assert.equal(result.status, 1, `expected exit 1 for ${value}`);
    assert.match(result.stderr, /out of range/, `expected a range message for ${value}`);
  }
});
