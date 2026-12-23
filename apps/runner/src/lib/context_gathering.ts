// BOOP-534 (#1044): context-gathering stage — collects PR description,
// PR comments, and any linked GitHub issue before the freeze boundary so
// the linked issue's bytes and SHA-256 digest are frozen into the input
// manifest and available to ticket-completion evaluation.

import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical.ts";
import { compareCodeUnit } from "./strings.ts";
import type { Ctx, Deps, State } from "../types.ts";

/** A parsed GitHub issue reference extracted from a PR description or title. */
export type LinkedIssueRef = {
  owner: string;
  repo: string;
  number: number;
  source: "closing-keyword";
};

/** The frozen linked GitHub issue payload captured before the freeze boundary. */
export type FrozenLinkedIssue = {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  state: string;
  labels: string[];
  url: string | null;
};

/** One PR issue comment captured during context gathering. */
export type GatheredPrComment = {
  id: number;
  author: string;
  body: string;
};

export type LinkedIssueStatus = "present" | "none" | "unavailable";

/** Complete output of the context-gathering stage. */
export type GatheredPrContext = {
  title: string;
  body: string;
  comments: GatheredPrComment[];
  linkedIssueRef: LinkedIssueRef | null;
  linkedIssue: FrozenLinkedIssue | null;
  linkedIssueStatus: LinkedIssueStatus;
  /** Canonical JSON of the frozen linked issue (empty when absent). */
  linkedIssueCanonicalJson: string;
  /** Lowercase 64-char SHA-256 hex digest of linkedIssueCanonicalJson (empty when absent). */
  linkedIssueDigest: string;
  /** UTF-8 byte length of linkedIssueCanonicalJson (0 when absent). */
  linkedIssueBytes: number;
};

const TEXT = new TextEncoder();
const MAX_COMMENTS = 50;
const MAX_COMMENT_CHARS = 4000;
const MAX_ISSUE_BODY_CHARS = 32_000;

// GitHub closing keywords: close(s|d), fix(es|ed), resolve(s|d),
// optionally followed by a colon, then either:
//   - https://github.com/<owner>/<repo>/issues/<number>
//   - <owner>/<repo>#<number>
//   - #<number>
const LINKED_ISSUE_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)|([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)|#(\d+))\b/i;

/**
 * Extract the first linked GitHub issue from a PR description (or title)
 * using GitHub's closing-keyword syntax. Returns null when no linked
 * issue is referenced.
 */
export function parseLinkedGitHubIssue(
  text: string | null | undefined,
  defaultOwner: string,
  defaultRepo: string,
): LinkedIssueRef | null {
  if (!text) return null;
  const match = LINKED_ISSUE_RE.exec(text);
  if (!match) return null;

  // Full URL match: groups 1, 2, 3
  if (match[1] && match[2] && match[3]) {
    const num = Number(match[3]);
    if (Number.isInteger(num) && num > 0) {
      return { owner: match[1], repo: match[2], number: num, source: "closing-keyword" };
    }
  }
  // Cross-repo owner/repo#number match: groups 4, 5, 6
  if (match[4] && match[5] && match[6]) {
    const num = Number(match[6]);
    if (Number.isInteger(num) && num > 0) {
      return { owner: match[4], repo: match[5], number: num, source: "closing-keyword" };
    }
  }
  // Same-repo #number match: group 7
  if (match[7]) {
    const num = Number(match[7]);
    if (Number.isInteger(num) && num > 0 && defaultOwner && defaultRepo) {
      return { owner: defaultOwner, repo: defaultRepo, number: num, source: "closing-keyword" };
    }
  }
  return null;
}

/** Format a linked issue reference as `owner/repo#number`. */
export function formatLinkedIssueRef(ref: Pick<LinkedIssueRef, "owner" | "repo" | "number">): string {
  return `${ref.owner}/${ref.repo}#${ref.number}`;
}

/**
 * Freeze a linked GitHub issue into canonical JSON and compute its
 * content-addressed SHA-256 digest and byte size.
 */
export function freezeLinkedIssue(issue: FrozenLinkedIssue): {
  canonical: string;
  digest: string;
  bytes: number;
} {
  const payload = {
    owner: issue.owner,
    repo: issue.repo,
    number: issue.number,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    labels: [...issue.labels].sort(compareCodeUnit),
  };
  const canonical = canonicalJson(payload);
  const encoded = TEXT.encode(canonical);
  const digest = createHash("sha256").update(encoded).digest("hex");
  return { canonical, digest, bytes: encoded.byteLength };
}

function normalizeLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim() !== "") {
      out.push(item.trim());
    } else if (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string") {
      const name = ((item as { name: string }).name).trim();
      if (name !== "") out.push(name);
    }
  }
  return out.sort(compareCodeUnit);
}

function isBoopComment(body: string): boolean {
  return (
    body.includes("<!-- boop-status -->") ||
    body.includes("<!-- boop-review-id:") ||
    body.includes("<!-- boop-head-sha:")
  );
}

