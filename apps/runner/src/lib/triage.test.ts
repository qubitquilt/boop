import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import {
  TRIAGE_STAGE_IDS,
  buildTriageVerdict,
  extractReferencedPaths,
  runClassifyIssueStage,
  runConfirmReproductionStage,
  runIssueIntakeStage,
  runTriageWorkflow,
} from "./triage.ts";
import { run } from "../index.ts";
import { validateDefinition } from "./definition.schema.ts";
import type { FetchLike } from "../types.ts";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const TRIAGE_YAML_PATH = path.join(REPO_ROOT, "workflows", "triage.yaml");

test("workflows/triage.yaml passes schema validation and matches runner stage ids", () => {
  const doc = parseYaml(readFileSync(TRIAGE_YAML_PATH, "utf8")) as {
    workflow: string;
    runner_profile: string;
    entry: string;
    deadline: string;
    checkpoints: string[];
    goal: { deliverable: string; criteria: Array<{ dimension: string }> };
    stages: Array<{ id: string }>;
    dispatch: Array<{ workflow: string; profile?: string }>;
  };
  assert.deepEqual(validateDefinition(doc, "triage.yaml"), []);
  assert.equal(doc.workflow, "triage");
  assert.equal(doc.runner_profile, "triage");
  assert.equal(doc.entry, "issue-intake");
  assert.equal(doc.deadline, "10m");
  assert.equal(doc.goal.deliverable, "triage-verdict");
  assert.ok(doc.goal.criteria.length >= 2);
  assert.ok(doc.checkpoints.length >= 2);
  assert.deepEqual(
    doc.stages.map((s) => s.id),
    [...TRIAGE_STAGE_IDS],
  );
  assert.deepEqual(doc.dispatch, [{ workflow: "planning", profile: "planning" }]);
});

test("extractReferencedPaths extracts repo-relative file paths without URLs or traversals", () => {
  const paths = extractReferencedPaths(
    "Crash in `apps/receiver/internal/webhook/handler.go:42` and ../escape.ts and https://example.com/a/b.ts plus packages/ui/src/badge.tsx.",
  );
  assert.deepEqual(paths, [
    "apps/receiver/internal/webhook/handler.go",
    "packages/ui/src/badge.tsx",
  ]);
});

test("triage stages confirm reproducible bug and produce actionable triaged verdict with planning handoff", async () => {
  const intake = runIssueIntakeStage({
    ticketId: "tkt-571",
    owner: "qubitquilt",
    repo: "boop",
    issueNumber: 571,
    title: "Checkout crashes on empty cart",
    body: "Steps to reproduce:\n1. Open apps/checkout/handler.go\n2. Submit empty cart -> panic: nil pointer",
    labels: ["bug"],
  });
  assert.equal(intake.hasContext, true);
  assert.equal(intake.externalId, "qubitquilt/boop#571");
  assert.equal(intake.bodyDigest.length, 64);

  const repro = await runConfirmReproductionStage(intake, {
    repoFiles: ["apps/checkout/handler.go", "README.md"],
  });
  assert.equal(repro.reproducible, true);
  assert.deepEqual(repro.confirmedPaths, ["apps/checkout/handler.go"]);

  const classified = runClassifyIssueStage(intake, repro);
  assert.equal(classified.isBug, true);
  assert.equal(classified.isActionable, true);

  const verdict = buildTriageVerdict(intake, repro, classified);
  assert.equal(verdict.outcome, "triaged");
  assert.equal(verdict.reproducible, true);
  assert.equal(verdict.is_bug, true);
  assert.equal(verdict.is_actionable, true);
  assert.equal(verdict.next_profile, "planning");
  assert.ok(verdict.reason.length > 0);
  assert.ok(verdict.evidence.length > 0);
});

test("triage produces not_run verdict with explicit reason when issue lacks context", async () => {
  const intake = runIssueIntakeStage({
    ticketId: "tkt-empty",
    owner: "qubitquilt",
    repo: "boop",
    issueNumber: 572,
    title: "Broken",
    body: "",
  });
  assert.equal(intake.hasContext, false);

  const repro = await runConfirmReproductionStage(intake, { repoFiles: [] });
  const classified = runClassifyIssueStage(intake, repro);
  const verdict = buildTriageVerdict(intake, repro, classified);
  assert.equal(verdict.outcome, "not_run");
  assert.equal(verdict.is_actionable, false);
  assert.equal(verdict.next_profile, undefined);
  assert.ok(verdict.reason.length > 0);
});

test("triage marks duplicate or non-reproducible bug as triaged and not actionable (no planning dispatch)", async () => {
  const intake = runIssueIntakeStage({
    ticketId: "tkt-dup",
    owner: "qubitquilt",
    repo: "boop",
    issueNumber: 573,
    title: "Duplicate bug report",
    body: "Steps to reproduce: open apps/checkout/handler.go and trigger empty checkout panic.",
    labels: ["bug", "duplicate"],
  });
  const repro = await runConfirmReproductionStage(intake, {
    repoFiles: ["apps/checkout/handler.go"],
  });
  const classified = runClassifyIssueStage(intake, repro);
  assert.equal(classified.isBug, true);
  assert.equal(classified.isActionable, false);

  const verdict = buildTriageVerdict(intake, repro, classified);
  assert.equal(verdict.outcome, "triaged");
  assert.equal(verdict.is_actionable, false);
  assert.equal(verdict.next_profile, undefined);
});

