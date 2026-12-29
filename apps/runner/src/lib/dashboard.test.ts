import { test } from "node:test";
import assert from "node:assert/strict";

import {
  postStatus,
  postTelemetry,
  postStage,
  postLensTelemetry,
  startHeartbeat,
  postPriorFindings,
  postFindings,
  postRunJson,
} from "./dashboard.ts";
import { compareCodeUnit } from "./strings.ts";

// Captures the last call into a global so individual tests can
// assert on the URL/method/body the helper would have sent.
const sent = [];

test("postFindings carries kind only for verified non-issues (BOOP-439)", async () => {
  sent.length = 0;
  await postFindings([
    { id: "N1", expert: "api-surface", severity: "info", title: "Checked", body: "Verified", kind: "non-issue" },
    { id: "F1", expert: "correctness", severity: "follow-up", title: "Defect", body: "Wrong" },
  ] as never, makeCtx() as never, { log: () => {}, errlog: () => {}, fetchImpl: makeFetchOK() } as never);
  const rows = JSON.parse(sent[0].init.body).findings;
  assert.equal(rows[0].kind, "non-issue");
  assert.equal("kind" in rows[1], false);
});
function makeFetchOK() {
  return async (url, init) => {
    sent.push({ url, init });
    return { status: 204, text: async () => "" };
  };
}
function makeFetchRetry(thenStatus) {
  let calls = 0;
  return {
    fetch: async (url, init) => {
      calls++;
      sent.push({ url, init });
      if (calls < thenStatus.length) {
        return { status: thenStatus[calls - 1], text: async () => "" };
      }
      return { status: thenStatus[calls - 1], text: async () => "" };
    },
    calls: () => calls,
  };
}

function makeCtx(overrides = {}) {
  return {
    dashboardUrl: "http://boop-receiver:8080",
    dashboardToken: "secret",
    jobName: "boop-a-b-1-aaaaaaa",
    prOwner: "a",
    prRepo: "b",
    prNumber: 1,
    prHeadSha: "aaaaaaa",
    ...overrides,
  };
}

test("postStatus is a no-op when dashboardUrl is unset", async () => {
  sent.length = 0;
  await postStatus("done", { dashboardUrl: null, dashboardToken: "x", jobName: "j" }, { log: () => {}, fetchImpl: makeFetchOK() });
  assert.equal(sent.length, 0, "no fetch should fire when URL is unset");
});

test("postStatus is a no-op when dashboardToken is unset", async () => {
  sent.length = 0;
  await postStatus("done", { dashboardUrl: "http://x", dashboardToken: null, jobName: "j" }, { log: () => {}, fetchImpl: makeFetchOK() });
  assert.equal(sent.length, 0);
});

test("postStatus POSTs to /api/runs/:id/status with the right headers", async () => {
  sent.length = 0;
  await postStatus("done", makeCtx(), { log: () => {}, fetchImpl: makeFetchOK() });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "http://boop-receiver:8080/api/runs/boop-a-b-1-aaaaaaa/status");
  assert.equal(sent[0].init.method, "POST");
  assert.equal(sent[0].init.headers["X-BOOP-Runner-Token"], "secret");
  assert.equal(sent[0].init.headers["Content-Type"], "application/json");
  assert.equal(sent[0].init.body, JSON.stringify({ stage: "done" }));
});

test("postStatus carries latest_head_sha only when the head moved (BOOP-303)", async () => {
  sent.length = 0;
  await postStatus("done", makeCtx(), { log: () => {}, fetchImpl: makeFetchOK() }, undefined, "bbbbbbb");
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].init.body), {
    stage: "done",
    latest_head_sha: "bbbbbbb",
  });
});

test("postStatus omits latest_head_sha when it equals the checked-out head", async () => {
  sent.length = 0;
  await postStatus("done", makeCtx(), { log: () => {}, fetchImpl: makeFetchOK() }, undefined, "aaaaaaa");
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].init.body), { stage: "done" });
});

