import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { dispatchWorkflow, type WorkflowDispatchRequest } from "./workflow_dispatch.ts";
import type { FetchLike } from "../types.ts";

type RecordedRequest = {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: string;
};

function makeCtx(overrides: Partial<{ dashboardUrl: string; dashboardToken: string; jobName: string }> = {}) {
  return {
    dashboardUrl: "http://boop-receiver.dev-tools.svc.cluster.local:8080",
    dashboardToken: "job-hmac-token.9999999999",
    jobName: "boop-coding-foreman-acme-widgets-0123456789",
    ...overrides,
  };
}

function makeRequest(overrides: Partial<WorkflowDispatchRequest> = {}): WorkflowDispatchRequest {
  return {
    anchor_type: "ticket",
    anchor_ref: "BOOP-570",
    facet: "coding",
    payload: { task_id: "subtask-1", priority: "high" },
    ...overrides,
  };
}

function noopLog() {}

describe("dispatchWorkflow", () => {
  test("returns unconfigured without calling fetch when token or url is missing", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls++;
      return new Response("", { status: 202 });
    };

    const res = await dispatchWorkflow(
      makeCtx({ dashboardToken: "" }),
      { fetchImpl, log: noopLog, errlog: noopLog },
      makeRequest(),
    );

    assert.equal(calls, 0);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.kind, "unconfigured");
    }
  });

  test("posts per-Job token and payload and parses 202 Accepted response", async () => {
    const recorded: RecordedRequest[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      recorded.push({
        url: String(url),
        method: init?.method,
        headers: (init?.headers as Record<string, string>) ?? {},
        body: String(init?.body ?? ""),
      });
      return new Response(
        JSON.stringify({
          workflow_id: "dispatch:boop-coding-acme-widgets-abcdef0123",
          run_id: "boop-coding-acme-widgets-abcdef0123",
          status: "accepted",
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    };

    const req = makeRequest({ idempotency_key: "attempt-a" });
    const res = await dispatchWorkflow(makeCtx(), { fetchImpl, log: noopLog, errlog: noopLog }, req);

    assert.equal(recorded.length, 1);
    assert.equal(
      recorded[0]!.url,
      "http://boop-receiver.dev-tools.svc.cluster.local:8080/api/runs/boop-coding-foreman-acme-widgets-0123456789/dispatch",
    );
    assert.equal(recorded[0]!.method, "POST");
    assert.equal(recorded[0]!.headers["X-BOOP-Runner-Token"], "job-hmac-token.9999999999");
    assert.equal(recorded[0]!.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(recorded[0]!.body), req);

    assert.deepEqual(res, {
      ok: true,
      status: 202,
      workflowId: "dispatch:boop-coding-acme-widgets-abcdef0123",
      runId: "boop-coding-acme-widgets-abcdef0123",
      dispatchStatus: "accepted",
    });
  });

  test("fails closed without retrying on 401 unauthorized", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls++;
      return new Response(
        JSON.stringify({ code: "unauthorized", message: "missing or invalid X-BOOP-Runner-Token" }),
        { status: 401 },
      );
    };

    const res = await dispatchWorkflow(makeCtx(), { fetchImpl, log: noopLog, errlog: noopLog }, makeRequest());

    assert.equal(calls, 1);
    assert.deepEqual(res, {
      ok: false,
      kind: "unauthorized",
      status: 401,
      code: "unauthorized",
      field: undefined,
      message: "missing or invalid X-BOOP-Runner-Token",
    });
  });

  test("fails closed without retrying on 403 forbidden dispatch scope error", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls++;
      return new Response(
        JSON.stringify({
          code: "dispatch_scope_required",
          message: "calling profile does not hold workflow:dispatch scope",
        }),
        { status: 403 },
      );
    };

    const res = await dispatchWorkflow(makeCtx(), { fetchImpl, log: noopLog, errlog: noopLog }, makeRequest());

    assert.equal(calls, 1);
    assert.deepEqual(res, {
      ok: false,
      kind: "forbidden",
      status: 403,
      code: "dispatch_scope_required",
      field: undefined,
      message: "calling profile does not hold workflow:dispatch scope",
    });
  });

  test("surfaces structured field validation error on 400 without retrying", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls++;
      return new Response(
        JSON.stringify({
          code: "invalid_request",
          field: "anchor_type",
          message: 'invalid anchor_type "issue" (want pr, ticket, branch, or repo)',
        }),
        { status: 400 },
      );
    };

    const res = await dispatchWorkflow(makeCtx(), { fetchImpl, log: noopLog, errlog: noopLog }, makeRequest());

    assert.equal(calls, 1);
    assert.deepEqual(res, {
      ok: false,
      kind: "invalid_request",
      status: 400,
      code: "invalid_request",
      field: "anchor_type",
      message: 'invalid anchor_type "issue" (want pr, ticket, branch, or repo)',
    });
  });

  test("retries transient 500 and succeeds when second attempt returns 202", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ code: "enqueue_failed", message: "transient db error" }), {
          status: 500,
        });
      }
      return new Response(
        JSON.stringify({
          workflow_id: "dispatch:boop-coding-acme-widgets-abcdef0123",
          run_id: "boop-coding-acme-widgets-abcdef0123",
          status: "accepted",
        }),
        { status: 202 },
      );
    };

    const res = await dispatchWorkflow(makeCtx(), { fetchImpl, log: noopLog, errlog: noopLog }, makeRequest());

    assert.equal(calls, 2);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.workflowId, "dispatch:boop-coding-acme-widgets-abcdef0123");
    }
  });

  test("returns unavailable after exhausting retries on 503", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls++;
      return new Response(
        JSON.stringify({
          code: "orchestrator_unavailable",
          message: "durable workflow orchestrator is not configured",
        }),
        { status: 503 },
      );
    };

    const res = await dispatchWorkflow(makeCtx(), { fetchImpl, log: noopLog, errlog: noopLog }, makeRequest());

    assert.equal(calls, 2);
    assert.deepEqual(res, {
      ok: false,
      kind: "unavailable",
      status: 503,
      code: "orchestrator_unavailable",
      field: undefined,
      message: "durable workflow orchestrator is not configured",
    });
  });

  test("returns network_error when fetch throws", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls++;
      throw new Error("connection refused");
    };

    const res = await dispatchWorkflow(makeCtx(), { fetchImpl, log: noopLog, errlog: noopLog }, makeRequest());

    assert.equal(calls, 2);
    assert.deepEqual(res, {
      ok: false,
      kind: "network_error",
      message: "connection refused",
    });
  });

  test("rejects malformed 202 response body", async () => {
    const fetchImpl: FetchLike = async () => new Response(JSON.stringify({ status: "accepted" }), { status: 202 });

    const res = await dispatchWorkflow(makeCtx(), { fetchImpl, log: noopLog, errlog: noopLog }, makeRequest());

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.kind, "server_error");
      assert.equal(res.code, "malformed_response");
    }
  });
});
