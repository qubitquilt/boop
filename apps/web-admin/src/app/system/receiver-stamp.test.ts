import { describe, expect, test } from "bun:test";
import { receiverStampRow } from "./receiver-stamp";

// Pins the system page's degrade-to-no-row guard: reverting it (or
// trusting the cast payload) would render an empty/crashing receiver
// row again, and nothing else in the suite would notice — the mock
// fixture always carries non-empty stamp fields.

describe("receiverStampRow", () => {
  test("returns null when the stamp is missing or empty", () => {
    expect(receiverStampRow(null)).toBe(null);
    expect(receiverStampRow(undefined)).toBe(null);
    expect(receiverStampRow({})).toBe(null);
    expect(receiverStampRow({ version: "1.2.3" })).toBe(null);
    expect(receiverStampRow({ commit: "abcdef1234567890" })).toBe(null);
    expect(receiverStampRow({ version: "", commit: "abcdef1234567890" })).toBe(
      null,
    );
    expect(receiverStampRow({ version: "1.2.3", commit: "" })).toBe(null);
    expect(receiverStampRow({ version: "", commit: "" })).toBe(null);
  });

  test("returns null for non-string stamp fields", () => {
    expect(receiverStampRow({ version: 3, commit: "abcdef1234567890" })).toBe(
      null,
    );
    expect(receiverStampRow({ version: "1.2.3", commit: 42 })).toBe(null);
    expect(receiverStampRow({ version: null, commit: null })).toBe(null);
  });

  test("returns the row values with a 7-char short commit when present", () => {
    const row = receiverStampRow({
      version: "1.2.3",
      commit: "abcdef1234567890",
    });
    expect(row?.version).toBe("1.2.3");
    expect(row?.commit).toBe("abcdef1234567890");
    expect(row?.shortCommit).toBe("abcdef1");
    // dev/unknown stamps are real values and render as-is.
    const devRow = receiverStampRow({ version: "dev", commit: "unknown" });
    expect(devRow?.version).toBe("dev");
    expect(devRow?.commit).toBe("unknown");
    expect(devRow?.shortCommit).toBe("unknown");
  });
});