test("the receiver decodes the status head field this module sends (BOOP-303)", async () => {
  // The wire key is pinned on neither side by its own suite: the
  // sender asserts its own payload and the receiver's tests
  // hand-build the field, so a rename on either side passed both
  // suites and recordPendingHead became a silent no-op. Read both
  // sources and tie them together, the way the prior-findings
  // never-suppress mirror test does.
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const path = await import("node:path");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const go = readFileSync(
    path.join(here, "../../../../apps/receiver/internal/webhook/runs_post.go"),
    "utf8",
  );
  const tag = go.match(/LatestHeadSHA\s+string\s+`json:"([a-z_]+)/);
  assert.ok(tag, "could not find the receiver's latest-head json tag");
  const sender = readFileSync(path.join(here, "dashboard.ts"), "utf8");
  assert.ok(
    sender.includes(`payload.${tag[1]} = latestHeadSha`),
    `dashboard.ts must assign \`${tag[1]}\` exactly as the receiver's statusRequest decodes it`,
  );
});

test("postFindings ships posted_comment_id only for findings that carry one (BOOP-437)", async () => {
  // The receiver's thread map keys the pr_findings stamp on this
  // field. Undefined must be OMITTED, not sent as null — an absent
  // field reads as "no thread was posted for this finding", which is
  // what the receiver's map skips on.
  sent.length = 0;
  await postFindings(
    [
      {
        id: "B1",
        expert: "behavior",
        severity: "blocking",
        title: "t",
        body: "b",
        path: "a.ts",
        line: 1,
        postedCommentId: 777,
      },
      {
        id: "F2",
        expert: "behavior",
        severity: "follow-up",
        title: "t2",
        body: "b2",
      },
    ],
    makeCtx(),
    { log: () => {}, fetchImpl: makeFetchOK() },
  );
  assert.equal(sent.length, 1, "one findings POST");
  const body = JSON.parse(sent[0].init.body);
  assert.equal(body.findings[0].posted_comment_id, 777);
  assert.ok(
    !("posted_comment_id" in body.findings[1]),
    "a finding with no comment id omits the field entirely",
  );
});

test("postTelemetry POSTs the full telemetry payload", async () => {
  sent.length = 0;
  const telem = {
    model: "openrouter/x",
    provider: "openrouter",
    inputTokens: 100,
    outputTokens: 50,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.005,
    stepCount: 2,
  };
  await postTelemetry(telem, makeCtx(), { log: () => {}, fetchImpl: makeFetchOK() });
  assert.equal(sent.length, 1);
  const body = JSON.parse(sent[0].init.body);
  assert.equal(body.model, "openrouter/x");
  assert.equal(body.input_tokens, 100);
  assert.equal(body.output_tokens, 50);
  assert.equal(body.cost_usd, 0.005);
  assert.equal(body.step_count, 2);
});

test("postTelemetry forwards QUB-105 fields to the dashboard (QUB-105)", async () => {
  // QUB-105 acceptance: the receiver's telemetryRequest struct
  // grows new optional fields. The runner serialises them
  // here; the receiver stores them; the dashboard renders
  // them. The fixture exercises every QUB-105 field including
  // the failed-call error context.
  sent.length = 0;
  const telem = {
    model: "openrouter/anthropic/claude-3.5-sonnet",
    provider: "openrouter",
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 175,
    reasoningTokens: 10,
    cacheReadTokens: 5,
    cacheWriteTokens: 0,
    costUsd: 0.0123,
    costPromptUsd: 0.001,
    costCompletionUsd: 0.0113,
    costUpstreamUsd: 0.0124,
    isByok: true,
    serverToolCallsExecuted: 0,
    serverToolCallsRequested: 0,
    requestId: "chatcmpl-xyz",
    durationMs: 4321,
    stepCount: 1,
    error: "401 Unauthorized",
    errorStatusCode: 401,
    errorContentType: "application/json",
  };
  await postTelemetry(telem, makeCtx(), { log: () => {}, fetchImpl: makeFetchOK() });
  assert.equal(sent.length, 1);
  const body = JSON.parse(sent[0].init.body);
  assert.equal(body.total_tokens, 175);
  assert.equal(body.cost_prompt_usd, 0.001);
  assert.equal(body.cost_completion_usd, 0.0113);
  assert.equal(body.cost_upstream_usd, 0.0124);
  assert.equal(body.is_byok, true);
  assert.equal(body.server_tool_calls_executed, 0);
  assert.equal(body.server_tool_calls_requested, 0);
  assert.equal(body.request_id, "chatcmpl-xyz");
  assert.equal(body.duration_ms, 4321);
  assert.equal(body.error, "401 Unauthorized");
  assert.equal(body.error_status_code, 401);
  assert.equal(body.error_content_type, "application/json");
});

