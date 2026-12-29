"use client";

import { useCallback, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { DownloadIcon, ShareIcon, SmartphoneIcon, XIcon } from "lucide-react";

import { Button } from "../button";
import {
  DEFAULT_PWA_DISMISS_KEY,
  dismissPwaInstall,
  getPwaClientSnapshot,
  getPwaServerSnapshot,
  promptPwaInstall,
  readInstallDismissed,
  retainPwaWindowListeners,
  subscribePwaStore,
} from "./store";

export {
  DEFAULT_PWA_DISMISS_KEY,
  detectIosSafari,
  isRunningStandalone,
  readInstallDismissed,
  writeInstallDismissed,
  type BeforeInstallPromptEvent,
} from "./store";

/**
 * Shared PWA registration and install UI for the admin and tenant consoles.
 * Never mount `PwaRegistrar` inside `AppProviders`: `apps/web-site` shares
 * that provider and does not ship a service worker.
 */

/**
 * Registers the app's service worker quietly on mount and captures
 * `beforeinstallprompt` early so later-mounted install surfaces (such as the
 * mobile drawer card) share the event.
 */
export function PwaRegistrar({ swUrl = "/sw.js" }: { swUrl?: string }): null {
  useEffect(() => {
    const release = retainPwaWindowListeners();
    if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
      const onMessage = (event: MessageEvent) => {
        const data = event.data as { type?: unknown; failures?: unknown } | null;
        if (!data || data.type !== "PRECACHE_FAILED" || !Array.isArray(data.failures)) return;
        const failures = data.failures.filter((url): url is string => typeof url === "string");
        if (failures.length === 0) return;
        console.warn("[pwa] service worker failed to precache:", failures);
        window.dispatchEvent(
          new CustomEvent("boop:sw-precache-failed", { detail: { failures } }),
        );
      };
      navigator.serviceWorker.addEventListener("message", onMessage);
      navigator.serviceWorker
        .register(swUrl, { scope: "/", updateViaCache: "none" })
        .catch(() => {
          // Ignore registration errors in restricted browsers or test sandboxes.
        });
      return () => {
        navigator.serviceWorker.removeEventListener("message", onMessage);
        release();
      };
    }
    return release;
  }, [swUrl]);

  return null;
}

export type PwaInstallState = {
  isStandalone: boolean;
  isIosSafari: boolean;
  canPrompt: boolean;
  isInstallable: boolean;
  dismissed: boolean;
  installing: boolean;
  promptInstall: () => Promise<void>;
  dismiss: () => void;
};

export function usePwaInstall(
  storageKey = DEFAULT_PWA_DISMISS_KEY,
): PwaInstallState {
  const snap = useSyncExternalStore(
    subscribePwaStore,
    getPwaClientSnapshot,
    getPwaServerSnapshot,
  );
  const dismissed = snap.hydrated ? readInstallDismissed(storageKey) : false;

  const dismiss = useCallback(() => {
    dismissPwaInstall(storageKey);
  }, [storageKey]);

  const promptInstall = useCallback(() => promptPwaInstall(), []);

  const canPrompt = snap.deferredPrompt !== null;
  const isInstallable = !snap.isStandalone && (canPrompt || snap.isIosSafari);

  return {
    isStandalone: snap.isStandalone,
    isIosSafari: snap.isIosSafari,
    canPrompt,
    isInstallable,
    dismissed,
    installing: snap.installing,
    promptInstall,
    dismiss,
  };
}

/**
 * Compact install card for the mobile navigation drawer.
 * Remains available even if the inline banner was dismissed.
 */
export function PwaInstallCard({
  appName = "BoopPr",
  storageKey,
}: {
  appName?: string;
  storageKey?: string;
}): ReactNode {
  const { isStandalone, isIosSafari, canPrompt, isInstallable, installing, promptInstall } =
    usePwaInstall(storageKey);

  if (isStandalone || !isInstallable) return null;

  return (
    <div
      data-testid="boop-pwa-install-card"
      className="mx-0.5 mb-2.5 rounded-md border border-border bg-[var(--boop-surface-2)] p-3"
    >
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-sm bg-accent text-accent-foreground">
          <SmartphoneIcon size={15} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <strong className="block text-[length:var(--boop-font-size-xs)] font-semibold text-foreground">
            Install {appName}
          </strong>
          {canPrompt ? (
            <>
              <p className="mt-0.5 mb-2 text-[length:var(--boop-font-size-2xs)] leading-snug text-muted-foreground">
                Add to your home screen for full-screen access.
              </p>
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={installing}
                data-boop-touch=""
                onClick={() => void promptInstall()}
              >
                <DownloadIcon size={13} aria-hidden />
                {installing ? "Installing…" : "Install"}
              </Button>
            </>
          ) : isIosSafari ? (
            <p className="mt-0.5 mb-0 text-[length:var(--boop-font-size-2xs)] leading-snug text-muted-foreground">
              In Safari, tap{" "}
              <span className="inline-flex items-center gap-0.5 font-medium text-foreground">
                <ShareIcon size={11} aria-hidden /> Share
              </span>
              , then Add to Home Screen.
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/**
 * Quiet, dismissible install prompt banner shown only when installable
 * and not previously dismissed.
 */
export function PwaInstallBanner({
  appName = "BoopPr",
  storageKey,
}: {
  appName?: string;
  storageKey?: string;
}): ReactNode {
  const {
    isStandalone,
    isIosSafari,
    canPrompt,
    isInstallable,
    dismissed,
    installing,
    promptInstall,
    dismiss,
  } = usePwaInstall(storageKey);

  if (isStandalone || dismissed || !isInstallable) return null;

  return (
    <div
      data-testid="boop-pwa-install-banner"
      role="region"
      aria-label={`Install ${appName}`}
      className={
        canPrompt
          ? "flex items-center gap-3 border-b border-border bg-[var(--boop-surface-2)] px-[var(--boop-gutter)] py-2"
          : "hidden items-center gap-3 border-b border-border bg-[var(--boop-surface-2)] px-[var(--boop-gutter)] py-2 max-[640px]:flex"
      }
    >
      <SmartphoneIcon size={16} className="shrink-0 text-primary" aria-hidden />
      <div className="min-w-0 flex-1">
        <strong className="block text-[length:var(--boop-font-size-xs)] font-medium text-foreground">
          Install {appName}
        </strong>
        {canPrompt ? (
          <span className="block truncate text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
            Open full screen from your home screen.
          </span>
        ) : isIosSafari ? (
          <span className="block text-[length:var(--boop-font-size-2xs)] text-muted-foreground">
            In Safari, tap Share, then Add to Home Screen.
          </span>
        ) : null}
      </div>
      {canPrompt ? (
        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={installing}
          data-boop-touch=""
          onClick={() => void promptInstall()}
        >
          {installing ? "Installing…" : "Install"}
        </Button>
      ) : null}
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss install prompt"
        data-testid="boop-pwa-install-dismiss"
        data-boop-touch=""
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-sm border-0 bg-transparent text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring"
      >
        <XIcon size={15} aria-hidden />
      </button>
    </div>
  );
}
