"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { DownloadIcon, ShareIcon, SmartphoneIcon, XIcon } from "lucide-react";

import { Button } from "../button";

/**
 * Shared PWA registration and install UI for the admin and tenant consoles.
 * Never mount `PwaRegistrar` inside `AppProviders`: `apps/web-site` shares
 * that provider and does not ship a service worker.
 */

export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export const DEFAULT_PWA_DISMISS_KEY = "boop:pwa-install-dismissed";

export function isRunningStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const mediaStandalone =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;
  const iosStandalone =
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return Boolean(mediaStandalone || iosStandalone);
}

export function detectIosSafari(
  ua?: string,
  maxTouchPoints?: number,
  platform?: string,
): boolean {
  const userAgent =
    ua ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  const touchPoints =
    maxTouchPoints ??
    (typeof navigator !== "undefined" ? navigator.maxTouchPoints : 0);
  const plat =
    platform ?? (typeof navigator !== "undefined" ? navigator.platform : "");

  const isIosDevice =
    /iPhone|iPad|iPod/i.test(userAgent) ||
    (plat === "MacIntel" && touchPoints > 1);
  if (!isIosDevice) return false;

  // Exclude non-Safari iOS browsers that cannot run Safari's Share -> Add to Home Screen flow.
  const isOtherIosBrowser = /CriOS|FxiOS|EdgiOS|OPiOS/i.test(userAgent);
  return !isOtherIosBrowser;
}

export function readInstallDismissed(
  storageKey = DEFAULT_PWA_DISMISS_KEY,
): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(storageKey) === "1";
  } catch {
    return false;
  }
}

export function writeInstallDismissed(
  storageKey = DEFAULT_PWA_DISMISS_KEY,
): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey, "1");
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

/**
 * Registers the app's service worker quietly on mount.
 * Any failure is swallowed so restricted/headless environments stay clean.
 */
export function PwaRegistrar({ swUrl = "/sw.js" }: { swUrl?: string }): null {
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
      return;
    }
    navigator.serviceWorker
      .register(swUrl, { scope: "/", updateViaCache: "none" })
      .catch(() => {
        // Ignore registration errors in restricted browsers or test sandboxes.
      });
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
  const [isStandalone, setIsStandalone] = useState(false);
  const [isIosSafari, setIsIosSafari] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [deferredPrompt, setDeferredPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    setIsStandalone(isRunningStandalone());
    setIsIosSafari(detectIosSafari());
    setDismissed(readInstallDismissed(storageKey));

    const handleBeforeInstall = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setDeferredPrompt(null);
      setIsStandalone(true);
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstall);
    window.addEventListener("appinstalled", handleAppInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstall);
      window.removeEventListener("appinstalled", handleAppInstalled);
    };
  }, [storageKey]);

  const dismiss = useCallback(() => {
    setDismissed(true);
    writeInstallDismissed(storageKey);
  }, [storageKey]);

  const promptInstall = useCallback(async () => {
    if (!deferredPrompt) return;
    setInstalling(true);
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice.outcome === "accepted") {
        setIsStandalone(true);
      }
      setDeferredPrompt(null);
    } catch {
      setDeferredPrompt(null);
    } finally {
      setInstalling(false);
    }
  }, [deferredPrompt]);

  const canPrompt = deferredPrompt !== null;
  const isInstallable = !isStandalone && (canPrompt || isIosSafari);

  return {
    isStandalone,
    isIosSafari,
    canPrompt,
    isInstallable,
    dismissed,
    installing,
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