test("postTelemetry omits undefined QUB-105 fields (clean wire shape)", async () => {
  // Successful calls leave the error fields undefined;
  // JSON.stringify drops undefined so the wire payload stays
  // clean. The receiver treats the absent keys as nullable
  // columns.
  sent.length = 0;
  const telem = {
    model: "openrouter/x",
    provider: "openrouter",
    inputTokens: 1,
    outputTokens: 1,
    costUsd: 0.0001,
    stepCount: 1,
    requestId: "chatcmpl-1",
    durationMs: 100,
  };
  await postTelemetry(telem, makeCtx(), { log: () => {}, fetchImpl: makeFetchOK() });
  assert.equal(sent.length, 1);
  const body = JSON.parse(sent[0].init.body);
  assert.equal("error" in body, false, "no error on a successful call");
  assert.equal("error_status_code" in body, false);
  assert.equal("error_content_type" in body, false);
  assert.equal(body.request_id, "chatcmpl-1");
  assert.equal(body.duration_ms, 100);
});

test("postStatus retries once on 5xx, then gives up", async () => {
  sent.length = 0;
  const fr = makeFetchRetry([500, 500]);
  await postStatus("done", makeCtx(), { log: () => {}, fetchImpl: fr.fetch });
  assert.equal(fr.calls(), 2, "5xx should retry once and then give up");
});

test("postStatus does NOT retry on 4xx (auth/validation)", async () => {
  sent.length = 0;
  const fr = makeFetchRetry([401]);
  await postStatus("done", makeCtx(), { log: () => {}, fetchImpl: fr.fetch });
  assert.equal(fr.calls(), 1, "4xx is not retryable");
});

test("postStatus does NOT retry on 202 (run not yet persisted)", async () => {
  sent.length = 0;
  const fr = makeFetchRetry([202]);
  await postStatus("done", makeCtx(), { log: () => {}, fetchImpl: fr.fetch });
  assert.equal(fr.calls(), 1, "202 is not retryable — the runner will retry on the next stage");
});

// --- postRunJson (BOOP-324/325/326) -------------------------------------

test("postRunJson POSTs to the run-scoped URL with the job token", async () => {
  sent.length = 0;
  const deps = { log: () => {}, errlog: () => {}, fetchImpl: makeFetchOK() };
  await postRunJson(makeCtx(), "mined-rules", { rule_body: "x" }, deps);
  assert.equal(sent.length, 1);
  assert.equal(
    sent[0].url,
    "http://boop-receiver:8080/api/runs/boop-a-b-1-aaaaaaa/mined-rules",
  );
  assert.equal(sent[0].init.method, "POST");
  assert.equal(sent[0].init.headers["X-BOOP-Runner-Token"], "secret");
  assert.equal(sent[0].init.body, JSON.stringify({ rule_body: "x" }));
});

test("postRunJson returns the parsed answer of a 2xx", async () => {
  const deps = {
    log: () => {},
    errlog: () => {},
    fetchImpl: async () => ({ status: 201, text: async () => JSON.stringify({ id: 7 }) }),
  };
  const out = await postRunJson(makeCtx(), "mined-rules", {}, deps);
  assert.deepEqual(out, { id: 7 });
});

test("postRunJson does NOT retry the POST when a 2xx body is not JSON", async () => {
  // The mined-rules POST is a CREATE. A 2xx means the write
  // landed; a body that cannot be parsed must not send the POST
  // again, or the retry writes a second rule.
  sent.length = 0;
  let calls = 0;
  const deps = {
    log: () => {},
    errlog: () => {},
    fetchImpl: async (url, init) => {
      calls++;
      sent.push({ url, init });
      return { status: 201, text: async () => "<html>not json</html>" };
    },
  };
  const out = await postRunJson(makeCtx(), "mined-rules", {}, deps);
  assert.equal(calls, 1, "the POST was sent exactly once");
  assert.deepEqual(out, {}, "the write landed; there is no answer to read");
});

