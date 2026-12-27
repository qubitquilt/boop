"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  Alert,
  AlertDescription,
  BoopMascot,
  Button,
  CornerThemeToggle,
  Surface,
} from "@boop/ui";
import { buttonVariants } from "@boop/ui/components/ui/button";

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
        return {
          kind: "ready",
          slug: String(body.tenant.id),
          displayName: String(body.tenant.display_name ?? body.tenant.id),
        };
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
  const [retryCount, setRetryCount] = useState(0);
  const startedAt = useRef(Date.now());

  useEffect(() => {
    startedAt.current = Date.now();
    setElapsed(0);
    setStatus({ kind: "waiting" });
    const controller = new AbortController();
    let cancelled = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    const tick = async () => {
      if (cancelled) return;
      if (Date.now() - startedAt.current > POLL_MAX_MS) {
        if (!cancelled) {
          setStatus({
            kind: "error",
            message: "Timed out waiting for the install webhook. Try again, or sign in to check your workspace.",
          });
        }
        return;
      }
      try {
        const next = await pollOnce(installationID, controller.signal);
        if (!cancelled) {
          setStatus(next);
          if (next.kind === "waiting") {
            timeoutId = setTimeout(tick, POLL_INTERVAL_MS);
          }
        }
      } catch (e) {
        if (!cancelled && (e as Error).name !== "AbortError") {
          setStatus({ kind: "error", message: "Could not reach the status endpoint. Retrying." });
          timeoutId = setTimeout(tick, POLL_INTERVAL_MS * 2);
        }
      }
    };
    void tick();
    return () => {
      cancelled = true;
      if (timeoutId) clearTimeout(timeoutId);
      controller.abort();
    };
  }, [installationID, retryCount]);

  useEffect(() => {
    const timer = setInterval(() => setElapsed(Math.round((Date.now() - startedAt.current) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [retryCount]);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background p-6">
      <CornerThemeToggle />
      <Surface className="w-full max-w-[440px] text-center" padding="var(--boop-spacing-lg)">
        <div className="flex flex-col items-center gap-4">
          <div className="flex items-center gap-2.5">
            <span className="grid size-8 shrink-0 place-items-center overflow-hidden rounded-lg">
              <BoopMascot variant="head" size={32} />
            </span>
            <strong className="text-lg font-semibold text-foreground">BoopPr</strong>
          </div>

          {status.kind === "waiting" ? (
            <>
              <p className="m-0 font-medium text-foreground">
                Setting up your BoopPr workspace… {elapsed}s
              </p>
              <p className="m-0 text-sm text-muted-foreground">
                The install webhook is landing (GitHub sends it right after the install screen). This page finishes on its own.
              </p>
            </>
          ) : null}

          {status.kind === "ready" ? (
            <>
              <p className="m-0 text-base font-semibold text-foreground">
                BoopPr is ready.
              </p>
              <p className="m-0 text-sm text-muted-foreground">
                Workspace: <strong className="text-foreground">{status.displayName}</strong>
              </p>
              <a
                href={`/auth/tenant/${encodeURIComponent(status.slug)}/login`}
                className={buttonVariants({ size: "lg", className: "w-full" })}
              >
                Continue with GitHub
              </a>
              <p className="m-0 text-xs text-muted-foreground">
                Signs you in and takes you straight to your workspace.
              </p>
            </>
          ) : null}

          {status.kind === "signed-out" ? (
            <>
              <p className="m-0 font-medium text-foreground">
                Install recorded. Sign in to see your workspace.
              </p>
              <Link href="/login" className={buttonVariants({ size: "lg", className: "w-full" })}>
                Sign in with GitHub
              </Link>
              <p className="m-0 text-xs text-muted-foreground">
                Waiting for the install webhook? Refresh in a minute.
              </p>
            </>
          ) : null}

          {status.kind === "error" ? (
            <div className="flex w-full flex-col gap-3 text-left">
              <Alert variant="destructive" role="alert">
                <AlertDescription>{status.message}</AlertDescription>
              </Alert>
              <div className="flex flex-wrap justify-center gap-2">
                <Button variant="primary" onClick={() => setRetryCount((c) => c + 1)}>
                  Try again
                </Button>
                <Link href="/login" className={buttonVariants({ variant: "outline" })}>
                  Go to sign in
                </Link>
              </div>
            </div>
          ) : null}
        </div>
      </Surface>
    </div>
  );
}

export default function SignupDonePage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-background p-6 text-sm text-muted-foreground">
          Loading…
        </div>
      }
    >
      <DoneInner />
    </Suspense>
  );
}
