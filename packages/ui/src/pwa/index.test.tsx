import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PWA_DISMISS_KEY,
  detectIosSafari,
  isRunningStandalone,
  readInstallDismissed,
  writeInstallDismissed,
} from "./index";
import {
  dismissPwaInstall,
  getPwaClientSnapshot,
  promptPwaInstall,
  resetPwaStore,
  retainPwaWindowListeners,
  subscribePwaStore,
} from "./store";

function withGlobals(
  overrides: { window?: Window & typeof globalThis; navigator?: Navigator },
  fn: () => void | Promise<void>,
): void | Promise<void> {
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  if ("window" in overrides) {
    if (overrides.window === undefined) {
      // @ts-expect-error simulating SSR without window
      delete globalThis.window;
    } else {
      globalThis.window = overrides.window;
    }
  }
  if ("navigator" in overrides) {
    if (overrides.navigator === undefined) {
      // @ts-expect-error simulating absent navigator
      delete globalThis.navigator;
    } else {
      globalThis.navigator = overrides.navigator;
    }
  }
  const restore = () => {
    resetPwaStore();
    if (originalWindow === undefined) {
      // @ts-expect-error restoring absent global in bun test
      delete globalThis.window;
    } else {
      globalThis.window = originalWindow;
    }
    if (originalNavigator === undefined) {
      // @ts-expect-error restoring absent global in bun test
      delete globalThis.navigator;
    } else {
      globalThis.navigator = originalNavigator;
    }
  };
  try {
    const result = fn();
    if (result instanceof Promise) {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

function createFakeWindow(store = new Map<string, string>()) {
  const listeners = new Map<string, Set<EventListener>>();
  const win = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, val: string) => {
        store.set(key, val);
      },
    },
    matchMedia: () => ({ matches: false }),
    addEventListener: (type: string, cb: EventListener) => {
      const set = listeners.get(type) ?? new Set<EventListener>();
      set.add(cb);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, cb: EventListener) => {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent: (event: Event) => {
      for (const cb of listeners.get(event.type) ?? []) {
        cb(event);
      }
      return true;
    },
  };
  return win as unknown as Window & typeof globalThis;
}

describe("detectIosSafari", () => {
  test("matches iPhone Safari", () => {
    expect(
      detectIosSafari(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        5,
        "iPhone",
      ),
    ).toBe(true);
  });

  test("matches iPadOS Safari reporting MacIntel with touch points", () => {
    expect(
      detectIosSafari(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        5,
        "MacIntel",
      ),
    ).toBe(true);
  });

  test("excludes non-Safari iOS browsers", () => {
    expect(
      detectIosSafari(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.0.0 Mobile/15E148 Safari/604.1",
        5,
        "iPhone",
      ),
    ).toBe(false);
    expect(
      detectIosSafari(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/130.0 Mobile/15E148 Safari/605.1.15",
        5,
        "iPhone",
      ),
    ).toBe(false);
    expect(
      detectIosSafari(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/130.0 Mobile/15E148 Safari/605.1.15",
        5,
        "iPhone",
      ),
    ).toBe(false);
    expect(
      detectIosSafari(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) OPiOS/16.0 Mobile/15E148 Safari/605.1.15",
        5,
        "iPhone",
      ),
    ).toBe(false);
  });

  test("excludes desktop macOS Chrome and Android Chrome", () => {
    expect(
      detectIosSafari(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
        0,
        "MacIntel",
      ),
    ).toBe(false);
    expect(
      detectIosSafari(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
        5,
        "Linux armv8l",
      ),
    ).toBe(false);
  });
});

describe("isRunningStandalone", () => {
  test("returns false without window", () => {
    withGlobals({ window: undefined }, () => {
      expect(isRunningStandalone()).toBe(false);
    });
  });

  test("detects display-mode: standalone media query", () => {
    withGlobals(
      {
        window: {
          matchMedia: (q: string) => ({
            matches: q === "(display-mode: standalone)",
          }),
        } as unknown as Window & typeof globalThis,
        navigator: {} as Navigator,
      },
      () => {
        expect(isRunningStandalone()).toBe(true);
      },
    );
  });

  test("detects legacy iOS navigator.standalone", () => {
    withGlobals(
      {
        window: {
          matchMedia: () => ({ matches: false }),
        } as unknown as Window & typeof globalThis,
        navigator: { standalone: true } as unknown as Navigator,
      },
      () => {
        expect(isRunningStandalone()).toBe(true);
      },
    );
  });
});

