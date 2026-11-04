"use client";

/**
 * Free-signup PoC (docs/design/signup.md, steps 5-6): the
 * provisioning page the App's setup_url redirect lands on.
 *
 * GitHub appends ?installation_id=<n>&setup_action=install to
 * the setup URL when the install completes. The page polls
 * GET /api/signup/status?installation_id=<n> (the same-origin
 * /api proxy to the receiver, unauthenticated by design: it
 * answers only the tenant id string tied to that id) until the
 * webhook-driven onboarding (BOOP-23 legacy branch) has
 * landed the tenant row, then hands the browser to the
 * per-tenant OAuth leg with the slug prefilled:
 * /auth/tenant/<slug>/login → boop_session → /t/<slug>/home.
 *
 * Without an installation_id (a user who walked over from
 * /signup), the page polls /api/me/tenants instead, so a user
 * who already signed in sees their tenant list as soon as the
 * webhook lands.
 */

import { Suspense, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";

import { BoopMascot, CornerThemeToggle } from "@boop/ui";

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
  border: "1px solid var(--boop-border)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "2rem",
  maxWidth: 420,
  textAlign: "center",
  display: "flex",
  flexDirection: "column",
  gap: "1rem",
};

const button: React.CSSProperties = {
  display: "inline-block",
  padding: "0.6rem 1.2rem",
  borderRadius: "var(--boop-radius-md, 8px)",
  background: "var(--boop-fg)",
  color: "var(--boop-bg)",
  textDecoration: "none",
  fontWeight: 600,
};

const muted: React.CSSProperties = {
  fontSize: "0.875rem",
  color: "var(--boop-fg-muted)",
};

type Status =
  | { kind: "waiting" }
  | { kind: "ready"; slug: string; displayName: string }
  | { kind: "signed-out" }
  | { kind: "error"; message: string };

const POLL_INTERVAL_MS = 2500;
const POLL_MAX_MS = 5 * 60 * 1000;

function pollOnce(resume: string | null, signal: AbortSignal): Promise<Status> {
  const url = resume
    ? `/api/signup/status?installation_id=${encodeURIComponent(resume)}`
    : `/api/me/tenants`;
  return fetch(url, { headers: { accept: "application/json" }, signal }).then(async (res) => {
    if (resume) {
      if (!res.ok) return { kind: "error", message: `status endpoint answered ${res.status}` } as Status;
      const body = (await res.json()) as {
        ready?: boolean;
        tenant?: { id?: string; display_name?: string };
      };
      if (body.ready && body.tenant?.id) {
        return { kind: "ready", slug: String(body.tenant.id), displayName: String(body.tenant.display_name ?? body.tenant.id) };
      }
      return { kind: "waiting" };
    }
    if (res.status === 401 || res.status === 403) {
      return { kind: "signed-out" };
    }
    if (!res.ok) return { kind: "error", message: `tenant list answered ${res.status}` } as Status;
    const body = (await res.json()) as { tenants?: { id?: string; role?: string }[] };
    const list = body.tenants ?? [];
    if (list.length === 0) return { kind: "waiting" };
    const first = list[0];
    if (!first?.id) return { kind: "waiting" };
    return { kind: "ready", slug: String(first.id), displayName: String(first.id) };
  });
}

function DoneInner() {
  const params = useSearchParams();
  const installationID = params.get("installation_id");
  const [status, setStatus] = useState<Status>({ kind: "waiting" });
  const [elapsed, setElapsed] = useState(0);
  const startedAt = useRef(Date.now());

  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    const tick = async () => {
      if (cancelled) return;
      if (Date.now() - startedAt.current > POLL_MAX_MS) {
        if (!cancelled) setStatus({ kind: "error", message: "Timed out waiting for the install webhook. Try signing in anyway, or reinstall." });
        return;
      }
      try {
        const next = await pollOnce(installationID, controller.signal);
        if (!cancelled) {
          setStatus(next);
          if (next.kind === "waiting") setTimeout(tick, POLL_INTERVAL_MS);
        }
      } catch (e) {
        if (!cancelled && (e as Error).name !== "AbortError") {
          setStatus({ kind: "error", message: "Could not reach the status endpoint. Retrying." });
          setTimeout(tick, POLL_INTERVAL_MS * 2);
        }
      }
    };
    tick();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [installationID]);

  useEffect(() => {
    const timer = setInterval(() => setElapsed(Math.round((Date.now() - startedAt.current) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);

  return (
    <div style={page}>
      <CornerThemeToggle />
      <div style={card}>
        <strong style={{ fontSize: "1.4rem" }}>boop</strong>
        {status.kind === "waiting" ? (
          <>
            <p>Setting up your Boop… {elapsed}s</p>
            <p style={muted}>
              The install webhook is landing (GitHub fires it right after the install screen). This page finishes on its own.
            </p>
          </>
        ) : null}
        {status.kind === "ready" ? (
          <>
            <p
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "0.5rem",
              }}
            >
              <BoopMascot variant="head" size={28} />
              <strong>Boop is in.</strong>
            </p>
            <p style={muted}>Workspace: {status.displayName}</p>
            <a href={`/auth/tenant/${encodeURIComponent(status.slug)}/login`} style={button}>
              Continue with GitHub
            </a>
            <p style={muted}>Signs you in and drops you on your dashboard.</p>
          </>
        ) : null}
        {status.kind === "signed-out" ? (
          <>
            <p>Install recorded. Sign in to see your workspace.</p>
            <a href="/login" style={button}>
              Sign in with GitHub
            </a>
            <p style={muted}>Waiting for the install webhook? Refresh in a minute.</p>
          </>
        ) : null}
        {status.kind === "error" ? (
          <p role="alert">{status.message}</p>
        ) : null}
      </div>
    </div>
  );
}

export default function SignupDonePage() {
  return (
    <Suspense fallback={<div style={page}>Loading…</div>}>
      <DoneInner />
    </Suspense>
  );
}
