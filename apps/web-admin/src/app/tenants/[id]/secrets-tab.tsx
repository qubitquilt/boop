"use client";

import { EmptyState } from "@boop/ui";

// BOOP-286c: the secrets tab. The tenant_secrets store
// (BOOP-283) has not landed, so there are no fingerprints to
// mirror yet — the tab renders the honest empty state and
// adopts the admin secrets mirror when 283 ships.

export function SecretsTab() {
  return (
    <EmptyState
      title="No tenant secrets registered"
      description="Per-tenant secret storage (fingerprints + last-rotation stamps) lands with BOOP-283's tenant_secrets table; this tab mirrors it read-only from then on."
    />
  );
}
