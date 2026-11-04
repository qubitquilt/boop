/**
 * The receiver-failure copy, in one neutral module.
 *
 * BOOP-479 review F1/F3: the wording used to live in client-api.ts,
 * the browser's API handle. The server-rendered first pages map a
 * ServerApiError through the same table, and importing that handle
 * module into every server bundle to format one string gave the
 * dependency a direction it should not have. Both sides import here
 * instead, so a wording change is one edit.
 *
 * The table reads the failure's shape (a numeric `status`, an optional
 * field `param`) rather than one error class. Both receiver-error
 * classes carry it (BoopApiError in the browser, ServerApiError in the
 * server fetch path), so one table serves both and a server error
 * passed here by mistake cannot fall through to the connection hint
 * (review F2).
 */

type ReceiverFailure = {
  status: number;
  param?: { field: string; message: string };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The status-and-param shape both receiver-error classes carry. */
function receiverFailureOf(error: unknown): ReceiverFailure | null {
  if (!isRecord(error) || typeof error["status"] !== "number") return null;
  const param = error["param"];
  return {
    status: error["status"],
    param:
      isRecord(param) &&
      typeof param["field"] === "string" &&
      typeof param["message"] === "string"
        ? { field: param["field"], message: param["message"] }
        : undefined,
  };
}

/**
 * A service-side failure: a 5xx, or a server-side fetch that threw
 * before the reader's browser saw an answer. The connection hint would
 * be wrong here: the reader's request reached the app.
 */
export function tenantServiceFailure(action: string): string {
  return `We could not ${action} because the service had a problem. Try again in a moment.`;
}

function connectionHint(action: string): string {
  return `We could not ${action}. Check your connection and try again.`;
}

/**
 * The status table: a receiver refusal gets the next step it implies,
 * or null when no status branch applies (the caller owns that
 * fallback, because a browser throw and a server throw deserve
 * different sentences).
 */
function copyFor(failure: ReceiverFailure, action: string): string | null {
  const { status, param } = failure;
  if (status === 401 || status === 403) {
    return `You no longer have access to ${action}. Ask a workspace admin to check your membership.`;
  }
  if (status === 404) {
    return `We could not find ${action}. It may have been removed; refresh and try again.`;
  }
  if (status === 409) {
    return `We could not ${action} because the workspace changed. Refresh and try again.`;
  }
  if (status === 422 && param) {
    return `${param.field}: ${param.message}`;
  }
  if (status === 429) {
    return `The workspace has reached its current limit for ${action}. Try again later.`;
  }
  if (status >= 500) {
    return tenantServiceFailure(action);
  }
  // Every other 4xx is still a refusal the receiver already gave: a
  // 400, 410, 413, or a 422 without a field. The connection hint
  // belongs to throws that never reached the service.
  if (status >= 400) {
    return `We could not ${action}. Refresh and try again, or ask a workspace admin if it keeps happening.`;
  }
  return null;
}

/**
 * The browser path: a receiver answer maps through the table; anything
 * else (a dropped connection, a client-side throw) gets the connection
 * hint, because the request never produced an answer.
 */
export function tenantActionError(error: unknown, action: string): string {
  const failure = receiverFailureOf(error);
  const copy = failure ? copyFor(failure, action) : null;
  return copy ?? connectionHint(action);
}

/**
 * The server fetch path (BOOP-479 review O1): the same table for a
 * receiver answer, but a throw that escaped the fetch itself never
 * reached the reader's browser, so it takes the service sentence rather
 * than a connection hint about a connection that works.
 */
export function tenantServerError(error: unknown, action: string): string {
  const failure = receiverFailureOf(error);
  const copy = failure ? copyFor(failure, action) : null;
  return copy ?? tenantServiceFailure(action);
}
