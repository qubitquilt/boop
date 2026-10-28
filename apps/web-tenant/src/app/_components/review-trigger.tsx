"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { Alert, AlertDescription } from "@boop/ui";
import { BoopApiError, tenantApi } from "@/lib/client-api";

/**
 * The on-demand review trigger, shared by the PR feed and the PR hub.
 * The two surfaces had separate copies of the call and the 429/409
 * mapping; the copy had already drifted. The receiver sends the
 * duplicate run's id in the 409 body, so that notice can still offer a
 * "View run" link.
 */
export type ReviewNotice = {
  kind: "ok" | "err";
  text: string;
  runID?: string;
};

function duplicateRunID(error: BoopApiError): string | undefined {
  if (!error.body || typeof error.body !== "object") return undefined;
  const runID = (error.body as { run_id?: unknown }).run_id;
  return typeof runID === "string" && runID ? runID : undefined;
}

export function useReviewTrigger(slug: string) {
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<ReviewNotice | null>(null);

  const trigger = useCallback(
    async (key: string, owner: string, repo: string, number: number) => {
      setPendingKey(key);
      setNotice(null);
      try {
        const res = await tenantApi().triggerReview(slug, owner, repo, number);
        setNotice({
          kind: "ok",
          text: `Review queued (${res.status ?? "accepted"})`,
          runID: res.run_id ?? undefined,
        });
        return true;
      } catch (e) {
        if (e instanceof BoopApiError) {
          if (e.status === 429) {
            setNotice({
              kind: "err",
              text: "Rate limited — this workspace is at its on-demand review limit for now. Try again later.",
            });
          } else if (e.status === 409) {
            setNotice({
              kind: "err",
              text: "This commit is already queued or reviewed.",
              runID: duplicateRunID(e),
            });
          } else {
            setNotice({
              kind: "err",
              text: `Review could not be queued (${e.status}).`,
            });
          }
        } else {
          setNotice({ kind: "err", text: String(e) });
        }
        return false;
      } finally {
        setPendingKey(null);
      }
    },
    [slug],
  );

  return { pendingKey, notice, trigger };
}

export function ReviewTriggerNotice({
  notice,
  slug,
  className,
}: {
  notice: ReviewNotice | null;
  slug: string;
  className?: string;
}) {
  if (!notice) return null;
  return (
    <Alert
      role={notice.kind === "err" ? "alert" : "status"}
      variant={notice.kind === "err" ? "destructive" : "default"}
      className={className}
    >
      <AlertDescription className={notice.kind === "err" ? undefined : "text-status-succeeded-fg"}>
        {notice.text}
        {notice.runID ? (
          <>
            {" "}
            <Link
              href={`/t/${encodeURIComponent(slug)}/runs/${encodeURIComponent(notice.runID)}`}
              className="font-medium underline underline-offset-4"
            >
              View run
            </Link>
          </>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}
