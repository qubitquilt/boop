"use client";

import { Button } from "@boop/ui";
import {
  ReviewTriggerNotice,
  useReviewTrigger,
} from "@/app/_components/review-trigger";
import type { PRState } from "@/lib/pr-state";

/**
 * The PR hub's primary action. It shares the feed's trigger flow
 * (useReviewTrigger) and mirrors the feed's gate: a merged or closed
 * PR cannot be queued from the hub either. The receiver accepts the
 * request, so the UI is the only place this rule lives.
 */
export function ReviewNowButton({
  slug,
  owner,
  repo,
  number,
  state,
}: {
  slug: string;
  owner: string;
  repo: string;
  number: number;
  state: PRState;
}) {
  const { pendingKey, notice, trigger } = useReviewTrigger(slug);
  const busy = pendingKey !== null;
  const disabled = busy || state !== "open";

  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        size="sm"
        disabled={disabled}
        title={state === "open" ? undefined : "Only open pull requests can be reviewed."}
        onClick={() => void trigger("detail", owner, repo, number)}
      >
        {busy ? "Queuing…" : "Review now"}
      </Button>
      <ReviewTriggerNotice notice={notice} slug={slug} className="max-w-sm" />
    </div>
  );
}
