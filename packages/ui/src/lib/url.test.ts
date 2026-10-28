import { describe, expect, test } from "bun:test";
import { decodeUrlSegment } from "./url";

describe("decodeUrlSegment", () => {
  test("decodes escaped path-segment content", () => {
    expect(decodeUrlSegment("qubit%20quilt")).toBe("qubit quilt");
  });

  test("leaves malformed escapes intact instead of throwing", () => {
    expect(decodeUrlSegment("tenant%")).toBe("tenant%");
    expect(decodeUrlSegment("%E0%A4%A")).toBe("%E0%A4%A");
  });
});
