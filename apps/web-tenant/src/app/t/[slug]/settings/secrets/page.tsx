"use client";

import { useCallback, useEffect, useState, use } from "react";
import {
  Alert,
  AlertDescription,
  Button,
  PageContainer,
  SecretInput,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import type {
  TenantAuditResponse,
  TenantSecretStamp,
} from "@boop/api-client/tenant";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";
import { decodeUrlSegment } from "@boop/ui/lib/url";

/**
 * BOOP-40 / D4-D5: the secrets screen. The OpenRouter
 * key replaces through <SecretInput> → PUT (fingerprint +
 * stamp only ever render; the value never comes back).
 * Rotation suggestions are generated client-side (D4 has no
 * endpoint). GitHub App credentials are render-only (they
 * were provisioned at install; the receiver holds the
 * encrypted blobs). The write trail lists
 * listTenantAudit?action=secret.update.
 */

function randomKeySuggestion(): string {
  // sk-or-v1- + 48 hex chars, generated locally (D4).
  const hex = [...crypto.getRandomValues(new Uint8Array(24))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sk-or-v1-${hex}`;
}

export default function SecretsSettingsPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [stamps, setStamps] = useState<TenantSecretStamp[]>([]);
  const [audit, setAudit] = useState<TenantAuditResponse["events"]>([]);
  const [status, setStatus] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "failed">(
    "loading",
  );

  const reload = useCallback(async () => {
    setLoadError(null);
    try {
      const [secrets, trail] = await Promise.all([
        tenantApi().listTenantSecrets(slug),
        tenantApi().tenantAudit(slug, "action=secret.update&limit=20"),
      ]);
      setStamps(secrets.secrets);
      setAudit(trail.events ?? []);
      setLoadState("ready");
    } catch {
      setLoadError(
        "We could not load the secret details. Reload before replacing a key.",
      );
      setLoadState("failed");
    }
  }, [slug]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function replaceOpenRouter(value: string) {
    if (loadState !== "ready") return;
    setStatus(null);
    try {
      const stamp = await tenantApi().putTenantSecret(
        slug,
        "openrouter",
        value,
      );
      setStatus({
        kind: "ok",
        text: `Key stored (fingerprint ${stamp.fingerprint}). New review jobs will use it.`,
      });
      await reload();
    } catch (e) {
      setStatus({
        kind: "err",
        text:
          e instanceof BoopApiError && e.param
            ? `${e.param.field}: ${e.param.message}`
            : "We could not replace the key. Check the value and try again.",
      });
    }
  }

  async function copyKeySuggestion() {
    if (!navigator.clipboard) {
      setStatus({
        kind: "err",
        text: "Clipboard access is unavailable. Create the key in OpenRouter instead.",
      });
      return;
    }
    try {
      await navigator.clipboard.writeText(randomKeySuggestion());
      setStatus({
        kind: "ok",
        text: "A new key suggestion was copied. Add it in OpenRouter, then replace the key above.",
      });
    } catch {
      setStatus({
        kind: "err",
        text: "Clipboard access is unavailable. Create the key in OpenRouter instead.",
      });
    }
  }

  const openrouter = stamps.find((s) => s.kind === "openrouter");

  return (
    <PageContainer gap="gap-4" maxWidth={900}>
      {loadError ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {loadError}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => window.location.reload()}
            >
              Reload settings
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {loadState === "loading" ? (
        <Skeleton
          className="h-52 w-full"
          aria-busy="true"
          aria-label="Loading secret details"
        />
      ) : null}

      {loadState === "ready" ? (
        <Surface
          header={
            <SurfaceHeaderTitle
              title="OpenRouter key (BYOK)"
              subtitle="Optional tenant-owned API key"
            />
          }
        >
          <div className="flex flex-col gap-3">
            {openrouter ? (
              <p className="m-0 text-sm text-muted-foreground">
                Current: {openrouter.fingerprint} · rotated{" "}
                {fmtDateTime(openrouter.rotated_at)} by {openrouter.updated_by}
              </p>
            ) : (
              <p className="m-0 text-sm text-muted-foreground">
                No tenant key is stored. The platform key is used for new review
                jobs.
              </p>
            )}
            <SecretInput
              fingerprint={openrouter?.fingerprint}
              rotatedAt={openrouter?.rotated_at}
              onReplace={replaceOpenRouter}
            />
            <p className="m-0 max-w-3xl text-sm text-muted-foreground">
              The key is encrypted and never shown again after saving. It
              replaces the platform key for this workspace. For rotation, create
              a key at OpenRouter first, then paste it above.
            </p>
            <Button
              variant="secondary"
              size="sm"
              className="w-fit"
              onClick={() => void copyKeySuggestion()}
            >
              Copy a local key suggestion
            </Button>
            {status ? (
              <p
                role={status.kind === "err" ? "alert" : "status"}
                className={
                  status.kind === "ok"
                    ? "m-0 text-sm text-status-succeeded-fg"
                    : "m-0 text-sm text-destructive"
                }
              >
                {status.text}
              </p>
            ) : null}
          </div>
        </Surface>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="GitHub App credentials"
            subtitle="Managed by the platform"
          />
        }
      >
        <p className="m-0 max-w-3xl text-sm text-muted-foreground">
          Provisioned when the app is installed. These credentials are read-only
          here; only a platform operator can rotate them.
        </p>
      </Surface>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Secret write trail"
            subtitle="Recent rotations; secret values are never recorded"
          />
        }
      >
        <div className="flex flex-col">
          {loadState === "loading" ? (
            <div
              className="flex flex-col gap-2"
              aria-busy="true"
              aria-label="Loading secret write trail"
            >
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-full" />
            </div>
          ) : null}
          {loadState === "failed" ? (
            <p className="m-0 text-sm text-muted-foreground">
              The write trail could not be loaded.
            </p>
          ) : null}
          {loadState === "ready" ? (
            <>
              {audit.map((ev, i) => (
                <div
                  key={`${ev.ID}-${i}`}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border py-2 text-sm last:border-0"
                >
                  <code className="font-mono text-xs text-foreground">
                    {ev.Details || "Secret updated"}
                  </code>
                  <span className="text-muted-foreground">
                    {ev.Actor} · {fmtDateTime(ev.OccurredAt)}
                  </span>
                </div>
              ))}
              {audit.length === 0 ? (
                <p className="m-0 text-sm text-muted-foreground">
                  No secret changes have been recorded yet.
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      </Surface>
    </PageContainer>
  );
}