test("runTriageWorkflow posts durable verdict to receiver and dispatches planning when actionable", async () => {
  const calls: Array<{ url: string; method: string; token: string | null; body: Record<string, unknown> }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({
      url: String(url),
      method: init?.method ?? "GET",
      token: headers["X-BOOP-Runner-Token"] ?? null,
      body,
    });
    if (String(url).endsWith("/dispatch")) {
      return {
        ok: true,
        status: 202,
        text: async () =>
          JSON.stringify({
            workflow_id: "dispatch:boop-planning-qubitquilt-boop-1234567890",
            run_id: "boop-planning-qubitquilt-boop-1234567890",
            status: "accepted",
          }),
        json: async () => ({}),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
      json: async () => ({ ok: true }),
    };
  };

  const result = await runTriageWorkflow(
    {
      ticketId: "tkt-571",
      owner: "qubitquilt",
      repo: "boop",
      issueNumber: 571,
      title: "Parser panic on blank input",
      body: "Steps to reproduce: send empty payload to apps/receiver/internal/webhook/handler.go -> panic: index out of range",
      labels: ["bug"],
      repoFiles: ["apps/receiver/internal/webhook/handler.go"],
    },
    {
      dashboardUrl: "http://receiver.local",
      dashboardToken: "tok-triage-1",
      jobName: "boop-triage-qubitquilt-boop-1111111111",
    },
    {
      fetchImpl,
      log: () => {},
      errlog: () => {},
    },
  );

  assert.equal(result.verdict.outcome, "triaged");
  assert.equal(result.verdict.is_actionable, true);
  assert.equal(result.verdictPosted, true);
  assert.equal(result.stages.length, 4);
  assert.deepEqual(
    result.stages.map((s) => s.id),
    [...TRIAGE_STAGE_IDS],
  );
  assert.ok(result.dispatch?.ok);
  assert.equal(result.dispatch?.runId, "boop-planning-qubitquilt-boop-1234567890");

  const verdictCall = calls.find((c) => c.url.endsWith("/api/runs/boop-triage-qubitquilt-boop-1111111111/triage-verdict"));
  assert.ok(verdictCall, "expected POST /api/runs/{id}/triage-verdict");
  assert.equal(verdictCall.token, "tok-triage-1");
  assert.equal(verdictCall.body.ticket_id, "tkt-571");
  assert.equal(verdictCall.body.outcome, "triaged");
  assert.equal(verdictCall.body.reproducible, true);
  assert.equal(verdictCall.body.is_bug, true);
  assert.equal(verdictCall.body.is_actionable, true);
  assert.equal(verdictCall.body.next_profile, "planning");

  const dispatchCall = calls.find((c) => c.url.endsWith("/api/runs/boop-triage-qubitquilt-boop-1111111111/dispatch"));
  assert.ok(dispatchCall, "expected POST /api/runs/{id}/dispatch for planning handoff");
  assert.equal(dispatchCall.body.anchor_type, "ticket");
  assert.equal(dispatchCall.body.anchor_ref, "tkt-571");
  assert.equal(dispatchCall.body.facet, "planning");
  assert.equal(dispatchCall.body.workflow, "planning");
});

test("runTriageWorkflow does NOT dispatch planning when posting the triage verdict fails", async () => {
  const seenUrls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    const target = String(url);
    seenUrls.push(target);
    if (target.endsWith("/triage-verdict")) {
      return {
        ok: false,
        status: 403,
        text: async () => "forbidden: triage profile required",
        json: async () => ({}),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
      json: async () => ({ ok: true }),
    };
  };

  const result = await runTriageWorkflow(
    {
      ticketId: "tkt-571-fail",
      owner: "qubitquilt",
      repo: "boop",
      issueNumber: 571,
      title: "Parser panic on blank input",
      body: "Steps to reproduce: send empty payload to apps/receiver/internal/webhook/handler.go -> panic: index out of range",
      labels: ["bug"],
      repoFiles: ["apps/receiver/internal/webhook/handler.go"],
    },
    {
      dashboardUrl: "http://receiver.local",
      dashboardToken: "tok-triage-fail",
      jobName: "boop-triage-qubitquilt-boop-2222222222",
    },
    {
      fetchImpl,
      log: () => {},
      errlog: () => {},
    },
  );

  assert.equal(result.verdict.outcome, "triaged");
  assert.equal(result.verdict.is_actionable, true);
  assert.equal(result.verdictPosted, false);
  assert.equal(result.dispatch, null);
  assert.equal(
    result.stages.find((s) => s.id === "triage-verdict")?.status,
    "failed",
  );
  assert.equal(
    seenUrls.some((u) => u.endsWith("/dispatch")),
    false,
    `planning dispatch must not run when verdict persistence fails; saw ${JSON.stringify(seenUrls)}`,
  );
});

test("runner entrypoint routes BOOP_PROFILE=triage without requiring PR env vars", async () => {
  const seenUrls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    seenUrls.push(String(url));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
      json: async () => ({ ok: true }),
    };
  };

  await run(
    {
      BOOP_PROFILE: "triage",
      BOOP_TICKET_ID: "tkt-env-1",
      BOOP_REPO_OWNER: "qubitquilt",
      BOOP_REPO_NAME: "boop",
      BOOP_ISSUE_NUMBER: "571",
      BOOP_ISSUE_TITLE: "Crash on empty input",
      BOOP_ISSUE_BODY: "Steps to reproduce: send empty input and observe panic: nil pointer dereference.",
      BOOP_ISSUE_LABELS: "bug",
      BOOP_DASHBOARD_URL: "http://receiver.local",
      BOOP_DASHBOARD_TOKEN: "tok-env-1",
      BOOP_JOB_NAME: "boop-triage-qubitquilt-boop-9999999999",
    },
    { fetchImpl, logWriter: () => {} },
  );

  assert.ok(
    seenUrls.some((u) => u.endsWith("/api/runs/boop-triage-qubitquilt-boop-9999999999/triage-verdict")),
    `expected triage-verdict POST, got ${JSON.stringify(seenUrls)}`,
  );
});
