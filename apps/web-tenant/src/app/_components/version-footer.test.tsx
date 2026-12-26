import { describe, expect, test } from "bun:test";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import {
  VersionFooter,
  loadReceiverVersion,
  parseVersionResponse,
  shortCommit,
  versionLine,
} from "./version-footer";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function textOf(renderer: ReactTestRenderer): string {
  function walk(node: unknown): string {
    if (node === null || node === undefined) return "";
    if (typeof node === "string") return node;
    if (typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(walk).join(" ");
    const children = (node as { children?: unknown[] }).children;
    return children ? children.map(walk).join(" ") : "";
  }
  return walk(renderer.toJSON());
}

function stubFetch(impl: () => Promise<unknown>): void {
  globalThis.fetch = impl as unknown as typeof fetch;
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function renderFooter(
  element: React.ReactElement,
): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(element);
  });
  await flush();
  return renderer;
}

describe("VersionFooter", () => {
  test("renders the dev fallback own version and omits the receiver segment when the fetch fails", async () => {
    const savedEnv = process.env.NEXT_PUBLIC_BOOP_VERSION;
    const savedFetch = globalThis.fetch;
    delete process.env.NEXT_PUBLIC_BOOP_VERSION;
    stubFetch(async () => {
      throw new Error("network down");
    });
    try {
      const renderer = await renderFooter(<VersionFooter label="tenant" />);
      const text = textOf(renderer);
      expect(text).toContain("tenant dev");
      expect(text.includes("receiver")).toBe(false);
      await act(async () => {
        renderer.unmount();
      });
    } finally {
      globalThis.fetch = savedFetch;
      if (savedEnv === undefined) {
        delete process.env.NEXT_PUBLIC_BOOP_VERSION;
      } else {
        process.env.NEXT_PUBLIC_BOOP_VERSION = savedEnv;
      }
    }
  });

  test("appends the receiver segment with the short commit on fetch success", async () => {
    const savedFetch = globalThis.fetch;
    stubFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        version: "1.2.3",
        commit: "abcdef1234567890",
      }),
    }));
    try {
      const renderer = await renderFooter(
        <VersionFooter label="tenant" ownVersion="0.3.1" />,
      );
      expect(textOf(renderer)).toContain(
        "tenant 0.3.1 · receiver 1.2.3 (abcdef1)",
      );
      await act(async () => {
        renderer.unmount();
      });
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  test("omits the receiver segment on a non-200 response and still renders the shell footer", async () => {
    const savedFetch = globalThis.fetch;
    stubFetch(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: "unavailable" }),
    }));
    try {
      const renderer = await renderFooter(
        <VersionFooter label="tenant" ownVersion="0.3.1" />,
      );
      const text = textOf(renderer);
      expect(text).toContain("tenant 0.3.1");
      expect(text.includes("receiver")).toBe(false);
      await act(async () => {
        renderer.unmount();
      });
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  test("aborts the mount fetch on unmount", async () => {
    const savedFetch = globalThis.fetch;
    let seenSignal: AbortSignal | undefined;
    stubFetch(
      () =>
        new Promise<unknown>(() => {
          // Never resolves: the assertion is the abort on unmount.
        }),
    );
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_url: string, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;
      return originalFetch(_url, init);
    }) as unknown as typeof fetch;
    try {
      let renderer!: ReactTestRenderer;
      await act(async () => {
        renderer = create(
          <VersionFooter label="tenant" ownVersion="0.3.1" />,
        );
      });
      expect(seenSignal?.aborted).toBe(false);
      await act(async () => {
        renderer.unmount();
      });
      expect(seenSignal?.aborted).toBe(true);
    } finally {
      globalThis.fetch = savedFetch;
    }
  });
});

describe("version payload helpers", () => {
  test("parseVersionResponse accepts only string version and commit pairs", () => {
    expect(
      parseVersionResponse({ version: "1.2.3", commit: "abc" })?.version,
    ).toBe("1.2.3");
    expect(parseVersionResponse(null)).toBe(null);
    expect(parseVersionResponse("1.2.3")).toBe(null);
    expect(parseVersionResponse({ version: 3, commit: "abc" })).toBe(null);
    expect(parseVersionResponse({ version: "1.2.3" })).toBe(null);
    expect(parseVersionResponse({ version: "", commit: "abc" })).toBe(null);
    expect(parseVersionResponse({ version: "1.2.3", commit: "" })).toBe(null);
  });

  test("versionLine composes the exact footer shape and shortens commits", () => {
    expect(versionLine("tenant", "0.3.1", null)).toBe("tenant 0.3.1");
    expect(
      versionLine("tenant", "0.3.1", {
        version: "1.2.3",
        commit: "abcdef1234567890",
      }),
    ).toBe("tenant 0.3.1 · receiver 1.2.3 (abcdef1)");
    expect(shortCommit("abcdef1234567890")).toBe("abcdef1");
    // dev/unknown stamps are real values and render as-is.
    expect(
      versionLine("admin", "dev", { version: "dev", commit: "unknown" }),
    ).toBe("admin dev · receiver dev (unknown)");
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
});