test("postRunJson does NOT retry the POST when a 2xx body is empty", async () => {
  sent.length = 0;
  let calls = 0;
  const deps = {
    log: () => {},
    errlog: () => {},
    fetchImpl: async (url, init) => {
      calls++;
      sent.push({ url, init });
      return { status: 204, text: async () => "" };
    },
  };
  const out = await postRunJson(makeCtx(), "mined-rules", {}, deps);
  assert.equal(calls, 1, "the POST was sent exactly once");
  assert.deepEqual(out, {});
});

test("postRunJson returns null when the write did not land", async () => {
  const deps = {
    log: () => {},
    errlog: () => {},
    fetchImpl: async () => ({ status: 500, text: async () => "" }),
  };
  const out = await postRunJson(makeCtx(), "mined-rules", {}, deps);
  assert.equal(out, null, "a failed write is null, not an empty object");
});

test("postStatus surfaces 401 at error level so token-misconfig is visible (EH-007)", async () => {
  // A misconfigured BOOP_DASHBOARD_TOKEN silently drops
  // every telemetry row while the operator stares at an
  // empty dashboard. The 401 path now calls errlog()
  // instead of the generic "post rejected" log() so the
  // misconfig is visible in the runner's stderr.
  sent.length = 0;
  const errs = [];
  const fr = makeFetchRetry([401]);
  await postStatus(
    "done",
    makeCtx(),
    {
      log: () => {},
      errlog: (...args) => errs.push(args),
      fetchImpl: fr.fetch,
    },
  );
  assert.equal(fr.calls(), 1, "401 is not retryable");
  assert.equal(errs.length, 1, "401 emits exactly one errlog call");
  const [, , data] = errs[0];
  assert.equal(data?.response_body, "", "response_body should be empty for 401 mock");
  const [, msg] = errs[0];
  assert.ok(msg.includes("auth rejected"), "errlog msg = " + msg);
  assert.ok(msg.includes("BOOP_DASHBOARD_TOKEN"), "errlog msg points at the env var: " + msg);
});

test("postStatus attaches the reason to the payload as `error` (QUB-102)", async () => {
  // The QUB-102 dashboard plumbing forwards the abort or
  // gate-failure reason as the `error` field in the
  // statusRequest body. The receiver's RecordStatus stores
  // it via UpdateRunStatus and surfaces it on the dashboard
  // row so the operator can distinguish a QUB-102 abort
  // from a sniff-parse failure (both reach the receiver as
  // stage="failed"). Lockdown test: a future refactor that
  // drops the error field will fail here, not at the
  // orchestrator level.
  sent.length = 0;
  await postStatus(
    "failed",
    makeCtx(),
    { log: () => {}, fetchImpl: makeFetchOK() },
    "another pod already passed [fetch, handshake]; refusing to duplicate the review",
  );
  assert.equal(sent.length, 1);
  assert.equal(
    sent[0].init.body,
    JSON.stringify({
      stage: "failed",
      error: "another pod already passed [fetch, handshake]; refusing to duplicate the review",
    }),
  );
});

test("postTelemetry is a no-op when telemetry is null", async () => {
  sent.length = 0;
  await postTelemetry(null, makeCtx(), { log: () => {}, fetchImpl: makeFetchOK() });
  assert.equal(sent.length, 0);
});

test("postStage posts to /api/runs/{id}/stages with stage and optional meta (QUB-109)", async () => {
  sent.length = 0;
  await postStage("clone", makeCtx(), { log: () => {}, fetchImpl: makeFetchOK() }, { meta: '{"path":"src/index.ts","line":42}' });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].url.endsWith("/api/runs/boop-a-b-1-aaaaaaa/stages"), "URL path");
  assert.deepEqual(JSON.parse(sent[0].init.body), { stage: "clone", ended: false, meta: '{"path":"src/index.ts","line":42}' });
});

test("postStage flips `ended` to true on the end POST", async () => {
  sent.length = 0;
  await postStage("clone", makeCtx(), { log: () => {}, fetchImpl: makeFetchOK() }, { ended: true });
  assert.deepEqual(JSON.parse(sent[0].init.body), { stage: "clone", ended: true });
});