describe("install dismissal persistence", () => {
  test("writes and reads dismissal key from localStorage", () => {
    const store = new Map<string, string>();
    withGlobals(
      {
        window: createFakeWindow(store),
      },
      () => {
        expect(readInstallDismissed()).toBe(false);
        writeInstallDismissed();
        expect(store.get(DEFAULT_PWA_DISMISS_KEY)).toBe("1");
        expect(readInstallDismissed()).toBe(true);
      },
    );
  });

  test("keeps dismissal sticky in memory when localStorage throws", () => {
    withGlobals(
      {
        window: {
          localStorage: {
            getItem: () => {
              throw new Error("blocked");
            },
            setItem: () => {
              throw new Error("blocked");
            },
          },
        } as unknown as Window & typeof globalThis,
      },
      () => {
        expect(readInstallDismissed("custom-key")).toBe(false);
        expect(() => writeInstallDismissed("custom-key")).not.toThrow();
        expect(readInstallDismissed("custom-key")).toBe(true);
        expect(readInstallDismissed("other-key")).toBe(false);
      },
    );
  });
});

describe("shared PWA install store", () => {
  test("shares captured beforeinstallprompt with late subscribers", () => {
    const fakeWindow = createFakeWindow();
    withGlobals(
      {
        window: fakeWindow,
        navigator: { userAgent: "", maxTouchPoints: 0, platform: "" } as unknown as Navigator,
      },
      () => {
        const releaseEarly = retainPwaWindowListeners();
        let prevented = false;
        const promptEvent = {
          type: "beforeinstallprompt",
          preventDefault: () => {
            prevented = true;
          },
          prompt: async () => {},
          userChoice: Promise.resolve({ outcome: "dismissed" as const }),
        } as unknown as Event;

        fakeWindow.dispatchEvent(promptEvent);
        expect(prevented).toBe(true);

        let notified = 0;
        const unsub = subscribePwaStore(() => {
          notified += 1;
        });
        expect(getPwaClientSnapshot().deferredPrompt).toBe(promptEvent);

        dismissPwaInstall("custom-dismiss");
        expect(notified).toBe(1);
        expect(readInstallDismissed("custom-dismiss")).toBe(true);

        unsub();
        releaseEarly();
      },
    );
  });

  test("promptPwaInstall invokes prompt, clears deferredPrompt, and marks standalone when accepted", async () => {
    const fakeWindow = createFakeWindow();
    await withGlobals(
      {
        window: fakeWindow,
        navigator: { userAgent: "", maxTouchPoints: 0, platform: "" } as unknown as Navigator,
      },
      async () => {
        let promptCalls = 0;
        let notifications = 0;
        const unsub = subscribePwaStore(() => {
          notifications += 1;
        });

        const promptEvent = {
          type: "beforeinstallprompt",
          preventDefault: () => {},
          prompt: async () => {
            promptCalls += 1;
          },
          userChoice: Promise.resolve({ outcome: "accepted" as const }),
        } as unknown as Event;

        fakeWindow.dispatchEvent(promptEvent);
        await promptPwaInstall();

        expect(promptCalls).toBe(1);
        expect(getPwaClientSnapshot().deferredPrompt).toBe(null);
        expect(getPwaClientSnapshot().isStandalone).toBe(true);
        expect(getPwaClientSnapshot().installing).toBe(false);
        expect(notifications >= 3).toBe(true);

        unsub();
      },
    );
  });

  test("appinstalled clears deferredPrompt and marks standalone", () => {
    const fakeWindow = createFakeWindow();
    withGlobals(
      {
        window: fakeWindow,
        navigator: { userAgent: "", maxTouchPoints: 0, platform: "" } as unknown as Navigator,
      },
      () => {
        const unsub = subscribePwaStore(() => {});
        const promptEvent = {
          type: "beforeinstallprompt",
          preventDefault: () => {},
          prompt: async () => {},
          userChoice: Promise.resolve({ outcome: "dismissed" as const }),
        } as unknown as Event;

        fakeWindow.dispatchEvent(promptEvent);
        expect(getPwaClientSnapshot().deferredPrompt).toBe(promptEvent);

        fakeWindow.dispatchEvent({ type: "appinstalled" } as Event);
        expect(getPwaClientSnapshot().deferredPrompt).toBe(null);
        expect(getPwaClientSnapshot().isStandalone).toBe(true);

        unsub();
      },
    );
  });

  test("withGlobals deletes navigator cleanly when undefined is passed", () => {
    withGlobals({ navigator: undefined }, () => {
      expect(typeof globalThis.navigator).toBe("undefined");
      expect(detectIosSafari()).toBe(false);
    });
  });
});
