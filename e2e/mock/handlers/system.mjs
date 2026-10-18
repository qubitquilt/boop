/**
 * Read handlers for the system surface: raw log bytes, the live run's
 * sticky status and SSE stream, the platform health block, and the
 * broken-stream fallback fixture.
 */

import { sendError, sendJSON, sendText } from "../http.mjs";
import {
  RAW_ARTIFACTS,
  RAW_LOGS,
  liveRunDetail,
  systemHealthFixture,
} from "../fixtures/system.mjs";

// BOOP-139: flip-once flag — the live run's stream having been served
// is what ends the run, so the run-detail fetch that follows the
// stream's end event returns the terminal row.
let liveStreamServed = false;

export const systemHandlers = [
  {
    // The admin console reads the parsed run.jsonl bytes on the same
    // origin. A missing log is a 404, never an empty 200.
    match: ({ pathname, req }) =>
      req.method === "GET" && /^\/api\/admin\/runs\/[^/]+\/logs\/raw$/.test(pathname),
    handle: ({ pathname, res }) => {
      const runId = pathname.split("/")[4];
      const text = RAW_LOGS.get(runId);
      if (text == null) {
        sendError(res, 404, `no logs artifact for run ${runId}`);
        return;
      }
      sendText(res, 200, text, {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    },
  },
  {
    // The file viewer's raw artifact bytes. The fixture registers
    // artifact 3 as uploaded but never stored: the explicit null is the
    // miss case the tab has to surface.
    match: ({ pathname, req }) =>
      req.method === "GET" &&
      /^\/api\/admin\/runs\/[^/]+\/artifacts\/\d+\/raw$/.test(pathname),
    handle: ({ pathname, res }) => {
      const [, runId, artifactId] = pathname.match(
        /^\/api\/admin\/runs\/([^/]+)\/artifacts\/(\d+)\/raw$/,
      );
      const body = RAW_ARTIFACTS.get(`${runId}/${artifactId}`);
      if (body == null) {
        sendError(res, 404, "artifact not found");
        return;
      }
      sendText(res, 200, body, {
        headers: { "content-type": "application/octet-stream" },
      });
    },
  },
  {
    // The live run flips to terminal once its stream has been served —
    // the causal order the log viewer depends on (stream `end` ->
    // detail fetch -> artifact). Sticky: a finished run stays finished.
    match: ({ pathname, req }) =>
      req.method === "GET" && pathname === "/api/admin/runs/run-live-1",
    handle: ({ res }) => {
      sendJSON(res, 200, liveRunDetail(liveStreamServed ? "succeeded" : "running"));
    },
  },
  {
    // BOOP-139: two lines, then the end event that flips the UI to
    // artifact mode.
    match: ({ pathname, req }) =>
      req.method === "GET" && pathname === "/api/admin/runs/run-live-1/logs/stream",
    handle: ({ res }) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        "access-control-allow-origin": "*",
      });
      res.write(
        `data: ${JSON.stringify({ level: "INFO", stage: "clone", msg: "stream line one" })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ level: "ERROR", stage: "review", msg: "stream line two" })}\n\n`,
      );
      liveStreamServed = true;
      res.write(`event: end\ndata: {"status":"succeeded"}\n\n`);
      res.end();
    },
  },
  {
    match: ({ pathname, req }) =>
      req.method === "GET" && pathname === "/api/admin/system/health",
    handle: ({ res }) => {
      sendJSON(res, 200, systemHealthFixture());
    },
  },
  {
    // BOOP-139: the fallback run's stream always fails, so the log
    // viewer falls back to run-detail polling after two EventSource
    // errors. The real stream endpoint answers 500 with no CORS header,
    // which the browser reports as an EventSource error — keep that.
    match: ({ pathname, req }) =>
      req.method === "GET" && pathname === "/api/admin/runs/run-fallback-1/logs/stream",
    handle: ({ res }) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("stream unavailable");
    },
  },
  {
    match: ({ pathname, req }) =>
      req.method === "GET" && pathname === "/api/admin/runs/run-fallback-1",
    handle: ({ res }) => {
      sendJSON(res, 200, liveRunDetail("running", "run-fallback-1"));
    },
  },
];
