"use client";

import { useState } from "react";
import {
  FeedbackForm,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type {
  FeedbackListResponse,
  TenantFinding,
} from "@boop/api-client/tenant";
import type { components } from "@boop/api-client/types.gen";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";

/**
 * BOOP-38 / D5: the feedback view: the feedback tab's client render
 * half. Lists existing rows and hosts the BOOP-35 FeedbackForm;
 * onSubmit maps to recordTenantFeedback, then prepends the created
 * row. The tab's server half (`feedback-tab.tsx`) fetches the
 * existing feedback and the findings the form offers.
 */

type FeedbackRequest = components["schemas"]["FeedbackRequest"];
type ReviewFeedback = components["schemas"]["ReviewFeedback"];

export function FeedbackView({
  slug,
  runID,
  initial,
  findings,
}: {
  slug: string;
  runID: string;
  initial: FeedbackListResponse;
  findings: TenantFinding[];
}) {
  const [rows, setRows] = useState<ReviewFeedback[]>(initial.feedback ?? []);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function submit(payload: FeedbackRequest) {
    setError(null);
    setSaved(false);
    try {
      const created = (await tenantApi().recordTenantFeedback(
        slug,
        runID,
        payload,
      )) as ReviewFeedback;
      setRows((prev) => [created, ...prev]);
      setSaved(true);
    } catch (err) {
      if (err instanceof BoopApiError) {
        setError(
          err.param
            ? `${err.param.field}: ${err.param.message}`
            : `The receiver rejected the feedback (${err.status}).`,
        );
      } else {
        // Not a receiver answer: a network drop or a client-side throw.
        // The raw fetch text ("TypeError: Failed to fetch") names an
        // implementation the reader cannot act on, so the alert names
        // the thing they can do instead.
        setError(
          "We could not send the feedback. Check your connection and try again.",
        );
      }
      // BOOP-475: rethrow so the form learns the write failed. It used
      // to resolve here, so FeedbackForm painted a "Submitted" label next to
      // this error.
      throw err;
    }
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-xl)",
        maxWidth: 720,
      }}
    >
      <FeedbackForm
        findings={findings
          .filter((f) => f.posted)
          .map((f) => ({
            pk: f.pk,
            path: f.path ?? "",
            line: f.line ?? undefined,
            title: f.headline,
          }))}
        onSubmit={submit}
      />
      {saved ? (
        <p
          style={{
            color: "var(--boop-accent-good)",
            fontSize: "var(--boop-font-size-sm)",
            margin: 0,
          }}
        >
          Feedback recorded. Thank you.
        </p>
      ) : null}
      {error ? (
        <p
          role="alert"
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
            margin: 0,
          }}
        >
          {error}
        </p>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Feedback on this run"
            subtitle={`${rows.length} ${rows.length === 1 ? "entry" : "entries"}`}
          />
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--boop-spacing-sm)" }}>
          {rows.map((f) => (
            <div
              key={f.id}
              style={{
                padding: "10px 14px",
                border: "1px solid var(--boop-border-soft)",
                borderRadius: "var(--boop-radius)",
                background: "var(--boop-surface-2)",
                fontSize: "var(--boop-font-size-sm)",
                color: "var(--boop-fg-soft)",
              }}
            >
              <strong style={{ color: "var(--boop-fg)" }}>
                {f.rating}/5 · {f.category}
              </strong>
              {f.comment ? (
                <p
                  style={{
                    margin: "4px 0 0",
                    color: "var(--boop-fg-soft)",
                    fontSize: "var(--boop-font-size-xs)",
                    lineHeight: 1.5,
                  }}
                >
                  {f.comment}
                </p>
              ) : null}
              <div
                style={{
                  color: "var(--boop-fg-faint)",
                  fontSize: "var(--boop-font-size-2xs)",
                  marginTop: 4,
                }}
              >
                {fmtDateTime(f.created_at)}
                {f.finding_pks?.length
                  ? ` · findings ${f.finding_pks.join(", ")}`
                  : ""}
              </div>
            </div>
          ))}
          {rows.length === 0 ? (
            <p
              style={{
                color: "var(--boop-fg-faint)",
                fontSize: "var(--boop-font-size-sm)",
              }}
            >
              No feedback yet.
            </p>
          ) : null}
        </div>
      </Surface>
    </div>
  );
}
