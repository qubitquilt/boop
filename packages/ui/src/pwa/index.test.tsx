import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PWA_DISMISS_KEY,
  detectIosSafari,
  isRunningStandalone,
  readInstallDismissed,
  writeInstallDismissed,
} from "./index";

function withGlobals(
  overrides: { window?: Window & typeof globalThis; navigator?: Navigator },
  fn: () => void,
) {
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
  if ("navigator" in overrides && overrides.navigator !== undefined) {
    globalThis.navigator = overrides.navigator;
  }
  try {
    fn();
  } finally {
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
  }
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
        window: {
          localStorage: {
            getItem: (key: string) => store.get(key) ?? null,
            setItem: (key: string, val: string) => {
              store.set(key, val);
            },
          },
        } as unknown as Window & typeof globalThis,
      },
      () => {
        expect(readInstallDismissed()).toBe(false);
        writeInstallDismissed();
        expect(store.get(DEFAULT_PWA_DISMISS_KEY)).toBe("1");
        expect(readInstallDismissed()).toBe(true);
      },
    );
  });

  test("handles throwing localStorage gracefully", () => {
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
      },
    );
  });
});
