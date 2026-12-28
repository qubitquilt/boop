export interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export const DEFAULT_PWA_DISMISS_KEY = "boop:pwa-install-dismissed";

export type PwaStoreSnapshot = {
  hydrated: boolean;
  deferredPrompt: BeforeInstallPromptEvent | null;
  isStandalone: boolean;
  isIosSafari: boolean;
  installing: boolean;
  dismissedVersion: number;
};

const SERVER_SNAPSHOT: PwaStoreSnapshot = {
  hydrated: false,
  deferredPrompt: null,
  isStandalone: false,
  isIosSafari: false,
  installing: false,
  dismissedVersion: 0,
};

const sessionDismissedKeys = new Set<string>();
const subscribers = new Set<() => void>();
let snapshot: PwaStoreSnapshot = SERVER_SNAPSHOT;
let windowListenerRefs = 0;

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
  if (sessionDismissedKeys.has(storageKey)) return true;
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
  sessionDismissedKeys.add(storageKey);
  try {
    window.localStorage.setItem(storageKey, "1");
  } catch {
    // Keep the dismissal in memory for the current session when storage is blocked.
  }
}

function ensureClientSnapshot(): PwaStoreSnapshot {
  if (typeof window === "undefined") return SERVER_SNAPSHOT;
  if (!snapshot.hydrated) {
    snapshot = {
      hydrated: true,
      deferredPrompt: snapshot.deferredPrompt,
      isStandalone: isRunningStandalone(),
      isIosSafari: detectIosSafari(),
      installing: snapshot.installing,
      dismissedVersion: snapshot.dismissedVersion,
    };
  }
  return snapshot;
}

function emit(): void {
  for (const listener of subscribers) {
    listener();
  }
}

function handleBeforeInstall(event: Event): void {
  event.preventDefault();
  const base = ensureClientSnapshot();
  snapshot = { ...base, deferredPrompt: event as BeforeInstallPromptEvent };
  emit();
}

function handleAppInstalled(): void {
  const base = ensureClientSnapshot();
  snapshot = { ...base, deferredPrompt: null, isStandalone: true };
  emit();
}

export function retainPwaWindowListeners(): () => void {
  if (typeof window === "undefined") return () => {};
  if (windowListenerRefs === 0) {
    window.addEventListener("beforeinstallprompt", handleBeforeInstall);
    window.addEventListener("appinstalled", handleAppInstalled);
  }
  windowListenerRefs += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    windowListenerRefs = Math.max(0, windowListenerRefs - 1);
    if (windowListenerRefs === 0 && typeof window !== "undefined") {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstall);
      window.removeEventListener("appinstalled", handleAppInstalled);
    }
  };
}

export function subscribePwaStore(listener: () => void): () => void {
  subscribers.add(listener);
  const release = retainPwaWindowListeners();
  return () => {
    subscribers.delete(listener);
    release();
  };
}

export function getPwaClientSnapshot(): PwaStoreSnapshot {
  return ensureClientSnapshot();
}

export function getPwaServerSnapshot(): PwaStoreSnapshot {
  return SERVER_SNAPSHOT;
}

export function dismissPwaInstall(storageKey = DEFAULT_PWA_DISMISS_KEY): void {
  writeInstallDismissed(storageKey);
  const base = ensureClientSnapshot();
  snapshot = { ...base, dismissedVersion: base.dismissedVersion + 1 };
  emit();
}

export async function promptPwaInstall(): Promise<void> {
  const prompt = snapshot.deferredPrompt;
  if (!prompt || snapshot.installing) return;
  snapshot = { ...ensureClientSnapshot(), installing: true };
  emit();
  try {
    await prompt.prompt();
    const choice = await prompt.userChoice;
    const base = ensureClientSnapshot();
    snapshot = {
      ...base,
      deferredPrompt: null,
      installing: false,
      isStandalone: choice.outcome === "accepted" ? true : base.isStandalone,
    };
  } catch {
    snapshot = {
      ...ensureClientSnapshot(),
      deferredPrompt: null,
      installing: false,
    };
  }
  emit();
}

/** Internal test reset helper (not re-exported from `@boop/ui`). */
export function resetPwaStore(): void {
  if (windowListenerRefs > 0 && typeof window !== "undefined") {
    window.removeEventListener("beforeinstallprompt", handleBeforeInstall);
    window.removeEventListener("appinstalled", handleAppInstalled);
  }
  windowListenerRefs = 0;
  subscribers.clear();
  sessionDismissedKeys.clear();
  snapshot = SERVER_SNAPSHOT;
}