/**
 * Gather PR description, non-bot PR comments, and any linked GitHub issue.
 *
 * Fail-soft by design: missing Octokit methods or GitHub API errors degrade
 * cleanly (recording `linkedIssueStatus: "unavailable"` when a linked issue
 * could not be fetched) and never abort the review.
 */
export async function gatherPrContext(
  ctx: Ctx,
  deps: Pick<Deps, "log" | "errlog">,
  state: Pick<State, "octokit">,
): Promise<GatheredPrContext> {
  const title = (ctx.prTitle ?? "").trim();
  const body = (ctx.prBody ?? "").trim();
  const octokit = state.octokit;

  // 1. Gather PR comments (excluding BoopPr's own status/summary comments).
  const comments: GatheredPrComment[] = [];
  const prNumber = Number(ctx.prNumber);
  if (
    octokit?.rest?.issues?.listComments &&
    ctx.prOwner &&
    ctx.prRepo &&
    Number.isInteger(prNumber) &&
    prNumber > 0
  ) {
    try {
      const res = await octokit.rest.issues.listComments({
        owner: ctx.prOwner,
        repo: ctx.prRepo,
        issue_number: prNumber,
        per_page: MAX_COMMENTS,
      });
      for (const c of res?.data ?? []) {
        const text = typeof c.body === "string" ? c.body.trim() : "";
        if (!text || isBoopComment(text)) continue;
        comments.push({
          id: c.id,
          author: c.user?.login ?? "unknown",
          body: text.length > MAX_COMMENT_CHARS ? `${text.slice(0, MAX_COMMENT_CHARS)}…` : text,
        });
        if (comments.length >= MAX_COMMENTS) break;
      }
    } catch (err) {
      deps.log("context-gathering", "PR comments unavailable; continuing without comments", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Parse linked GitHub issue from PR description, falling back to PR title.
  const linkedIssueRef =
    parseLinkedGitHubIssue(body, ctx.prOwner, ctx.prRepo) ??
    parseLinkedGitHubIssue(title, ctx.prOwner, ctx.prRepo);

  if (!linkedIssueRef) {
    return {
      title,
      body,
      comments,
      linkedIssueRef: null,
      linkedIssue: null,
      linkedIssueStatus: "none",
      linkedIssueCanonicalJson: "",
      linkedIssueDigest: "",
      linkedIssueBytes: 0,
    };
  }

  // 3. Fetch the linked GitHub issue and freeze its text with a SHA-256 digest.
  const getIssue = octokit?.rest?.issues?.get;
  if (!getIssue) {
    deps.log("context-gathering", "GitHub issues.get unavailable; skipping linked issue fetch", {
      ref: formatLinkedIssueRef(linkedIssueRef),
    });
    return {
      title,
      body,
      comments,
      linkedIssueRef,
      linkedIssue: null,
      linkedIssueStatus: "unavailable",
      linkedIssueCanonicalJson: "",
      linkedIssueDigest: "",
      linkedIssueBytes: 0,
    };
  }

  try {
    const res = await getIssue({
      owner: linkedIssueRef.owner,
      repo: linkedIssueRef.repo,
      issue_number: linkedIssueRef.number,
    });
    const data = res?.data;
    if (!data || typeof data.title !== "string") {
      return {
        title,
        body,
        comments,
        linkedIssueRef,
        linkedIssue: null,
        linkedIssueStatus: "unavailable",
        linkedIssueCanonicalJson: "",
        linkedIssueDigest: "",
        linkedIssueBytes: 0,
      };
    }
    const rawBody = typeof data.body === "string" ? data.body : "";
    const issueBody =
      rawBody.length > MAX_ISSUE_BODY_CHARS
        ? `${rawBody.slice(0, MAX_ISSUE_BODY_CHARS)}…`
        : rawBody;
    const linkedIssue: FrozenLinkedIssue = {
      owner: linkedIssueRef.owner,
      repo: linkedIssueRef.repo,
      number: linkedIssueRef.number,
      title: data.title.trim(),
      body: issueBody,
      state: typeof data.state === "string" ? data.state : "unknown",
      labels: normalizeLabels(data.labels),
      url: typeof data.html_url === "string" ? data.html_url : null,
    };
    const frozen = freezeLinkedIssue(linkedIssue);
    return {
      title,
      body,
      comments,
      linkedIssueRef,
      linkedIssue,
      linkedIssueStatus: "present",
      linkedIssueCanonicalJson: frozen.canonical,
      linkedIssueDigest: frozen.digest,
      linkedIssueBytes: frozen.bytes,
    };
  } catch (err) {
    deps.log("context-gathering", "linked GitHub issue fetch failed; continuing without issue", {
      ref: formatLinkedIssueRef(linkedIssueRef),
      err: err instanceof Error ? err.message : String(err),
    });
    return {
      title,
      body,
      comments,
      linkedIssueRef,
      linkedIssue: null,
      linkedIssueStatus: "unavailable",
      linkedIssueCanonicalJson: "",
      linkedIssueDigest: "",
      linkedIssueBytes: 0,
    };
  }
}