test("postStage sends the scope the stage row is booked under (BOOP-413)", async () => {
  // The timeline keys a stage row by (scope, stage), so the wire
  // body — not just the opts the workflow hands over — has to carry
  // the scope. A body that drops it would book every sub-stage under
  // the empty macro scope and write a second macro row.
  sent.length = 0;
  await postStage(
    "narrate",
    makeCtx(),
    { log: () => {}, fetchImpl: makeFetchOK() },
    { ended: true, status: "passed", scope: "sniff", attempts: 2 },
  );
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0].init.body), {
    stage: "narrate",
    ended: true,
    status: "passed",
    scope: "sniff",
    attempts: 2,
  });

  // A macro stage's scope is empty, and an omitted key is how the
  // runner sends it — the receiver reads the absent field as "".
  sent.length = 0;
  await postStage("clone", makeCtx(), { log: () => {}, fetchImpl: makeFetchOK() }, { scope: "" });
  assert.ok(!("scope" in JSON.parse(sent[0].init.body)), "an empty macro scope is omitted, not sent as a key");
});

test("postStage is a no-op when dashboardUrl is unset", async () => {
  sent.length = 0;
  await postStage("clone", { dashboardUrl: null, dashboardToken: "x", jobName: "j" }, { log: () => {}, fetchImpl: makeFetchOK() });
  assert.equal(sent.length, 0);
});

test("postLensTelemetry sends a batch with one row per lens (QUB-109)", async () => {
  sent.length = 0;
  const lenses = [
    { lens: "security", model: "openai/gpt-4.1", costUsd: 0.05, inputTokens: 100, outputTokens: 50 },
    { lens: "deep", model: "anthropic/claude-3.7-sonnet", costUsd: 0.20, inputTokens: 400, outputTokens: 200, stepCount: 3 },
  ];
  await postLensTelemetry(lenses, makeCtx(), { log: () => {}, fetchImpl: makeFetchOK() });
  assert.equal(sent.length, 1);
  const body = JSON.parse(sent[0].init.body);
  assert.equal(body.lenses.length, 2);
  assert.equal(body.lenses[0].lens, "security");
  assert.equal(body.lenses[1].lens, "deep");
  assert.equal(body.lenses[1].cost_usd, 0.20);
  assert.equal(body.lenses[1].step_count, 3);
});

test("postLensTelemetry is a no-op on an empty array", async () => {
  sent.length = 0;
  await postLensTelemetry([], makeCtx(), { log: () => {}, fetchImpl: makeFetchOK() });
  assert.equal(sent.length, 0);
});

test("startHeartbeat returns a no-op stop when dashboardUrl is unset", () => {
  const stop = startHeartbeat({ dashboardUrl: null, dashboardToken: "x", jobName: "j" }, { log: () => {}, fetchImpl: makeFetchOK() });
  assert.equal(typeof stop, "function");
  // Stop is idempotent.
  stop();
  stop();
});

test("postPriorFindings echoes the pr_findings fingerprint (BOOP-123)", async () => {
  // The fingerprint is what lets the receiver drive
  // pr_findings.state in the same transaction as the
  // classification row. Legacy rows without one must not carry a
  // fingerprint key at all — the receiver treats absent as "no
  // transition".
  sent.length = 0;
  await postPriorFindings(
    [
      {
        id: "fp-one",
        expert: "economy",
        severity: "low",
        title: "wasteful call",
        body: "re-tested",
        path: "a.go",
        line: 10,
        status: "fixed",
        rationale: "code at a.go:10 changed between aaa and HEAD",
        fingerprint: "fp-one",
      },
      {
        id: "legacy-1",
        expert: "economy",
        severity: "info",
        title: "legacy row",
        body: "",
        path: "b.go",
        line: 3,
        status: "still-open",
        rationale: "unchanged",
      },
    ],
    { total: 2, fixed: 1, stillOpen: 1, notVerifiable: 0 },
    makeCtx(),
    { log: () => {}, fetchImpl: makeFetchOK() },
  );
  assert.equal(sent.length, 1);
  const body = JSON.parse(sent[0].init.body);
  assert.equal(body.findings.length, 2);
  assert.equal(body.findings[0].finding_id, "fp-one");
  assert.equal(body.findings[0].fingerprint, "fp-one");
  assert.equal(body.findings[0].status, "fixed");
  assert.equal("fingerprint" in body.findings[1], false, "legacy row must not carry a fingerprint key");
});

