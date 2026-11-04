import { BoopApiError } from "@boop/api-client";

/**
 * The receiver-failure copy, in one neutral module.
 *
 * BOOP-479 review F1/F3: the wording used to live in client-api.ts,
 * the browser's API handle. The server-rendered first pages map a
 * ServerApiError through the same table, and importing that handle
 * module into every server bundle to format one string gave the
 * dependency a direction it should not have. Both sides import here
 * instead, so a wording change is one edit.
 */

/**
 * A service-side failure: a 5xx, or a server-side fetch that threw
 * before the reader's browser saw an answer. The connection hint would
 * be wrong here — the reader's request reached the app.
 */
export function tenantServiceFailure(action: string): string {
  return `We could not ${action} because the service had a problem. Try again in a moment.`;
}

/** Turn receiver statuses into a useful next step without exposing wire details. */
export function tenantActionError(error: unknown, action: string): string {
  if (error instanceof BoopApiError) {
    if (error.status === 401 || error.status === 403) {
      return `You no longer have access to ${action}. Ask a workspace admin to check your membership.`;
    }
    if (error.status === 404) {
      return `We could not find ${action}. It may have been removed; refresh and try again.`;
    }
    if (error.status === 409) {
      return `We could not ${action} because the workspace changed. Refresh and try again.`;
    }
    if (error.status === 422 && error.param) {
      return `${error.param.field}: ${error.param.message}`;
    }
    if (error.status === 429) {
      return `The workspace has reached its current limit for ${action}. Try again later.`;
    }
    if (error.status >= 500) {
      return tenantServiceFailure(action);
    }
    // Every other 4xx is still a refusal the receiver already gave —
    // a 400, 410, 413, or a 422 without a field. The connection hint
    // belongs to throws that never reached the service.
    if (error.status >= 400) {
      return `We could not ${action}. Refresh and try again, or ask a workspace admin if it keeps happening.`;
    }
  }
  return `We could not ${action}. Check your connection and try again.`;
}
