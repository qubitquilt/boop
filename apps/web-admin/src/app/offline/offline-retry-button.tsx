"use client";

import { Button } from "@boop/ui";

export function OfflineRetryButton() {
  return (
    <Button
      type="button"
      variant="primary"
      data-boop-touch=""
      onClick={() => window.location.reload()}
    >
      Try again
    </Button>
  );
}