// --- BOOP-299: the learnings write path reports its own failures ---

test('postRepoLearnings reports a 5xx at error level and returns "failed"', async () => {
  // The write path used to reduce every failure to a low-level log
  // line while the caller logged success. This pins that the caller
  // has something to branch on AND that a failure is visible.
  sent.length = 0;
  const errs = [];
  const { postRepoLearnings } = await import("./dashboard.ts");
  const outcome = await postRepoLearnings("# Build\n", 3, makeCtx(), {
    log: () => {},
    errlog: (...args) => errs.push(args),
    fetchImpl: async () => ({ status: 500, text: async () => "store error" }),
  });
  assert.equal(outcome, "failed");
  assert.ok(
    errs.some((a) => String(a[1]).includes("exhausted retries")),
    `expected an exhaustion line; got ${JSON.stringify(errs)}`,
  );
});

test("postRepoLearnings names a 413 instead of retrying it", async () => {
  // A byte-cap rejection is not transient: every retry fails the
  // same way. One attempt, one named line.
  sent.length = 0;
  const errs = [];
  let calls = 0;
  const { postRepoLearnings } = await import("./dashboard.ts");
  const outcome = await postRepoLearnings("# Build\n", 3, makeCtx(), {
    log: () => {},
    errlog: (...args) => errs.push(args),
    fetchImpl: async () => {
      calls++;
      return { status: 413, text: async () => "learnings document too large" };
    },
  });
  assert.equal(outcome, "failed");
  assert.equal(calls, 1, "413 must not be retried");
  const capLine = errs.find((a) => String(a[1]).includes("receiver's cap"));
  assert.ok(capLine, `expected a cap line; got ${JSON.stringify(errs)}`);
  assert.equal(capLine?.[2]?.response_body, "learnings document too large", "response_body should carry the rejection reason");
});

test('postRepoLearnings returns "written" on a 204', async () => {
  sent.length = 0;
  const { postRepoLearnings } = await import("./dashboard.ts");
  const outcome = await postRepoLearnings("# Build\n", 3, makeCtx(), {
    log: () => {},
    fetchImpl: makeFetchOK(),
  });
  assert.equal(outcome, "written");
});

test("the byte cap counts bytes, not UTF-16 code units (BOOP-299)", async () => {
  // F1: `.length` counts UTF-16 code units. A document of four-byte
  // characters is 2 units each but 4 bytes on the wire, so it can be
  // under the cap in units while over it in bytes — passing the old
  // check and only failing at the receiver's 413.
  sent.length = 0;
  const errs = [];
  const { postRepoLearnings, REPO_LEARNINGS_MAX_BYTES } = await import("./dashboard.ts");
  // K four-byte chars = 2K units, 4K bytes. K = cap/3 sits in the
  // window where units < cap but bytes > cap.
  const chars = Math.floor(REPO_LEARNINGS_MAX_BYTES / 3);
  const outcome = await postRepoLearnings("👍".repeat(chars), 1, makeCtx(), {
    log: () => {},
    errlog: (...args) => errs.push(args),
    fetchImpl: async () => {
      sent.push({});
      return { status: 204, text: async () => "" };
    },
  });
  assert.equal(outcome, "failed", "an over-cap-in-bytes payload must be refused");
  assert.equal(sent.length, 0, "nothing may reach the receiver");
  assert.ok(
    errs.some((a) => String(a[1]).includes("byte cap")),
    `expected a byte-cap line; got ${JSON.stringify(errs)}`,
  );
});

test("the byte cap still admits a payload that is under it in bytes", async () => {
  // Non-vacuity: the F1 fix must not refuse everything.
  sent.length = 0;
  const { postRepoLearnings } = await import("./dashboard.ts");
  const outcome = await postRepoLearnings("# Build\n\n- pnpm test\n", 1, makeCtx(), {
    log: () => {},
    fetchImpl: async () => {
      sent.push({});
      return { status: 204, text: async () => "" };
    },
  });
  assert.equal(outcome, "written");
  assert.equal(sent.length, 1);
});

