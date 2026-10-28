"use client";

import { useState } from "react";
import Link from "next/link";
import { Alert, AlertDescription, Button } from "@boop/ui";
import { BoopApiError, tenantApi } from "@/lib/client-api";

/**
 * The PR hub's primary action. The list has had this since BOOP-42;
 * the detail view did not, so a tenant had to go back to the feed to
 * review the PR they were already looking at.
 */
export function ReviewNowButton({
  slug,
  owner,
  repo,
  number,
}: {
  slug: string;
  owner: string;
  repo: string;
  number: number;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{
    kind: "ok" | "err";
    text: string;
    runID?: string;
  } | null>(null);

  async function trigger() {
    setBusy(true);
    setNotice(null);
    try {
      const res = await tenantApi().triggerReview(slug, owner, repo, number);
      setNotice({
        kind: "ok",
        text: `Review queued (${res.status ?? "accepted"})`,
        runID: res.run_id ?? undefined,
      });
    } catch (e) {
      if (e instanceof BoopApiError && e.status === 429) {
        setNotice({
          kind: "err",
          text: "Rate limited — try again later.",
        });
      } else if (e instanceof BoopApiError && e.status === 409) {
        setNotice({
          kind: "err",
          text: "This commit is already queued or reviewed.",
        });
      } else {
        setNotice({
          kind: "err",
          text: e instanceof BoopApiError ? `Review could not be queued (${e.status}).` : String(e),
        });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-2">
      <Button size="sm" disabled={busy} onClick={() => void trigger()}>
        {busy ? "Queuing…" : "Review now"}
      </Button>
      {notice ? (
        <Alert
          role={notice.kind === "err" ? "alert" : "status"}
          variant={notice.kind === "err" ? "destructive" : "default"}
          className="max-w-sm"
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
      ) : null}
    </div>
  );
}
