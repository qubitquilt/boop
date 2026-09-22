"use client";

import { useState } from "react";
import { FeedbackForm } from "@boop/ui";
import type {
  FeedbackListResponse,
  TenantFinding,
} from "@boop/api-client/src/tenant";
import type { components } from "@boop/api-client/src/types.gen";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";

/**
 * BOOP-281e / D5: the feedback tab. Lists existing rows and
 * hosts the BOOP-278 FeedbackForm; onSubmit maps to
 * recordTenantFeedback, then prepends the created row.
 * Server 422s (a cross-run finding_pk) surface through
 * BoopApiError.param.
 */

type FeedbackRequest = components["schemas"]["FeedbackRequest"];
type ReviewFeedback = components["schemas"]["ReviewFeedback"];

const list: React.CSSProperties = { display: "flex", flexDirection: "column", gap: "0.5rem" };
const row: React.CSSProperties = {
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "0.6rem 0.8rem",
  fontSize: "0.85rem",
};
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)" };

export function FeedbackTab({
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
      const created = (await tenantApi().recordTenantFeedback(slug, runID, payload)) as ReviewFeedback;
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
        setError(String(err));
      }
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1rem", maxWidth: 720 }}>
      <FeedbackForm
        findings={findings
          .filter((f) => f.posted)
          .map((f) => ({ pk: f.pk, path: f.path ?? "", line: f.line ?? undefined, title: f.headline }))}
        onSubmit={submit}
      />
      {saved ? <p style={{ color: "var(--boop-status-succeeded-fg, #1a6b3c)" }}>Feedback recorded — thank you.</p> : null}
      {error ? <p role="alert">{error}</p> : null}

      <div>
        <h3 style={{ margin: "0 0 0.5rem", fontSize: "1rem" }}>Feedback on this run</h3>
        <div style={list}>
          {rows.map((f) => (
            <div key={f.id} style={row}>
              <strong>
                {f.rating}/5 · {f.category}
              </strong>
              {f.comment ? <p style={{ margin: "0.25rem 0 0" }}>{f.comment}</p> : null}
              <div style={muted}>
                {fmtDateTime(f.created_at)}
                {f.finding_pks?.length ? ` · findings ${f.finding_pks.join(", ")}` : ""}
              </div>
            </div>
          ))}
          {rows.length === 0 ? <p style={muted}>No feedback yet.</p> : null}
        </div>
      </div>
    </div>
  );
}