test("an unconfigured dashboard is a no-op, not a failed write (BOOP-299)", async () => {
  // F2: returning false made the reflection stage log that the
  // stored document was unchanged on a deployment with no receiver,
  // naming a document that does not exist. `undefined` is the
  // no-op the other POST helpers already use.
  sent.length = 0;
  const errs = [];
  const { postRepoLearnings } = await import("./dashboard.ts");
  const outcome = await postRepoLearnings("# Build\n", 3, makeCtx({ dashboardUrl: null }), {
    log: () => {},
    errlog: (...args) => errs.push(args),
    fetchImpl: async () => {
      sent.push({});
      return { status: 204, text: async () => "" };
    },
  });
  assert.equal(outcome, "unconfigured", "unconfigured must read as a no-op, not a failure");
  assert.equal(sent.length, 0);
  assert.equal(errs.length, 0, "no error line for a deployment with no receiver");
});

test("a failed write still reports under the learnings tag (BOOP-299)", async () => {
  // O1: the runner-side refusal and the receiver-side rejections are
  // one failure class; they must share one log tag.
  sent.length = 0;
  const errs = [];
  const { postRepoLearnings } = await import("./dashboard.ts");
  await postRepoLearnings("# Build\n", 3, makeCtx(), {
    log: () => {},
    errlog: (...args) => errs.push(args),
    fetchImpl: async () => ({ status: 413, text: async () => "learnings document too large" }),
  });
  const tags = errs.map((a) => a[0]);
  assert.ok(tags.length > 0, "expected at least one error line");
  assert.ok(
    tags.every((t) => t === "learnings"),
    `every line must carry the learnings tag; got ${JSON.stringify(tags)}`,
  );
});

test("a literal-null body falls back instead of throwing (BOOP-299)", async () => {
  // O3: `JSON.parse("null")` succeeds, so the reader's property
  // access would throw a TypeError outside any try — failing the
  // review. The never-throws contract has to hold for this body too.
  const errs = [];
  const { fetchRepoLearnings } = await import("./dashboard.ts");
  void fetchRepoLearnings;
  const { fetchRepoLearnings: fetchDoc } = await import("./learnings.ts");
  const out = await fetchDoc(
    makeCtx() as never,
    { errlog: (...args) => errs.push(args), fetchImpl: async () => ({ status: 200, text: async () => "null" }) } as never,
  );
  assert.equal(out, null, "a null body is 'no document', not a crash");
  void errs;
});

test("the outcome type covers exactly the three the caller branches on (BOOP-299)", async () => {
  // F2: the contract was prose in a body comment. The named type is
  // now the signature, so a future caller cannot read it as a plain
  // boolean — the shape of that mistake is what produced the
  // unconfigured-dashboard bug.
  const { postRepoLearnings } = await import("./dashboard.ts");
  const seen = new Set<string>();
  seen.add(
    await postRepoLearnings("# Build\n", 1, makeCtx({ dashboardUrl: null }), {
      log: () => {},
      fetchImpl: async () => ({ status: 204, text: async () => "{}" }),
    }),
  );
  seen.add(
    await postRepoLearnings("# Build\n", 1, makeCtx(), {
      log: () => {},
      fetchImpl: async () => ({ status: 500, text: async () => "boom" }),
    }),
  );
  seen.add(
    await postRepoLearnings("# Build\n", 1, makeCtx(), {
      log: () => {},
      fetchImpl: makeFetchOK(),
    }),
  );
  assert.deepEqual(
    [...seen].sort(compareCodeUnit),
    ["failed", "unconfigured", "written"],
    "every outcome the caller branches on must be reachable, and no other",
  );
});

// --- #1129: the runner logs the receiver's rejection reason ---

test("postTelemetry logs the response body on a 400 post rejected (#1129)", async () => {
  // The #377 degraded run lost its cost/error telemetry behind a
  // bare `{url, status: 400}` line. The receiver's "model is
  // required" reason now rides along so the cause is visible from
  // the runner log alone.
  const logs = [];
  await postTelemetry(
    { model: "", costUsd: 0, stepCount: 3, error: "all expert calls failed" } as never,
    makeCtx() as never,
    {
      log: (...args) => logs.push(args),
      errlog: (...args) => logs.push(args),
      fetchImpl: async () => ({ status: 400, text: async () => "model is required\n" }),
    } as never,
  );
  const rejected = logs.find((a) => a[1] === "post rejected");
  assert.ok(rejected, `expected a post rejected line; got ${JSON.stringify(logs)}`);
  assert.equal(rejected[2].status, 400);
  assert.equal(rejected[2].response_body, "model is required");
});

