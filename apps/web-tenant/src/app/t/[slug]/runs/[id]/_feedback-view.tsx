"use client";

import { useState } from "react";
import {
  Alert,
  AlertDescription,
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
    <div className="flex max-w-3xl flex-col gap-6">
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
        <Alert
          role="status"
          className="border-status-succeeded-bg bg-status-succeeded-bg text-status-succeeded-fg"
        >
          <AlertDescription>Feedback recorded. Thank you.</AlertDescription>
        </Alert>
      ) : null}
      {error ? (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Feedback on this run"
            subtitle={`${rows.length} ${rows.length === 1 ? "entry" : "entries"}`}
          />
        }
      >
        <div className="flex flex-col gap-2">
          {rows.map((f) => (
            <article
              key={f.id}
              className="rounded-md border bg-muted p-3 text-sm text-muted-foreground"
            >
              <strong className="text-foreground">
                {f.rating}/5 · {f.category}
              </strong>
              {f.comment ? (
                <p className="mb-0 mt-1 text-sm leading-relaxed">{f.comment}</p>
              ) : null}
              <p className="mb-0 mt-1 text-xs text-muted-foreground">
                {fmtDateTime(f.created_at)}
                {f.finding_pks?.length
                  ? ` · findings ${f.finding_pks.join(", ")}`
                  : ""}
              </p>
            </article>
          ))}
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">No feedback yet.</p>
          ) : null}
        </div>
      </Surface>
    </div>
  );
}
