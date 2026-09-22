"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { tenantLoginURL, type MeTenantsResponse } from "@boop/api-client/tenant";
import { BoopApiError } from "@boop/api-client";

/**
 * BOOP-280 login page. Three states, per the exit
 * criterion:
 *
 *   - signed out → the GitHub button starts the receiver's
 *     per-tenant OAuth flow (/auth/tenant/<slug>/login),
 *     passing the slug from the middleware's redirect.
 *   - signed in with memberships → links to each tenant
 *     home (the TenantSwitcher's cold start).
 *   - signed in with NO memberships → the "no tenants"
 *     message (BOOP-280 D7; the receiver's 403 page covers
 *     "not a member of THIS tenant" — the empty case is
 *     web-side).
 */

const page: React.CSSProperties = {
  minHeight: "100vh",
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: "1rem",
  padding: "2rem",
};

const card: React.CSSProperties = {
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "2rem",
  maxWidth: 380,
  textAlign: "center",
  display: "flex",
  flexDirection: "column",
  gap: "1rem",
};

const button: React.CSSProperties = {
  display: "inline-block",
  padding: "0.6rem 1.2rem",
  borderRadius: "var(--boop-radius-md, 8px)",
  background: "var(--boop-color-fg)",
  color: "var(--boop-color-bg, #fff)",
  textDecoration: "none",
  fontWeight: 600,
};

const muted: React.CSSProperties = {
  fontSize: "0.85rem",
  color: "var(--boop-color-fg-muted, #666)",
};

function LoginInner() {
  const params = useSearchParams();
  const slug = params.get("slug") ?? "";
  const returnTo = params.get("return") ?? "/";
  const [state, setState] = useState<"loading" | "signed-out" | "has-tenants" | "no-tenants" | "unavailable">("loading");
  const [tenants, setTenants] = useState<{ id: string; role: string }[]>([]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch("/api/me/tenants", { headers: { accept: "application/json" } });
        if (res.status === 401 || res.status === 403) {
          // Auth-level answers only — never fold a receiver
          // outage into not-a-member (review F3).
          if (alive) setState("signed-out");
          return;
        }
        if (!res.ok) {
          if (alive) setState("unavailable");
          return;
        }
        const body = (await res.json()) as MeTenantsResponse;
        if (!alive) return;
        const list = (body.tenants ?? []).map((t) => ({ id: String(t.id ?? ""), role: String(t.role ?? "member") }));
        if (list.length === 0) {
          setState("no-tenants");
        } else {
          setTenants(list);
          setState("has-tenants");
        }
      } catch {
        if (alive) setState("unavailable");
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  return (
    <div style={page}>
      <div style={card}>
        <strong style={{ fontSize: "1.4rem" }}>boop</strong>
        {state === "loading" ? <p style={muted}>Checking your session…</p> : null}
        {state === "unavailable" ? (
          <p role="alert">
            Could not check your session right now — the receiver is not answering. Try again shortly.
          </p>
        ) : null}

        {state === "signed-out" ? (
          <>
            <p>Sign in with GitHub to review your tenant&apos;s runs.</p>
            {slug ? (
              <a
                href={tenantLoginURL(slug)}
                style={button}
              >
                Sign in with GitHub
              </a>
            ) : (
              <p style={muted}>Open your tenant&apos;s URL (like /t/&lt;slug&gt;/home) and you&apos;ll be asked to sign in.</p>
            )}
            <p style={muted}>Signing in returns you to {returnTo}</p>
          </>
        ) : null}

        {state === "no-tenants" ? (
          <>
            <p>
              <strong>You&apos;re signed in, but you&apos;re not a member of any tenant yet.</strong>
            </p>
            <p style={muted}>
              Ask a tenant admin to invite you by your GitHub login (Members screen), or install the BoopPr GitHub App on
              your own repositories to start a tenant.
            </p>
          </>
        ) : null}

        {state === "has-tenants" ? (
          <>
            <p>Your tenants:</p>
            <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
              {tenants.map((t) => (
                <a key={t.id} href={`/t/${encodeURIComponent(t.id)}/home`} style={button}>
                  {t.id}
                </a>
              ))}
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div style={page}>Loading…</div>}>
      <LoginInner />
    </Suspense>
  );
}
