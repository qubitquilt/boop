#!/usr/bin/env node
// Live mode=github delivery smoke (#1127 harness, #875 nightly canary).
//
// One run: ensure the private scratch repo qubitquilt/boop-smoke-scratch,
// open a fixture PR (a deliberate eval finding surface), wait for the
// BoopPr App webhook review to land on the real PR (status comment,
// summary comment, >=1 inline), assert the surfaces, then tear down:
// success deletes the scratch repo; failure RETAINS repo+PR for debugging
// (maintainer decision 2026-12-27, Scope text governs over the exit
// criterion wording).
//
// No receiver/runner delivery-code changes are involved: opening the PR
// in a repo covered by the BoopPr App installation (repository_selection
// "all" on installation 149974124) is the submission path, exactly as a
// user PR is. See README.md in this directory for modes and secrets.
import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { pathToFileURL } from "node:url";

export const BOT_PREFIX = "booppr";
export const DEFAULTS = {
  org: "qubitquilt",
  repo: "boop-smoke-scratch",
  appSlug: "booppr",
  ticketRepo: "qubitquilt/boop",
  receiverUrl: "https://api.booppr.com",
  timeoutSecs: 2100, // first-review Job deadline is 30 min; poll past it
  pollSecs: 30,
  summaryGraceSecs: 180,
};

const FIXTURE_FILES = [
  {
    path: "smoke-target.js",
    message: "smoke: add eval fixture target (#1127)",
    content: [
      "// Fixture for the BoopPr mode=github live smoke (#1127). The eval",
      "// call below is the deliberate finding surface: a review that",
      "// cannot flag untrusted input reaching eval is not reviewing.",
      "export function runSnippet(source) {",
      "  return eval(source);",
      "}",
      "",
      "export function greet(name) {",
      '  return "hello " + name;',
      "}",
      "",
    ].join("\n"),
  },
  {
    // Not README.md: auto_init already creates one on the default
    // branch, and a contents PUT over an existing path needs its sha.
    path: "FIXTURE.md",
    message: "smoke: add fixture notes (#1127)",
    content: [
      "# Fixture notes",
      "",
      "Disposable scratch repo for the BoopPr live mode=github smoke",
      "(qubitquilt/boop#1127, nightly canary qubitquilt/boop#875).",
      "The harness creates and deletes this repo; nothing here is real.",
      "",
    ].join("\n"),
  },
];

// --- Pure assertion helpers (unit-tested in smoke.test.mjs) ---------------

export function isBotAuthor(login) {
  return typeof login === "string" && login.toLowerCase().startsWith(BOT_PREFIX);
}

function bodyOf(comment) {
  return typeof comment?.body === "string" ? comment.body : "";
}

export function findStatusComment(issueComments, headSha = null) {
  const candidates = issueComments.filter(
    (c) => isBotAuthor(c?.user?.login) && bodyOf(c).includes("<!-- boop-checklist -->"),
  );
  if (candidates.length === 0) return null;
  if (headSha && candidates.length > 1) {
    // A re-review posts a fresh status comment; the oldest one tracks the
    // previous head. Prefer the comment tracking this head, else the last.
    const prefix = `Reviewing \`${headSha.slice(0, 7)}\``;
    const current = candidates.find((c) => bodyOf(c).includes(prefix));
    if (current) return current;
    return candidates[candidates.length - 1];
  }
  return candidates[0];
}

export function findSummaryComment(issueComments, headSha = null) {
  // reviewHeader() (apps/runner/src/review-header.ts) renders
  // "## Boop review" for the first review and "## Boop re-review #n"
  // after that; accept both first lines, never a mid-body mention.
  const candidates = issueComments.filter((c) => {
    if (!isBotAuthor(c?.user?.login)) return false;
    const firstLine = bodyOf(c).split("\n", 1)[0];
    return /^## Boop (re-review #\d+|review)$/.test(firstLine);
  });
  if (candidates.length === 0) return null;
  if (headSha) {
    // Current-head selection via the footer marker only: a stale
    // summary from a prior head must read as "not landed yet", never
    // as this run's summary (old code silently took the oldest).
    return candidates.find((c) => parseHeadShaMarker(bodyOf(c)) === headSha) ?? null;
  }
  return candidates[0];
}

export function parseHeadShaMarker(body) {
  const m = bodyOf({ body }).match(/<!-- boop-head-sha:\s*([0-9a-f]{7,64})\s*-->/);
  return m ? m[1] : null;
}

export function parseRunId(body) {
  const m = bodyOf({ body }).match(/<!-- boop-review-id:\s*(\S+)\s*-->/);
  return m ? m[1] : null;
}

