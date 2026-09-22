"use client";

// BOOP-286c: the secrets tab. The tenant_secrets store
// (BOOP-283) has not landed, so there are no fingerprints to
// mirror yet — the tab renders the honest empty state and
// adopts the admin secrets mirror when 283 ships.

export function SecretsTab() {
  return (
    <div style={{ maxWidth: 560 }}>
      <h3 style={{ marginTop: 0 }}>Secrets</h3>
      <p style={{ color: "var(--boop-color-muted)" }}>
        No tenant secrets are registered yet. Per-tenant secret
        storage (fingerprints + last-rotation stamps) lands with
        BOOP-283&#39;s tenant_secrets table; this tab mirrors it
        read-only from then on.
      </p>
    </div>
  );
}
