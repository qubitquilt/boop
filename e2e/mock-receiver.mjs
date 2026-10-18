/**
 * Mock receiver entrypoint.
 *
 * The server and fixtures live under ./mock; this file exists so the
 * e2e config, CI's process cleanup, and the docs keep one stable path
 * to run.
 */

import { startMockReceiver } from "./mock/server.mjs";

try {
  startMockReceiver();
} catch (err) {
  // One line, exit 1: an invalid MOCK_RECEIVER_PORT must not become a
  // raw net error with a stack trace.
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
