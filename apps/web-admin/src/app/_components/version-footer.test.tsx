import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import {
  VersionFooter,
  bakedOwnVersion,
  loadReceiverVersion,
  parseVersionResponse,
  shortCommit,
  versionLine,
} from "./version-footer";

// No component renderer in this app's test precedent (pure-logic bun
// tests only), so the footer is covered through its exported helpers
// plus a server-string render of the initial own-version segment.
// The mount fetch itself is exercised through loadReceiverVersion
// with a stubbed global fetch.

function stubFetch(impl: () => Promise<unknown>): void {
  globalThis.fetch = impl as unknown as typeof fetch;
}

describe("VersionFooter helpers", () => {
  test("bakedOwnVersion falls back to dev when the env stamp is unset", () => {
    const savedEnv = process.env.NEXT_PUBLIC_BOOP_VERSION;
    delete process.env.NEXT_PUBLIC_BOOP_VERSION;
    try {
      expect(bakedOwnVersion()).toBe("dev");
      process.env.NEXT_PUBLIC_BOOP_VERSION = "2.0.0";
      expect(bakedOwnVersion()).toBe("2.0.0");
    } finally {
      if (savedEnv === undefined) {
        delete process.env.NEXT_PUBLIC_BOOP_VERSION;
      } else {
        process.env.NEXT_PUBLIC_BOOP_VERSION = savedEnv;
      }
    }
  });

  test("initial render shows the baked own version with no receiver segment", () => {
    const html = renderToString(
      <VersionFooter label="admin" ownVersion="2.0.0" />,
    );
    expect(html).toContain("admin 2.0.0");
    expect(html.includes("receiver")).toBe(false);
  });

  test("initial render uses the dev fallback when the env stamp is unset", () => {
    const savedEnv = process.env.NEXT_PUBLIC_BOOP_VERSION;
    delete process.env.NEXT_PUBLIC_BOOP_VERSION;
    try {
      const html = renderToString(<VersionFooter label="admin" />);
      expect(html).toContain("admin dev");
      expect(html.includes("receiver")).toBe(false);
    } finally {
      if (savedEnv === undefined) {
        delete process.env.NEXT_PUBLIC_BOOP_VERSION;
      } else {
        process.env.NEXT_PUBLIC_BOOP_VERSION = savedEnv;
      }
    }
  });

  test("versionLine composes the exact footer shape with a short commit", () => {
    expect(versionLine("admin", "2.0.0", null)).toBe("admin 2.0.0");
    expect(
      versionLine("admin", "2.0.0", {
        version: "1.2.3",
        commit: "abcdef1234567890",
      }),
    ).toBe("admin 2.0.0 · receiver 1.2.3 (abcdef1)");
    expect(shortCommit("abcdef1234567890")).toBe("abcdef1");
    // dev/unknown stamps are real values and render as-is.
    expect(
      versionLine("admin", "dev", { version: "dev", commit: "unknown" }),
    ).toBe("admin dev · receiver dev (unknown)");
  });

  test("parseVersionResponse accepts only string version and commit pairs", () => {
    expect(
      parseVersionResponse({ version: "1.2.3", commit: "abc" })?.version,
    ).toBe("1.2.3");
    expect(parseVersionResponse(null)).toBe(null);
    expect(parseVersionResponse({ version: 3, commit: "abc" })).toBe(null);
    expect(parseVersionResponse({ version: "1.2.3" })).toBe(null);
    expect(parseVersionResponse({ version: "", commit: "abc" })).toBe(null);
    expect(parseVersionResponse({ version: "1.2.3", commit: "" })).toBe(null);
  });

  test("loadReceiverVersion returns null for non-200, malformed, and rejected fetches", async () => {
    const savedFetch = globalThis.fetch;
    try {
      stubFetch(async () => ({
        ok: false,
        status: 500,
        json: async () => ({ version: "1.2.3", commit: "abc" }),
      }));
      expect(await loadReceiverVersion()).toBe(null);

      stubFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ version: 3 }),
      }));
      expect(await loadReceiverVersion()).toBe(null);

      stubFetch(async () => {
        throw new Error("boom");
      });
      expect(await loadReceiverVersion()).toBe(null);

      stubFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ version: "9.9.9-e2e", commit: "e2e0000000001" }),
      }));
      const parsed = await loadReceiverVersion();
      expect(parsed?.version).toBe("9.9.9-e2e");
      expect(parsed?.commit).toBe("e2e0000000001");
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  // Helper-level mirror of the tenant footer's abort-on-unmount
  // mount test: this app has no react-test-renderer (see the note at
  // the top of this file), so the contract pinned here is the one
  // the effect relies on — the caller's AbortSignal reaches fetch
  // unchanged, and aborting it surfaces as a null (omitted) segment.
  test("loadReceiverVersion passes the caller's AbortSignal to fetch", async () => {
    const savedFetch = globalThis.fetch;
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      if (init?.signal?.aborted) {
        throw new Error("AbortError");
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ version: "1.2.3", commit: "abcdef1234567890" }),
      };
    }) as unknown as typeof fetch;
    try {
      const controller = new AbortController();
      controller.abort();
      expect(await loadReceiverVersion(controller.signal)).toBe(null);
      expect(seenSignal).toBe(controller.signal);
      expect(seenSignal?.aborted).toBe(true);
    } finally {
      globalThis.fetch = savedFetch;
    }
  });
});
