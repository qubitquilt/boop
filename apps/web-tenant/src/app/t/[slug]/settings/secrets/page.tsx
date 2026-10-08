"use client";

import { useCallback, useEffect, useState, use } from "react";
import { SecretInput } from "@boop/ui";
import type { TenantAuditResponse, TenantSecretStamp } from "@boop/api-client/tenant";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";

/**
 * BOOP-283d / D4-D5: the secrets screen. The OpenRouter
 * key replaces through <SecretInput> → PUT (fingerprint +
 * stamp only ever render; the value never comes back).
 * Rotation suggestions are generated client-side (D4 — no
 * endpoint). GitHub App credentials are render-only (they
 * were provisioned at install; the receiver holds the
 * encrypted blobs). The write trail lists
 * listTenantAudit?action=secret.update.
 */

const page: React.CSSProperties = { padding: "var(--boop-gutter)", display: "flex", flexDirection: "column", gap: "1.5rem", maxWidth: 640 };
const block: React.CSSProperties = {
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "var(--boop-gutter)",
  display: "flex",
  flexDirection: "column",
  gap: "0.5rem",
};
const auditRow: React.CSSProperties = { fontSize: "0.875rem", borderBottom: "1px solid var(--boop-color-border)", padding: "0.3rem 0" };
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)", fontSize: "0.875rem" };
const ok: React.CSSProperties = { color: "var(--boop-status-succeeded-fg, #1a6b3c)", fontSize: "0.875rem" };
const err: React.CSSProperties = { color: "var(--boop-status-failed-fg, #a02020)", fontSize: "0.875rem" };

function randomKeySuggestion(): string {
  // sk-or-v1- + 48 hex chars, generated locally (D4).
  const hex = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `sk-or-v1-${hex}`;
}

export default function SecretsSettingsPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [stamps, setStamps] = useState<TenantSecretStamp[]>([]);
  const [audit, setAudit] = useState<TenantAuditResponse["events"]>([]);
  const [status, setStatus] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const [secrets, trail] = await Promise.all([
        tenantApi().listTenantSecrets(slug),
        tenantApi().tenantAudit(slug, "action=secret.update&limit=20"),
      ]);
      setStamps(secrets.secrets);
      setAudit(trail.events ?? []);
    } catch (e) {
      setLoadError(e instanceof BoopApiError ? `load failed (${e.status})` : String(e));
    }
  }, [slug]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function replaceOpenRouter(value: string) {
    setStatus(null);
    try {
      const stamp = await tenantApi().putTenantSecret(slug, "openrouter", value);
      setStatus({ kind: "ok", text: `Stored — fingerprint ${stamp.fingerprint}. The next Job runs with this key.` });
      await reload();
    } catch (e) {
      setStatus({ kind: "err", text: e instanceof BoopApiError ? (e.param ? `${e.param.field}: ${e.param.message}` : `save failed (${e.status})`) : String(e) });
    }
  }

  const openrouter = stamps.find((s) => s.kind === "openrouter");

  return (
    <div style={page}>
      {loadError ? <p role="alert">{loadError}</p> : null}

      <section style={block}>
        <h3 style={{ margin: 0, fontSize: "1rem" }}>OpenRouter key (BYOK)</h3>
        {openrouter ? (
          <p style={{ ...muted, margin: 0 }}>
            Current: {openrouter.fingerprint} · rotated {fmtDateTime(openrouter.rotated_at)} by {openrouter.updated_by}
          </p>
        ) : (
          <p style={{ ...muted, margin: 0 }}>No tenant key stored — the platform key is used for this tenant&apos;s Jobs.</p>
        )}
        <SecretInput
          fingerprint={openrouter?.fingerprint}
          rotatedAt={openrouter?.rotated_at}
          onReplace={replaceOpenRouter}
        />
        <p style={{ ...muted, margin: 0 }}>
          The value is encrypted server-side (KMS envelope) and injected onto the next runner Job; the platform key stays
          the fallback when no tenant key is stored. Rotating? Generate a suggestion locally, swap it in at OpenRouter,
          then replace here.
        </p>
        <button
          style={{ ...{ padding: "0.3rem 0.6rem", border: "1px solid var(--boop-color-border)", borderRadius: 4, background: "var(--boop-color-bg, #fff)", color: "var(--boop-color-fg)", cursor: "pointer", width: "fit-content" } }}
          onClick={() => {
            const suggestion = randomKeySuggestion();
            void navigator.clipboard?.writeText(suggestion);
            setStatus({ kind: "ok", text: `Suggested key copied to clipboard: ${suggestion.slice(0, 16)}…` });
          }}
        >
          Generate rotation suggestion
        </button>
        {status ? <span style={status.kind === "ok" ? ok : err}>{status.text}</span> : null}
      </section>

      <section style={block}>
        <h3 style={{ margin: 0, fontSize: "1rem" }}>GitHub App credentials</h3>
        <p style={{ ...muted, margin: 0 }}>
          Provisioned at install time (BOOP-212) and encrypted with the same KMS envelope. Read-only here — rotating the
          App secret is an operator action, not a tenant one.
        </p>
      </section>

      <section style={block}>
        <h3 style={{ margin: 0, fontSize: "1rem" }}>Secret write trail</h3>
        <p style={{ ...muted, margin: 0 }}>Every secret.update audit row on this tenant (values are never in the trail).</p>
        <div>
          {audit.map((ev, i) => (
            <div key={`${ev.ID}-${i}`} style={auditRow}>
              <code>{ev.Details || "{}"}</code> · {ev.Actor} · {fmtDateTime(ev.OccurredAt)}
            </div>
          ))}
          {audit.length === 0 ? <p style={{ ...muted, margin: 0 }}>No secret writes yet.</p> : null}
        </div>
      </section>
    </div>
  );
}
