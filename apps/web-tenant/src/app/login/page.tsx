"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { tenantLoginURL, type MeTenantsResponse } from "@boop/api-client/tenant";
import {
  Alert,
  AlertDescription,
  BoopMascot,
  CornerThemeToggle,
  Input,
  Label,
  Surface,
  SurfaceHeaderTitle,
} from "@boop/ui";
import Link from "next/link";
import { Button as ShadcnButton } from "@boop/ui/components/ui/button";

/**
 * BOOP-37 login page. Three states:
 *
 *   - signed out → the GitHub button starts the receiver's
 *     per-tenant OAuth flow.
 *   - signed in with memberships → links to each tenant home.
 *   - signed in with NO memberships → the "no tenants" message.
 */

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
    <div className="grid min-h-screen grid-cols-[minmax(0,1fr)] place-items-center bg-background p-[var(--boop-gutter)]">
      {/* Standalone page: no topbar renders here, so the page's h1
          lives on this frame and is visual-hidden: the card's "Sign
          in" title is the visible heading, and the outline needs the
          h1 root above it. */}
      <h1 className="sr-only">Sign in to your workspace</h1>
      <div className="w-full max-w-[420px]">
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
  const [workspaceSlug, setWorkspaceSlug] = useState(slug);

  useEffect(() => {
    let alive = true;
    void (async () => {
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
      <div className="mb-6 flex items-center justify-center gap-2.5">
        <span className="grid size-9 place-items-center overflow-hidden rounded-md">
          <BoopMascot variant="head" size={36} />
        </span>
        <div className="flex flex-col">
          <strong className="text-lg font-semibold text-foreground">BoopPr</strong>
          <span className="text-xs text-muted-foreground">Sign in to your workspace</span>
        </div>
      </div>
      <Surface
        header={<SurfaceHeaderTitle title="Sign in" subtitle="Sign in with your GitHub account" />}
        padding="var(--boop-spacing-xl)"
      >
        {state === "loading" ? (
          <p role="status" className="m-0 text-sm text-muted-foreground">
            Checking your session…
          </p>
        ) : null}
        {state === "unavailable" ? (
          <Alert variant="destructive" role="alert">
            <AlertDescription>
              Could not check your session right now. The receiver is not
              answering. Try again shortly.
            </AlertDescription>
          </Alert>
        ) : null}

        {state === "signed-out" ? (
          <div className="flex flex-col gap-4">
            <p className="m-0 text-sm text-muted-foreground">
              Sign in with GitHub to open your workspace.
            </p>
            {slug ? (
              <div className="flex justify-end">
                <ShadcnButton asChild variant="default">
                  <Link href={tenantLoginURL(slug)}>Sign in with GitHub</Link>
                </ShadcnButton>
              </div>
            ) : (
              <form
                className="flex flex-col gap-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  const trimmed = workspaceSlug.trim();
                  if (!trimmed) return;
                  window.location.href = tenantLoginURL(trimmed);
                }}
              >
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="login-workspace-slug">Workspace slug</Label>
                  <Input
                    id="login-workspace-slug"
                    value={workspaceSlug}
                    onChange={(e) => setWorkspaceSlug(e.target.value)}
                    placeholder="your-org"
                    autoComplete="organization"
                    required
                  />
                </div>
                <div className="flex justify-end">
                  <ShadcnButton
                    type="submit"
                    variant="default"
                    disabled={!workspaceSlug.trim()}
                  >
                    Sign in with GitHub
                  </ShadcnButton>
                </div>
              </form>
            )}
            {returnTo && returnTo !== "/" ? (
              <p className="m-0 text-xs text-muted-foreground">
                Signing in returns you to {returnTo}
              </p>
            ) : null}
            <p className="m-0 border-t border-border pt-3 text-xs text-muted-foreground">
              New to BoopPr?{" "}
              <Link href="/signup" className="font-medium text-link hover:underline">
                Install BoopPr on GitHub
              </Link>
            </p>
          </div>
        ) : null}

        {state === "no-tenants" ? (
          <div className="flex flex-col gap-3">
            <p className="m-0 text-sm text-foreground">
              <strong>
                You&apos;re signed in, but you&apos;re not a member of any
                workspace yet.
              </strong>
            </p>
            <p className="m-0 text-sm leading-relaxed text-muted-foreground">
              Ask a workspace admin to invite you by your GitHub login
              (Members screen), or install the BoopPr GitHub App on
              your own repositories to start a workspace.
            </p>
            <div className="flex justify-end">
              <ShadcnButton asChild variant="default">
                <Link href="/signup">Install BoopPr on GitHub</Link>
              </ShadcnButton>
            </div>
          </div>
        ) : null}

        {state === "has-tenants" ? (
          <div className="flex flex-col gap-2">
            <p className="m-0 text-sm text-muted-foreground">Your tenants:</p>
            <div className="flex flex-col gap-2">
              {tenants.map((t) => (
                <ShadcnButton
                  key={t.id}
                  asChild
                  variant="secondary"
                  className="w-full justify-start"
                >
                  <Link href={`/t/${encodeURIComponent(t.id)}/home`}>{t.id}</Link>
                </ShadcnButton>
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
          <p className="text-sm text-muted-foreground">Loading…</p>
        </LoginFrame>
      }
    >
      <LoginInner />
    </Suspense>
  );
}
