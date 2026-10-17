import net from "node:net";
import { pathToFileURL } from "node:url";

/**
 * Fail fast when the e2e ports are already taken.
 *
 * CodeceptJS's webServer reuses any URL that answers and offers no
 * `reuseExisting: false`. A dev server from another worktree, or a
 * survivor from a previous CI job, is therefore adopted silently. It
 * either lacks this run's JWT secrets or points at a checkout that has
 * since been replaced, so the suite cannot pass and every navigation
 * burns its full timeout — which once hit CI's job limit.
 *
 * A clear one-second failure beats a 25-minute hang. Run
 * `pnpm dev:e2e` yourself? Stop it first; the suite starts its own.
 *
 * `E2E_GUARD_PORTS` overrides the list (used by guard-ports.test.mjs);
 * production runs use the four fixed ports.
 */

const DEFAULT_PORTS = [3001, 3002, 3003, 8080];

export function portsFromEnv(value) {
  if (!value) return DEFAULT_PORTS;
  const parts = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // Fail closed: a typo must not turn the guard into a no-op that
  // probes nothing and exits 0.
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      throw new Error(`E2E_GUARD_PORTS has a non-numeric entry: "${part}"`);
    }
  }
  if (!parts.length) {
    throw new Error("E2E_GUARD_PORTS is set but empty");
  }
  return parts.map((part) => {
    const port = Number.parseInt(part, 10);
    // Range-check here too: port 0 is the silent no-op the regex guard
    // promises against, and >65535 would otherwise throw a raw
    // ERR_SOCKET_BAD_PORT from net, outside main's catch.
    if (port < 1 || port > 65535) {
      throw new Error(`E2E_GUARD_PORTS entry out of range: "${part}"`);
    }
    return port;
  });
}

function inUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.setTimeout(500);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => resolve(false));
  });
}

export async function findBusyPorts(ports = DEFAULT_PORTS) {
  const busy = [];
  for (const port of ports) {
    if (await inUse(port)) busy.push(port);
  }
  return busy;
}

export async function main() {
  let ports;
  try {
    ports = portsFromEnv(process.env.E2E_GUARD_PORTS);
  } catch (err) {
    console.error(err.message);
    return 1;
  }
  const busy = await findBusyPorts(ports);
  if (!busy.length) return 0;

  console.error(`e2e ports already in use: ${busy.join(", ")}`);
  console.error(
    "CodeceptJS would reuse that server instead of starting a fresh one, and it",
  );
  console.error("does not have this run's JWT secrets or a matching checkout.");
  console.error("Stop the running dev server, then rerun `pnpm test:e2e`.");
  if (process.env.CI) {
    console.error(
      "On CI this means a previous job left a process alive; the workflow's cleanup should prevent it.",
    );
  }
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(await main());
}
