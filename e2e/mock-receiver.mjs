/**
 * Mock receiver entrypoint.
 *
 * The server and fixtures live under ./mock; this file exists so the
 * e2e config, CI's process cleanup, and the docs keep one stable path
 * to run.
 */

import { startMockReceiver } from "./mock/server.mjs";

startMockReceiver();
