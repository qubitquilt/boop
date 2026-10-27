"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { tenantLoginURL, type MeTenantsResponse } from "@boop/api-client/tenant";
import {
  BoopMascot,
  Button,
  CornerThemeToggle,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import Link from "next/link";

/**
 * BOOP-37 login page. Three states:
 *
 *   - signed out → the GitHub button starts the receiver's
 *     per-tenant OAuth flow.
 *   - signed in with memberships → links to each tenant home.
 *   - signed in with NO memberships → the "no tenants" message.
 */

const page: React.CSSProperties = {
  minHeight: "100vh",
  display: "grid",
  // A definite column. An auto column takes its width from the card
  // inside it, so the card's max-width: 100% resolves against an
  // indefinite box and does nothing — a 420px card stayed 420px wide
  // on a 390px phone and the page scrolled sideways.
  gridTemplateColumns: "minmax(0, 1fr)",
  placeItems: "center",
  background: "var(--boop-bg)",
  padding: "var(--boop-gutter)",
};

/**
 * The login page's frame.
 *
 * The centred page and its column are written once, so the loading
 * state and the loaded state cannot drift apart: a change to the
 * frame in one path used to leave the other rendering the card in
 * the top-left corner.
 */
function LoginFrame({ children }: { children: React.ReactNode }) {
  return (
    <div style={page}>
      {/* Standalone page — no topbar renders here, so the page's h1
          lives on this frame and is visual-hidden: the card's "Sign
          in" title is the visible heading, and the outline needs the
          h1 root above it. */}
      <h1 className="sr-only">Sign in to your workspace</h1>
      <div style={{ width: "100%", maxWidth: 420 }}>
        <CornerThemeToggle />
        {children}
      </div>
    </div>
  );
}

function LoginInner() {
  const params = useSearchParams();
  const slug = params.get("slug") ?? "";
  const returnTo = params.get("return") ?? "/";
  const [state, setState] = useState<
    "loading" | "signed-out" | "has-tenants" | "no-tenants" | "unavailable"
  >("loading");
  const [tenants, setTenants] = useState<{ id: string; role: string }[]>([]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch("/api/me/tenants", {
          headers: { accept: "application/json" },
        });
        if (res.status === 401 || res.status === 403) {
          if (alive) setState("signed-out");
          return;
        }
        if (!res.ok) {
          if (alive) setState("unavailable");
          return;
        }
        const body = (await res.json()) as MeTenantsResponse;
        if (!alive) return;
        const list = (body.tenants ?? []).map((t) => ({
          id: String(t.id ?? ""),
          role: String(t.role ?? "member"),
        }));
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
    <LoginFrame>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 10,
          marginBottom: "var(--boop-spacing-xl)",
          justifyContent: "center",
        }}
      >
        <span
          style={{
            width: 36,
            height: 36,
            borderRadius: "var(--boop-radius-md)",
            overflow: "hidden",
            display: "grid",
            placeItems: "center",
          }}
        >
          <BoopMascot variant="head" size={36} />
        </span>
        <div style={{ display: "flex", flexDirection: "column" }}>
          <strong
            style={{
              color: "var(--boop-fg)",
              fontSize: "var(--boop-font-size-lg)",
              fontWeight: 600,
            }}
          >
            BoopPr
          </strong>
          <span
            style={{
              color: "var(--boop-fg-faint)",
              fontSize: "var(--boop-font-size-xs)",
            }}
          >
            Sign in to your workspace
          </span>
        </div>
      </div>
      <Surface
        header={<SurfaceHeaderTitle title="Sign in" subtitle="GitHub OAuth via the receiver" />}
        padding="var(--boop-spacing-xl)"
      >
        {state === "loading" ? (
          <p
            style={{
              color: "var(--boop-fg-soft)",
              fontSize: "var(--boop-font-size-sm)",
              margin: 0,
            }}
          >
            Checking your session…
          </p>
        ) : null}
        {state === "unavailable" ? (
          <p
            role="alert"
            style={{
              color: "var(--boop-blocking)",
              fontSize: "var(--boop-font-size-sm)",
              margin: 0,
            }}
          >
            Could not check your session right now — the receiver is not
            answering. Try again shortly.
          </p>
        ) : null}

        {state === "signed-out" ? (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "var(--boop-spacing-md)",
            }}
          >
            <p
              style={{
                color: "var(--boop-fg-soft)",
                fontSize: "var(--boop-font-size-sm)",
                margin: 0,
              }}
            >
              Sign in with GitHub to review your tenant&apos;s runs.
            </p>
            {slug ? (
              <div
                style={{
                  display: "flex",
                  justifyContent: "flex-end",
                }}
              >
                <Link
                  href={tenantLoginURL(slug)}
                  style={{ textDecoration: "none" }}
                >
                  <Button variant="primary">Sign in with GitHub</Button>
                </Link>
              </div>
            ) : (
              <p
                style={{
                  color: "var(--boop-fg-faint)",
                  fontSize: "var(--boop-font-size-2xs)",
                  margin: 0,
                }}
              >
                Open your tenant&apos;s URL (like /t/&lt;slug&gt;/home)
                and you&apos;ll be asked to sign in.
              </p>
            )}
            <p
              style={{
                color: "var(--boop-fg-faint)",
                fontSize: "var(--boop-font-size-2xs)",
                margin: 0,
              }}
            >
              Signing in returns you to {returnTo}
            </p>
          </div>
        ) : null}

        {state === "no-tenants" ? (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "var(--boop-spacing-sm)",
            }}
          >
            <p
              style={{
                color: "var(--boop-fg)",
                fontSize: "var(--boop-font-size-sm)",
                margin: 0,
              }}
            >
              <strong>
                You&apos;re signed in, but you&apos;re not a member of any
                tenant yet.
              </strong>
            </p>
            <p
              style={{
                color: "var(--boop-fg-soft)",
                fontSize: "var(--boop-font-size-sm)",
                lineHeight: 1.55,
                margin: 0,
              }}
            >
              Ask a tenant admin to invite you by your GitHub login
              (Members screen), or install the BoopPr GitHub App on
              your own repositories to start a tenant.
            </p>
          </div>
        ) : null}

        {state === "has-tenants" ? (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "var(--boop-spacing-sm)",
            }}
          >
            <p
              style={{
                color: "var(--boop-fg-soft)",
                fontSize: "var(--boop-font-size-sm)",
                margin: 0,
              }}
            >
              Your tenants:
            </p>
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "var(--boop-spacing-sm)",
              }}
            >
              {tenants.map((t) => (
                <Link
                  key={t.id}
                  href={`/t/${encodeURIComponent(t.id)}/home`}
                  style={{ textDecoration: "none" }}
                >
                  <Button
                    variant="secondary"
                    fullWidth
                    icon={
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none">
                        <path
                          d="M3 7h18M3 12h18M3 17h18"
                          stroke="currentColor"
                          strokeWidth="1.7"
                          strokeLinecap="round"
                        />
                      </svg>
                    }
                  >
                    {t.id}
                  </Button>
                </Link>
              ))}
            </div>
          </div>
        ) : null}
      </Surface>
    </LoginFrame>
  );
}

export default function LoginPage() {
  return (
    <Suspense
      fallback={
        <LoginFrame>
          <p
            style={{
              color: "var(--boop-fg-faint)",
              fontSize: "var(--boop-font-size-sm)",
            }}
          >
            Loading…
          </p>
        </LoginFrame>
      }
    >
      <LoginInner />
    </Suspense>
  );
}
