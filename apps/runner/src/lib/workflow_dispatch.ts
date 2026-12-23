// BOOP-570 (#1080): runner-side client for POST /api/runs/{id}/dispatch.
//
// Lets an authenticated runner whose profile holds `workflow:dispatch`
// scope ask the receiver to durably start a downstream workflow for a
// given subject (anchor_type, anchor_ref), facet/profile, and payload.
//
// Because the receiver endpoint is idempotent on deterministic workflow
// identity, transient 5xx and network failures are retried safely while
// 4xx refusals (400, 401, 403, 404, 413) fail closed immediately.

import { runUrl } from "./dashboard.ts";
import type { Ctx, Deps, FetchLike } from "../types.ts";

const DISPATCH_TIMEOUT_MS = 10_000;
const DEFAULT_DISPATCH_ATTEMPTS = 2;

export type DispatchAnchorType = "pr" | "ticket" | "branch" | "repo";

export type DispatchFacet =
  | "review"
  | "review-autofix"
  | "triage"
  | "planning"
  | "coding"
  | "coding-foreman"
  | "learning";

export type WorkflowDispatchRequest = {
  anchor_type: DispatchAnchorType;
  anchor_ref: string;
  facet: DispatchFacet;
  workflow?: string;
  owner?: string;
  repo?: string;
  head_sha?: string;
  base_ref?: string;
  idempotency_key?: string;
  payload?: Record<string, unknown>;
};

export type WorkflowDispatchErrorKind =
  | "unconfigured"
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "payload_too_large"
  | "unavailable"
  | "server_error"
  | "network_error";

export type WorkflowDispatchResult =
  | {
      ok: true;
      status: 202;
      workflowId: string;
      runId: string;
      dispatchStatus: string;
    }
  | {
      ok: false;
      kind: WorkflowDispatchErrorKind;
      status?: number;
      code?: string;
      field?: string;
      message: string;
    };

export type WorkflowDispatchOptions = {
  timeoutMs?: number;
  maxAttempts?: number;
};

type DispatchResponseWire = {
  workflow_id?: unknown;
  run_id?: unknown;
  status?: unknown;
};

type DispatchErrorWire = {
  code?: unknown;
  message?: unknown;
  field?: unknown;
};

function parseAcceptedBody(text: string): { workflowId: string; runId: string; dispatchStatus: string } | null {
  let parsed: DispatchResponseWire;
  try {
    parsed = JSON.parse(text) as DispatchResponseWire;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  if (typeof parsed.workflow_id !== "string" || parsed.workflow_id.length === 0) return null;
  if (typeof parsed.run_id !== "string" || parsed.run_id.length === 0) return null;
  const dispatchStatus = typeof parsed.status === "string" && parsed.status.length > 0 ? parsed.status : "accepted";
  return {
    workflowId: parsed.workflow_id,
    runId: parsed.run_id,
    dispatchStatus,
  };
}

function parseErrorBody(text: string): { code?: string; field?: string; message?: string } {
  try {
    const parsed = JSON.parse(text) as DispatchErrorWire;
    if (parsed && typeof parsed === "object") {
      return {
        code: typeof parsed.code === "string" && parsed.code.length > 0 ? parsed.code : undefined,
        field: typeof parsed.field === "string" && parsed.field.length > 0 ? parsed.field : undefined,
        message: typeof parsed.message === "string" && parsed.message.length > 0 ? parsed.message : undefined,
      };
    }
  } catch {
    // Plain-text fallback below.
  }
  const trimmed = text.trim();
  return trimmed ? { message: trimmed } : {};
}

function errorKindForStatus(status: number): WorkflowDispatchErrorKind {
  switch (status) {
    case 400:
    case 422:
      return "invalid_request";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 413:
      return "payload_too_large";
    case 503:
      return "unavailable";
    default:
      return status >= 500 ? "server_error" : "invalid_request";
  }
}

/**
 * dispatchWorkflow asks the receiver to durably start a downstream
 * workflow on behalf of the current run.
 */
export async function dispatchWorkflow(
  ctx: Pick<Ctx, "dashboardUrl" | "dashboardToken" | "jobName">,
  deps: Pick<Deps, "fetchImpl" | "log" | "errlog">,
  request: WorkflowDispatchRequest,
  options: WorkflowDispatchOptions = {},
): Promise<WorkflowDispatchResult> {
  if (!ctx.dashboardUrl || !ctx.dashboardToken) {
    return {
      ok: false,
      kind: "unconfigured",
      message: "receiver dispatch endpoint is not configured (missing dashboardUrl or dashboardToken)",
    };
  }
  if (!ctx.jobName) {
    return {
      ok: false,
      kind: "unconfigured",
      message: "receiver dispatch endpoint is not configured (missing jobName)",
    };
  }

  const url = runUrl(ctx as Ctx, "dispatch");
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DISPATCH_TIMEOUT_MS;
  const maxAttempts = options.maxAttempts && options.maxAttempts > 0 ? options.maxAttempts : DEFAULT_DISPATCH_ATTEMPTS;
  const body = JSON.stringify(request);
  const errlog = deps.errlog || deps.log;

  let lastFailure: Extract<WorkflowDispatchResult, { ok: false }> = {
    ok: false,
    kind: "network_error",
    message: "workflow dispatch did not receive a response",
  };

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await (deps.fetchImpl as FetchLike)(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-BOOP-Runner-Token": ctx.dashboardToken,
        },
        body,
        signal: ac.signal,
      });
      clearTimeout(timer);

      const text = await res.text();
      if (res.status === 202) {
        const accepted = parseAcceptedBody(text);
        if (!accepted) {
          errlog("dispatch", "workflow dispatch 202 response malformed", { url, status: res.status });
          return {
            ok: false,
            kind: "server_error",
            status: res.status,
            code: "malformed_response",
            message: "workflow dispatch returned 202 with malformed JSON body",
          };
        }
        return {
          ok: true,
          status: 202,
          workflowId: accepted.workflowId,
          runId: accepted.runId,
          dispatchStatus: accepted.dispatchStatus,
        };
      }

      const parsedErr = parseErrorBody(text);
      const kind = errorKindForStatus(res.status);
      lastFailure = {
        ok: false,
        kind,
        status: res.status,
        code: parsedErr.code,
        field: parsedErr.field,
        message: parsedErr.message || `workflow dispatch failed with HTTP ${res.status}`,
      };

      // 4xx responses are deterministic refusals — do not retry.
      if (res.status < 500) {
        errlog("dispatch", "workflow dispatch refused", {
          url,
          status: res.status,
          code: parsedErr.code,
          field: parsedErr.field,
          message: lastFailure.message,
        });
        return lastFailure;
      }

      errlog("dispatch", "workflow dispatch transient server error", {
        url,
        status: res.status,
        attempt: attempt + 1,
        maxAttempts,
        code: parsedErr.code,
        message: lastFailure.message,
      });
    } catch (err) {
      clearTimeout(timer);
      const msg = err instanceof Error ? err.message : String(err);
      lastFailure = {
        ok: false,
        kind: "network_error",
        message: msg,
      };
      errlog("dispatch", "workflow dispatch request error", {
        url,
        attempt: attempt + 1,
        maxAttempts,
        err: msg,
      });
    }
  }

  return lastFailure;
}