test("postTelemetry logs the response body on a 500 post failed and exhaustion (#1129)", async () => {
  // lens_telemetry's duplicate-key 500 used to be retried once and
  // dropped with no reason; the log now carries the receiver's body
  // on both the per-attempt failure and the exhaustion line.
  const logs = [];
  let calls = 0;
  await postTelemetry(
    { model: "openrouter/x", costUsd: 0 } as never,
    makeCtx() as never,
    {
      log: (...args) => logs.push(args),
      errlog: (...args) => logs.push(args),
      fetchImpl: async () => {
        calls++;
        return { status: 500, text: async () => `store error ${calls}` };
      },
    } as never,
  );
  assert.equal(calls, 2, "POST_RETRIES=1 stays");
  const failed = logs.filter((a) => a[1] === "post failed");
  assert.equal(failed.length, 2);
  assert.deepEqual(
    failed.map((a) => a[2].response_body),
    ["store error 1", "store error 2"],
  );
  const exhausted = logs.find((a) => a[1] === "post exhausted retries");
  assert.ok(exhausted, "expected an exhaustion line");
  assert.equal(exhausted[2].response_body, "store error 2");
});

test("postRunJson logs the response body on a 400 rejection", async () => {
  const logs = [];
  const out = await postRunJson(makeCtx(), "plan", {}, {
    log: (...args) => logs.push(args),
    errlog: () => {},
    fetchImpl: async () => ({ status: 400, text: async () => "goal_id is required\n" }),
  });
  assert.equal(out, null);
  const rejected = logs.find((a) => a[1] === "post rejected");
  assert.ok(rejected, "expected a post rejected log");
  assert.equal(rejected[2].response_body, "goal_id is required");
});

test("postTelemetry bounds a long failed response body read (#1129/O1)", async () => {
  // fetch's abort timer is cleared once its headers arrive, so
  // res.text() on a huge error body would hold the end-of-run POST
  // open past POST_TIMEOUT_MS. The reader must stop after the
  // 2049-byte excerpt and cancel the stream.
  const chunk = new TextEncoder().encode("x".repeat(8192));
  let pulledBytes = 0;
  let canceled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulledBytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel() {
      canceled = true;
    },
  });
  const logs = [];
  await postTelemetry(
    { model: "openrouter/x", costUsd: 0 } as never,
    makeCtx() as never,
    {
      log: (...args) => logs.push(args),
      errlog: (...args) => logs.push(args),
      fetchImpl: async () => new Response(body, { status: 400 }),
    } as never,
  );
  const rejected = logs.find((a) => a[1] === "post rejected");
  assert.ok(rejected, `expected post rejected; got ${JSON.stringify(logs)}`);
  assert.equal(rejected[2].response_body.length, 2049);
  assert.ok(rejected[2].response_body.endsWith("…"));
  assert.ok(pulledBytes < 64 * 1024, `pulled ${pulledBytes} bytes; want a bounded read`);
  assert.equal(canceled, true, "the response body stream must be cancelled");
});

test("a stalled text()-only error body is cancelled by the abort timer", async () => {
  const logs = [];
  const started = Date.now();
  await postTelemetry(
    { model: "openrouter/x", costUsd: 0 } as never,
    makeCtx() as never,
    {
      log: (...args) => logs.push(args),
      errlog: (...args) => logs.push(args),
      fetchImpl: async () => ({
        status: 400,
        text: () => new Promise<string>(() => {}),
        body: null,
      }) as never,
    } as never,
  );
  const rejected = logs.find((a) => a[1] === "post rejected");
  assert.ok(rejected, `expected post rejected; got ${JSON.stringify(logs)}`);
  assert.match(rejected[2].response_body, /<unreadable: aborted>/);
  assert.ok(Date.now() - started < 8000, "a stalled text() must not outlive POST_TIMEOUT_MS");
});