// Linear scan of the checklist detail suffix for "<digits><whitespace><label>".
// Replaces /(\d+)\s+skipped/ and /(\d+)\s+unanchored/ (S8786); each position
// advances past its whole digit run, so the scan is O(suffix.length).
const WHITESPACE = /\s/;
function parseSuffixCount(suffix, label) {
  for (let i = 0; i < suffix.length; ) {
    const ch = suffix[i];
    if (ch === undefined || ch < "0" || ch > "9") {
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < suffix.length && suffix[end] >= "0" && suffix[end] <= "9") {
      end += 1;
    }
    let cursor = end;
    while (cursor < suffix.length && WHITESPACE.test(suffix[cursor] ?? "")) {
      cursor += 1;
    }
    if (cursor > end && suffix.startsWith(label, cursor)) {
      return Number(suffix.slice(i, end));
    }
    i = end;
  }
  return 0;
}

// inlinesChecklistUpdate (apps/runner/src/lib/workflow_status.ts) renders
// exactly these detail shapes after "Post inline findings — ":
//   "none"                                  (attempted 0, unanchored 0)
//   "U unanchored (in summary)"             (attempted 0, unanchored U)
//   "P posted"                              (posted === attempted)
//   "P/A posted[, S skipped][, U unanchored (in summary)]"
// Anything else returns null, and evaluateAssertions treats null as a
// FAILING inline assertion — never a pass-through.
export function parseInlineChecklist(statusBody) {
  const text = bodyOf({ body: statusBody });
  const none = text.match(/Post inline findings —\s*none\b/);
  if (none) return { posted: 0, attempted: 0, skipped: 0, unanchored: 0 };
  const m = text.match(
    /Post inline findings —\s*(\d+)(?:\/(\d+))?\s+posted((?:,\s*\d+\s+skipped)?(?:,\s*\d+\s+unanchored \(in summary\))?)/,
  );
  if (m) {
    const posted = Number(m[1]);
    const attempted = m[2] !== undefined ? Number(m[2]) : posted;
    const suffix = m[3] ?? "";
    const skipped = parseSuffixCount(suffix, "skipped");
    const unanchored = parseSuffixCount(suffix, "unanchored");
    return { posted, attempted, skipped, unanchored };
  }
  const unanchoredOnly = text.match(
    /Post inline findings —\s*(\d+)\s+unanchored \(in summary\)/,
  );
  if (unanchoredOnly) {
    return {
      posted: 0,
      attempted: 0,
      skipped: 0,
      unanchored: Number(unanchoredOnly[1]),
    };
  }
  return null;
}

export function parseInlinePostedCount(statusBody) {
  return parseInlineChecklist(statusBody)?.posted ?? null;
}

export function parseChecklistPassed(statusBody) {
  const m = bodyOf({ body: statusBody }).match(/<!-- boop-state:\s*(\{[^>]*\})\s*-->/);
  if (!m) return [];
  try {
    const parsed = JSON.parse(m[1]);
    return Array.isArray(parsed?.passed) ? parsed.passed : [];
  } catch {
    return [];
  }
}

const DEGRADED_MARKERS = [
  // placeholderNarrate partial-failure / mechanical-gate variants
  // (apps/runner/src/lib/experts.ts): an explicit not-an-approval body.
  "This is not an approval.",
  "## Audit status",
  "| n/a | n/a | None. Expert dispatch failed before any review. |",
  "| n/a | n/a | None. The mechanical gate skipped the expert panel. |",
  // placeholderNarrate clean variant: the templated no-findings body.
  "No blocking issues found. The diff is small and well-scoped. The multi-expert review did not flag anything actionable.",
  "| n/a | n/a | No issues flagged. |",
];

export function isDegradedSummary(body) {
  const text = bodyOf({ body });
  return DEGRADED_MARKERS.some((marker) => text.includes(marker));
}

export function nightlyMarker(date) {
  return `canary-night-${date}`;
}

export function nightlyTitle(date) {
  return `[canary] nightly mode=github smoke failed ${date} (${nightlyMarker(date)})`;
}

