import net from "node:net";

/**
 * Fail fast when the e2e ports are already taken.
 *
 * CodeceptJS's webServer reuses any URL that answers and offers no
 * `reuseExisting: false`. A dev server from another worktree, or a
 * survivor from a previous CI job, is therefore adopted silently. It
 * either lacks this run's JWT secrets or points at a checkout that has
 * since been replaced, so the suite cannot pass and every navigation
 * burns its full 60s timeout — which once hit CI's job limit.
 *
 * A clear one-second failure beats a 25-minute hang. Run
 * `pnpm dev:e2e` yourself? Stop it first; the suite starts its own.
 */

const PORTS = [3001, 3002, 3003, 8080];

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

const busy = [];
for (const port of PORTS) {
  if (await inUse(port)) busy.push(port);
}

if (!busy.length) process.exit(0);

console.error(`e2e ports already in use: ${busy.join(", ")}`);
console.error(
  "CodeceptJS would reuse that server instead of starting a fresh one, and it",
);
console.error(
  "does not have this run's JWT secrets or a matching checkout.",
);
console.error("Stop the running dev server, then rerun `pnpm test:e2e`.");
if (process.env.CI) {
  console.error(
    "On CI this means a previous job left a process alive; the workflow's post-run cleanup should prevent it.",
  );
}
process.exit(1);
