/**
 * Small HTTP helpers shared by the handler modules.
 *
 * Every JSON response carries the permissive CORS header: the browser
 * fetches presigned artifacts and log bytes cross-origin (the app runs
 * on :3001-:3003, the mock on :8080).
 */

const JSON_HEADERS = {
  "content-type": "application/json",
  "access-control-allow-origin": "*",
};

export function sendJSON(res, status, body) {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

export function sendText(res, status, body, { headers = {}, cors = true } = {}) {
  res.writeHead(status, {
    "content-type": "text/plain",
    ...(cors ? { "access-control-allow-origin": "*" } : {}),
    ...headers,
  });
  res.end(body);
}

/**
 * Mirrors Go's http.Error: text/plain, a trailing newline, and the CORS
 * header every mock response carries. The raw-route misses speak this.
 */
export function sendError(res, status, text) {
  sendText(res, status, `${text}\n`, {
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/**
 * Drain and parse a request body. Resolves null when the body is not
 * valid JSON, which every caller maps to its own 400 — the real
 * receiver never accepts a malformed write either.
 */
export function readJSON(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(raw || "{}"));
      } catch {
        resolve(null);
      }
    });
  });
}
