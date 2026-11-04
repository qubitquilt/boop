"use client";

import { useId } from "react";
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
 *
 * BOOP-478: the reason a closed PR cannot be queued is helper text
 * under the button — a `title` is hover-only, invisible to touch and
 * screen readers.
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
  const reasonId = useId();
  const busy = pendingKey !== null;
  const disabled = busy || state !== "open";

  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        size="sm"
        disabled={disabled}
        aria-describedby={
          state !== "open" ? reasonId : undefined
        }
        onClick={() => void trigger(owner, repo, number)}
      >
        {busy ? "Queuing…" : "Review now"}
      </Button>
      {state !== "open" ? (
        <p id={reasonId} className="m-0 text-xs text-muted-foreground">
          Only open pull requests can be reviewed.
        </p>
      ) : null}
      <ReviewTriggerNotice notice={notice} slug={slug} className="max-w-sm" />
    </div>
  );
}