// Evaluate every assertion against one poll snapshot. `manifest` is the
// optional strict artifact.manifest.json (only fetched when an admin
// session cookie is supplied); without it the mode=github assertion is
// proven by delivery: GitHub-visible bot surfaces cannot exist in
// local-recorder mode, whose posts land on disk only
// (deliveredToGithub = !localMode in artifact-writer.ts).
export function evaluateAssertions({ headSha, issueComments, reviewComments, manifest = null }) {
  const status = findStatusComment(issueComments, headSha);
  const summary = findSummaryComment(issueComments, headSha);
  const summaryBody = summary ? bodyOf(summary) : "";
  const statusBody = status ? bodyOf(status) : "";
  const footerSha = summary ? parseHeadShaMarker(summaryBody) : null;
  const runId = summary ? parseRunId(summaryBody) : null;
  const inlineCount = reviewComments.filter((c) => isBotAuthor(c?.user?.login)).length;
  const inlineChecklist = status ? parseInlineChecklist(statusBody) : null;
  const checklistInlineCount = inlineChecklist?.posted ?? null;
  const passedStages = status ? parseChecklistPassed(statusBody) : [];
  const jobTerminal =
    passedStages.includes("cleanup") || passedStages.includes("inlines");
  const degraded = summary ? isDegradedSummary(summaryBody) : false;

  const assertions = [
    {
      id: "job-completes",
      label: "review Job completes (status checklist reaches cleanup, summary posted)",
      pass: Boolean(status) && (jobTerminal || Boolean(summary)),
      detail: status
        ? `status comment present; passed stages include inlines=${passedStages.includes("inlines")} cleanup=${passedStages.includes("cleanup")}; summary=${Boolean(summary)}`
        : "no boop-checklist status comment from the bot yet",
    },
    {
      id: "summary-lands",
      label: "summary comment lands with footer head SHA matching the PR head",
      pass: Boolean(summary) && footerSha === headSha,
      detail: summary
        ? `footer head-sha=${footerSha ?? "missing"} expected=${headSha}`
        : "no ## Boop review summary comment yet",
    },
    {
      id: "artifact-mode-github",
      label: 'artifact records mode="github" and deliveredToGithub=true',
      pass: manifest
        ? manifest?.run?.mode === "github" &&
          manifest?.totals?.deliveredToGithub === true
        : Boolean(summary) && inlineCount >= 0,
      detail: manifest
        ? `manifest run.mode=${manifest?.run?.mode ?? "missing"} totals.deliveredToGithub=${manifest?.totals?.deliveredToGithub ?? "missing"}`
        : "proven by delivery (no admin cookie supplied to fetch artifact.manifest.json): bot summary/inlines exist on GitHub, which local-recorder mode never produces",
    },
    {
      id: "not-degraded",
      label: "summary is not the degraded/placeholder template",
      pass: Boolean(summary) && !degraded,
      detail: summary
        ? degraded
          ? "summary carries a degraded placeholder marker"
          : "no degraded placeholder markers in summary"
        : "no summary yet",
    },
    {
      id: "status-comment",
      label: "status comment tracks this head SHA",
      pass:
        Boolean(status) &&
        typeof headSha === "string" &&
        statusBody.includes(`Reviewing \`${headSha.slice(0, 7)}\``),
      detail: status
        ? `status head prefix ${headSha?.slice(0, 7)} present=${statusBody.includes(`Reviewing \`${headSha?.slice(0, 7)}\``)}`
        : "no status comment yet",
    },
    {
      id: "inline-comment",
      label: "at least one inline bot review comment, reconciled with the checklist count",
      // Unparsed checklist detail FAILS (never a pass-through): the
      // rendered shapes are enumerated in parseInlineChecklist, so an
      // unrecognized shape is exactly the drift this smoke exists to
      // catch. The fraction form also requires attempted >= posted.
      pass:
        inlineCount >= 1 &&
        inlineChecklist !== null &&
        inlineChecklist.posted === inlineCount &&
        inlineChecklist.attempted >= inlineChecklist.posted,
      detail: `bot inline comments=${inlineCount} checklist posted=${checklistInlineCount ?? "unparsed"} attempted=${inlineChecklist?.attempted ?? "unparsed"} skipped=${inlineChecklist?.skipped ?? "unparsed"} unanchored=${inlineChecklist?.unanchored ?? "unparsed"}`,
    },
  ];

  return {
    assertions,
    runId,
    degraded,
    summaryPresent: Boolean(summary),
    allPass: assertions.every((a) => a.pass),
  };
}

// --- GitHub API client ------------------------------------------------------

export class ApiError extends Error {
  constructor(status, method, path, snippet) {
    super(`GitHub API ${method} ${path} failed with HTTP ${status}: ${snippet}`);
    this.status = status;
    this.method = method;
    this.path = path;
  }
}

export function missingClassicScopes(scopesHeader) {
  // Fine-grained tokens and GitHub App installation tokens send an empty
  // X-OAuth-Scopes header; classic PAT/OAuth scopes are required instead.
  // Deleting a repo needs the `delete_repo` scope specifically: the
  // 2026-12-27 live run proved every other scope present still 403s.
  const required = ["repo", "admin:org", "delete_repo"];
  const present = String(scopesHeader ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (present.length === 0) return [];
  return required.filter((scope) => !present.includes(scope));
}

export function createClient(token, { fetchImpl = fetch } = {}) {
  let observedScopes = "";
  async function request(method, path, body) {
    const res = await fetchImpl(`https://api.github.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    observedScopes = res.headers?.get?.("x-oauth-scopes") ?? observedScopes;
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      throw new ApiError(res.status, method, path, (json?.message ?? text).slice(0, 300));
    }
    return json;
  }
  return {
    request,
    get scopes() {
      return observedScopes;
    },
    get: (path) => request("GET", path),
    post: (path, body) => request("POST", path, body),
    put: (path, body) => request("PUT", path, body),
    delete: (path) => request("DELETE", path),
  };
}

