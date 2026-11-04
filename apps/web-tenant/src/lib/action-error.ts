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
    // A 5xx is the receiver's fault, not the reader's connection: the
    // old catch-all told them to check a connection that is fine.
    if (error.status >= 500) {
      return `We could not ${action} because the service had a problem. Try again in a moment.`;
    }
  }
  return `We could not ${action}. Check your connection and try again.`;
}