export class BlockerError extends Error {
  constructor(message) {
    super(message);
    this.isBlocker = true;
  }
}

function log(message) {
  console.log(`[smoke] ${new Date().toISOString()} ${message}`);
}

// Probe candidates by absolute path; use accessSync X_OK so a
// non-executable shim earlier in the list cannot mask a working gh
// (javascript:S4036 note: the absolute-path approach also prevents
// PATH inheritance).
const GH_CANDIDATES = ["/usr/local/bin/gh", "/opt/homebrew/bin/gh", "/usr/bin/gh"];

/**
 * Resolve the smoke tool's GitHub token.
 *
 * Returns one of four self-describing shapes:
 *   - `string` — token from BOOP_SMOKE_GH_TOKEN / GH_TOKEN / GITHUB_TOKEN or `gh auth token`
 *   - `{ kind: "notFound", candidates: string[] }` — no executable gh at any probed path
 *   - `{ kind: "authFailed", path: string, error: unknown }` — gh ran but `auth token` failed
 *   - `{ kind: "empty", path: string }` — `gh auth token` succeeded with empty output
 *
 * Callers must narrow with `typeof result === "string"` before using a token.
 */
export function resolveToken({
  candidates = GH_CANDIDATES,
  access = accessSync,
  exec = execFileSync,
  env = process.env,
} = {}) {
  const fromEnv = env.BOOP_SMOKE_GH_TOKEN || env.GH_TOKEN || env.GITHUB_TOKEN;
  if (fromEnv) return fromEnv;
  const found = candidates.find((candidate) => {
    try {
      access(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
  if (!found) return { kind: "notFound", candidates };
  try {
    const token = exec(found, ["auth", "token"], { encoding: "utf8" }).trim();
    return token || { kind: "empty", path: found };
  } catch (err) {
    return { kind: "authFailed", path: found, error: err };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- Preflight / repo / fixture ---------------------------------------------

export async function checkAppInstallation(client, org, appSlug) {
  let installations = [];
  for (let page = 1; page <= 3; page += 1) {
    const res = await client.get(
      `/orgs/${org}/installations?per_page=100&page=${page}`,
    );
    installations = installations.concat(res?.installations ?? []);
    if (!res?.installations?.length) break;
  }
  const found = installations.find((i) => i.app_slug === appSlug);
  if (!found) {
    throw new BlockerError(
      `BoopPr GitHub App (slug ${appSlug}) has no installation on org ${org}. ` +
        `Maintainer action: install the app on the org (repository_selection "all" required).`,
    );
  }
  if (found.repository_selection !== "all") {
    throw new BlockerError(
      `BoopPr installation ${found.id} on ${org} has repository_selection=${found.repository_selection}, not "all". ` +
        `The harness deletes and recreates the scratch repo, which a selected-repositories install does not survive. ` +
        `Maintainer action: reinstall with "all repositories" access.`,
    );
  }
  return found;
}

async function ensureScratchRepo(client, org, repo) {
  try {
    const existing = await client.get(`/repos/${org}/${repo}`);
    if (!existing.private) {
      throw new BlockerError(
        `${org}/${repo} already exists and is PUBLIC. Refusing to run the smoke against a public scratch repo.`,
      );
    }
    log(`reusing existing private scratch repo ${org}/${repo} (retained from an earlier failure)`);
    return existing;
  } catch (err) {
    if (!(err instanceof ApiError) || err.status !== 404) throw err;
  }
  const created = await client.post(`/orgs/${org}/repos`, {
    name: repo,
    private: true,
    auto_init: true,
    description:
      "Disposable BoopPr live-delivery smoke scratch repo (#1127/#875). Harness-managed; may be deleted by the smoke.",
  });
  log(`created private scratch repo ${created.full_name}`);
  return created;
}

async function openFixturePr(client, org, repo, repoInfo) {
  const base = repoInfo.default_branch || "main";
  const baseRef = await client.get(`/repos/${org}/${repo}/git/ref/heads/${base}`);
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const branch = `smoke-fixture-${stamp}`;
  await client.post(`/repos/${org}/${repo}/git/refs`, {
    ref: `refs/heads/${branch}`,
    sha: baseRef.object.sha,
  });
  for (const file of FIXTURE_FILES) {
    await client.put(`/repos/${org}/${repo}/contents/${file.path}`, {
      message: file.message,
      branch,
      content: Buffer.from(file.content, "utf8").toString("base64"),
    });
  }
  const pr = await client.post(`/repos/${org}/${repo}/pulls`, {
    title: `smoke: eval fixture for live delivery canary ${stamp}`,
    head: branch,
    base,
    body: [
      "Harness-opened fixture PR for the BoopPr mode=github live smoke",
      "(qubitquilt/boop#1127; nightly canary qubitquilt/boop#875).",
      "The eval call is the deliberate finding surface. This PR is",
      "deleted with its scratch repo on a successful smoke run.",
    ].join("\n"),
  });
  log(`opened fixture PR ${pr.html_url}`);
  return pr;
}

async function pollAssertions(client, org, repo, prNumber, headSha, cfg) {
  const deadline = Date.now() + cfg.timeoutSecs * 1000;
  let summarySince = null;
  let last = null;
  for (;;) {
    const [issueComments, reviewComments] = await Promise.all([
      client.get(`/repos/${org}/${repo}/issues/${prNumber}/comments?per_page=100`),
      client.get(`/repos/${org}/${repo}/pulls/${prNumber}/comments?per_page=100`),
    ]);
    last = evaluateAssertions({
      headSha,
      issueComments: Array.isArray(issueComments) ? issueComments : [],
      reviewComments: Array.isArray(reviewComments) ? reviewComments : [],
    });
    const failing = last.assertions.filter((a) => !a.pass).map((a) => a.id);
    log(
      `poll: run=${last.runId ?? "pending"} summary=${last.summaryPresent} inline-ok=${!failing.includes("inline-comment")} failing=[${failing.join(",")}]`,
    );
    if (last.allPass) return last;
    if (last.summaryPresent) {
      summarySince ??= Date.now();
      if (last.degraded) return last; // terminal: Job finished degraded
      if (Date.now() - summarySince > cfg.summaryGraceSecs * 1000) return last; // inlines stage is over
    }
    if (Date.now() > deadline) return last;
    await sleep(cfg.pollSecs * 1000);
  }
}

// Admin run-detail artifact rows serialize store.Artifact: id, run_id,
// kind, s3_key, size_bytes, sha256, uploaded, created_at — there is no
// name/path. The wrong-JSON trap is real: freeze manifests also carry
// kind "manifest" (keys like .../manifest/input.json), so the match is
// the artifact.manifest.json basename in s3_key, never a substring.
export function findManifestArtifact(artifacts) {
  const rows = Array.isArray(artifacts) ? artifacts : [];
  return (
    rows.find((a) => {
      const key = String(a?.s3_key ?? "");
      const basename = key.split("/").pop();
      return basename === "artifact.manifest.json" && (a?.kind === "manifest" || !a?.kind);
    }) ?? null
  );
}

// Optional strict manifest read. Session JWTs live 24h, so this is a
// manual-run aid, never a durable CI dependency; failures only warn and
// the by-delivery proof stands.
async function fetchManifest(runId, cfg) {
  const cookie = process.env.BOOP_SMOKE_ADMIN_SESSION_COOKIE;
  if (!cookie || !runId) return null;
  try {
    const headers = {
      Accept: "application/json",
      Cookie: cookie.includes("=") ? cookie : `boop_admin_session=${cookie}`,
    };
    const detailRes = await fetch(`${cfg.receiverUrl}/api/admin/runs/${runId}`, { headers });
    if (!detailRes.ok) throw new Error(`HTTP ${detailRes.status}`);
    const detail = await detailRes.json();
    const artifact = findManifestArtifact(detail.artifacts);
    if (!artifact?.id) throw new Error("no manifest artifact in run detail");
    const rawRes = await fetch(
      `${cfg.receiverUrl}/api/admin/runs/${runId}/artifacts/${artifact.id}/raw`,
      { headers },
    );
    if (!rawRes.ok) throw new Error(`HTTP ${rawRes.status}`);
    return await rawRes.json();
  } catch (err) {
    log(`optional manifest fetch skipped: ${err.message}`);
    return null;
  }
}

// --- Nightly ticket-on-failure (#875, decision 5) ---------------------------

async function searchOpenIssues(client, ticketRepo, phrase) {
  // Phrase-quoted: the date marker tokenizes on hyphens unquoted, which
  // would match other nights' tickets and defeat the per-night dedupe.
  const q = encodeURIComponent(`repo:${ticketRepo} is:issue is:open "${phrase}"`);
  const res = await client.get(`/search/issues?q=${q}&per_page=20`);
  return res?.items ?? [];
}

async function openNightlyTicket(client, cfg, date, failures, retainedPrUrl, runId) {
  const marker = nightlyMarker(date);
  const existing = await searchOpenIssues(client, cfg.ticketRepo, marker);
  if (existing.length > 0) {
    log(`nightly ticket already open for ${date}: ${existing[0].html_url} (deduped)`);
    return existing[0];
  }
  const [owner, name] = cfg.ticketRepo.split("/");
  let labels = [];
  try {
    const defined = await client.get(`/repos/${owner}/${name}/labels?per_page=100`);
    const names = new Set((defined ?? []).map((l) => l.name));
    labels = ["canary-failed", "area/ci", "priority:high"].filter((l) => names.has(l));
  } catch {
    labels = [];
  }
  const runRef = process.env.GITHUB_RUN_ID
    ? `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : "local run";
  const issue = await client.post(`/repos/${owner}/${name}/issues`, {
    title: nightlyTitle(date),
    labels,
    body: [
      `The nightly mode=github canary failed on ${date} (UTC). Exactly one ticket per broken night (decision 2026-12-27).`,
      "",
      `- workflow run: ${runRef}`,
      `- review run id: ${runId ?? "unavailable (no summary footer)"}`,
      `- retained scratch PR: ${retainedPrUrl}`,
      `- marker: ${marker}`,
      "",
      "Failing assertions:",
      ...failures.map((a) => `- ${a.id}: ${a.detail}`),
      "",
      "Teardown retained the scratch repo/PR for debugging per decision 4.",
    ].join("\n"),
  });
  log(`opened nightly failure ticket ${issue.html_url}`);
  return issue;
}

async function postRecoveryComment(client, cfg, date, runId, prUrl) {
  const open = await searchOpenIssues(
    client,
    cfg.ticketRepo,
    "nightly mode=github smoke failed",
  );
  if (!open.length) return;
  const latest = open.sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  const [owner, name] = cfg.ticketRepo.split("/");
  const comments = await client.get(
    `/repos/${owner}/${name}/issues/${latest.number}/comments?per_page=100`,
  );
  const already = (comments ?? []).some((c) =>
    String(c.body ?? "").includes(`recovered ${date}`),
  );
  if (already) return;
  await client.post(`/repos/${owner}/${name}/issues/${latest.number}/comments`, {
    body: `Recovery: nightly mode=github smoke passed ${date} (review run ${runId ?? "unknown"}, PR ${prUrl} deleted on success). Not auto-closing per decision 5.`,
  });
  log(`posted recovery comment on ${latest.html_url}`);
}

// --- Modes --------------------------------------------------------------------

export const USAGE = [
  "Usage:",
  "  node tools/github-smoke/smoke.mjs [--nightly DATE | --nightly=DATE]",
  "  node tools/github-smoke/smoke.mjs [--dry-run | --preflight-only | --seed-invalid-token]",
  "Modes are exclusive: at most one mode flag. DATE is YYYY-MM-DD (UTC).",
  "Unknown arguments fail fast with this usage and never start a run.",
].join("\n");

export class UsageError extends Error {}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseArgs(argv) {
  const modes = [];
  let nightlyDate = null;
  const setMode = (mode, flag) => modes.push({ mode, flag });
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") setMode("dry-run", arg);
    else if (arg === "--preflight-only") setMode("preflight", arg);
    else if (arg === "--seed-invalid-token") setMode("seed-invalid-token", arg);
    else if (arg === "--nightly" || arg.startsWith("--nightly=")) {
      let value = arg === "--nightly" ? argv[i + 1] : arg.slice("--nightly=".length);
      if (arg === "--nightly") {
        if (!value || value.startsWith("--")) {
          throw new UsageError(`--nightly requires a YYYY-MM-DD date argument\n${USAGE}`);
        }
        i += 1;
      }
      if (!DATE_RE.test(value ?? "")) {
        throw new UsageError(`--nightly date must be YYYY-MM-DD, got "${value ?? ""}"\n${USAGE}`);
      }
      nightlyDate = value;
      setMode("nightly", "--nightly");
    } else if (arg.startsWith("--")) {
      throw new UsageError(`unrecognised argument ${arg}\n${USAGE}`);
    } else {
      throw new UsageError(`unexpected positional argument ${arg}\n${USAGE}`);
    }
  }
  if (modes.length > 1) {
    throw new UsageError(
      `conflicting mode flags: ${modes.map((m) => m.flag).join(", ")} — choose exactly one mode\n${USAGE}`,
    );
  }
  return { mode: modes[0]?.mode ?? "run", nightlyDate };
}

function readConfig() {
  const num = (env, fallback) => {
    const v = Number(process.env[env]);
    return Number.isFinite(v) && v > 0 ? v : fallback;
  };
  return {
    org: process.env.BOOP_SMOKE_ORG || DEFAULTS.org,
    repo: process.env.BOOP_SMOKE_REPO || DEFAULTS.repo,
    appSlug: process.env.BOOP_SMOKE_APP_SLUG || DEFAULTS.appSlug,
    ticketRepo: process.env.BOOP_SMOKE_TICKET_REPO || DEFAULTS.ticketRepo,
    receiverUrl: (process.env.BOOP_SMOKE_RECEIVER_URL || DEFAULTS.receiverUrl).replace(/\/$/, ""),
    timeoutSecs: num("BOOP_SMOKE_TIMEOUT_SECS", DEFAULTS.timeoutSecs),
    pollSecs: num("BOOP_SMOKE_POLL_SECS", DEFAULTS.pollSecs),
    summaryGraceSecs: num("BOOP_SMOKE_SUMMARY_GRACE_SECS", DEFAULTS.summaryGraceSecs),
  };
}

async function runSeedInvalidToken() {
  const client = createClient("invalid-seeded-token-for-boop-1127");
  try {
    await client.get("/user");
    console.error("[smoke] seeded invalid token unexpectedly authenticated");
    return 1;
  } catch (err) {
    // The acceptance shape: the failure is loud and the API error (the
    // caller-visible octokit error) is surfaced in the run log verbatim.
    console.error(`[smoke] seeded revoked token failed loudly as expected: ${err.message}`);
    return 0;
  }
}

async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`[smoke] ${err.message}`);
      return 2;
    }
    throw err;
  }
  const cfg = readConfig();

  if (args.mode === "dry-run") {
    log(`dry-run plan: org=${cfg.org} repo=${cfg.repo} app=${cfg.appSlug} ticketRepo=${cfg.ticketRepo}`);
    const tokenResult = resolveToken();
    const tokenDesc = typeof tokenResult === "string"
      ? "token present"
      : tokenResult.kind === "authFailed"
        ? `resolveToken()=${JSON.stringify({ kind: tokenResult.kind, path: tokenResult.path, error: String(tokenResult.error?.message ?? tokenResult.error) })}`
        : `resolveToken()=${JSON.stringify(tokenResult)}`;
    log(`dry-run plan: ${tokenDesc} timeout=${cfg.timeoutSecs}s poll=${cfg.pollSecs}s`);
    log("dry-run plan: ensure repo -> check App all-repos install -> fixture branch+files -> PR -> poll assertions -> teardown (success deletes repo, failure retains)");
    return 0;
  }

  if (args.mode === "seed-invalid-token") return runSeedInvalidToken();

  const tokenResult = resolveToken();
  const token = typeof tokenResult === "string" ? tokenResult : null;
  if (!token) {
    if (tokenResult.kind === "notFound") {
      console.error(
        `[smoke] BLOCKER: no executable \`gh\` found at any of: ${tokenResult.candidates.join(", ")}. ` +
          `Install gh at one of those paths (or a compatible shim), or set BOOP_SMOKE_GH_TOKEN. ` +
          `Not inventing credentials.`,
      );
    } else if (tokenResult.kind === "authFailed") {
      console.error(
        `[smoke] BLOCKER: gh at ${tokenResult.path} exists but \`gh auth token\` failed (${tokenResult.error?.message ?? tokenResult.error}). ` +
          `Authenticate gh locally (run \`gh auth login\`), or set BOOP_SMOKE_GH_TOKEN. ` +
          `Not inventing credentials.`,
      );
    } else if (tokenResult.kind === "empty") {
      console.error(
        `[smoke] BLOCKER: gh at ${tokenResult.path} returned an empty token. ` +
          `Authenticate gh locally (run \`gh auth login\`), or set BOOP_SMOKE_GH_TOKEN. ` +
          `Not inventing credentials.`,
      );
    } else {
      console.error(
        `[smoke] BLOCKER: no GitHub token. Set BOOP_SMOKE_GH_TOKEN (Actions secret of the same name) or authenticate gh locally. Not inventing credentials.`,
      );
    }
    return 2;
  }
  const client = createClient(token);

  try {
    const me = await client.get("/user");
    log(`authenticated as ${me.login}`);
    const missing = missingClassicScopes(client.scopes);
    if (missing.length > 0) {
      throw new BlockerError(
        `token is missing classic scope(s): ${missing.join(", ")} (observed scopes: ${client.scopes}). ` +
          `Teardown deletes the scratch repo, which needs delete_repo. Maintainer action: provision the BOOP_SMOKE_GH_TOKEN secret with repo + admin:org + delete_repo (or a fine-grained token with Administration write on the org).`,
      );
    }
    const install = await checkAppInstallation(client, cfg.org, cfg.appSlug);
    log(`BoopPr installation ${install.id} on ${cfg.org}: repository_selection=all`);
    if (args.mode === "preflight") {
      let repoInfo = null;
      try {
        repoInfo = await client.get(`/repos/${cfg.org}/${cfg.repo}`);
      } catch (err) {
        if (!(err instanceof ApiError) || err.status !== 404) throw err;
      }
      log(
        repoInfo
          ? `preflight OK: ${cfg.org}/${cfg.repo} exists (private=${repoInfo.private}); harness would reuse it`
          : `preflight OK: ${cfg.org}/${cfg.repo} does not exist yet; harness will create it (App covers new repos, repository_selection=all)`,
      );
      return 0;
    }
  } catch (err) {
    if (err instanceof BlockerError || err instanceof ApiError) {
      console.error(`[smoke] BLOCKER: ${err.message}`);
      return 2;
    }
    throw err;
  }

  let repoInfo = null;
  let pr = null;
  let evaluation = null;
  let failure = null;
  try {
    repoInfo = await ensureScratchRepo(client, cfg.org, cfg.repo);
    pr = await openFixturePr(client, cfg.org, cfg.repo, repoInfo);
    const headSha = pr.head?.sha;
    if (!headSha) throw new Error("fixture PR response carries no head SHA");
    evaluation = await pollAssertions(client, cfg.org, cfg.repo, pr.number, headSha, cfg);
    const manifest = evaluation.allPass
      ? await fetchManifest(evaluation.runId, cfg)
      : null;
    if (manifest) {
      const strict = evaluateAssertions({
        headSha,
        issueComments: [],
        reviewComments: [],
        manifest,
      });
      const modeAssertion = strict.assertions.find((a) => a.id === "artifact-mode-github");
      log(`strict manifest check: mode=${manifest?.run?.mode} delivered=${manifest?.totals?.deliveredToGithub}`);
      if (!modeAssertion.pass) {
        evaluation = {
          ...evaluation,
          allPass: false,
          assertions: evaluation.assertions.map((a) =>
            a.id === "artifact-mode-github" ? modeAssertion : a,
          ),
        };
      }
    }
  } catch (err) {
    failure = err;
  }

  let succeeded = !failure && evaluation?.allPass;
  for (const a of evaluation?.assertions ?? []) {
    log(`assertion ${a.id}: ${a.pass ? "PASS" : "FAIL"} — ${a.detail}`);
  }
  if (failure) console.error(`[smoke] smoke failed: ${failure.message}`);

  if (succeeded) {
    log(`teardown: deleting scratch repo ${cfg.org}/${cfg.repo}`);
    try {
      await client.delete(`/repos/${cfg.org}/${cfg.repo}`);
    } catch (err) {
      // A passing review whose repo survives is not a clean pass: the
      // 2026-12-27 live run hit exactly this (token without delete_repo)
      // and the old code crashed after printing all-pass assertions.
      failure = new BlockerError(
        `teardown delete of ${cfg.org}/${cfg.repo} failed: ${err.message}. ` +
          `All review assertions passed, but the scratch repo was retained contrary to decision 4. ` +
          `Maintainer action: grant the token delete_repo (classic) or Administration write (fine-grained), then re-run; the harness reuses and deletes the retained repo on the next success.`,
      );
      succeeded = false;
    }
    if (succeeded) {
      log(`smoke PASSED (review run ${evaluation.runId})`);
      if (args.mode === "nightly") {
        const date = args.nightlyDate || new Date().toISOString().slice(0, 10);
        await postRecoveryComment(client, cfg, date, evaluation.runId, pr.html_url);
      }
      return 0;
    }
  }

  const retainedUrl = pr?.html_url ?? (repoInfo?.html_url ? `${repoInfo.html_url} (no PR opened)` : "unavailable");
  log(`teardown: FAILURE retains scratch evidence at ${retainedUrl}`);
  if (args.mode === "nightly") {
    const date = args.nightlyDate || new Date().toISOString().slice(0, 10);
    const failures = [
      ...(failure ? [{ id: "harness-error", detail: failure.message }] : []),
      ...(evaluation?.assertions ?? []).filter((a) => !a.pass),
    ];
    await openNightlyTicket(client, cfg, date, failures, retainedUrl, evaluation?.runId);
  }
  return failure instanceof BlockerError ? 2 : 1;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`[smoke] fatal: ${err.stack ?? err.message}`);
      process.exit(1);
    });
}
