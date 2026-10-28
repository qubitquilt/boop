import { describe, expect, test } from "bun:test";
import { decodeUrlSegment } from "./url";

describe("decodeUrlSegment", () => {
  test("decodes the escapes a real path segment carries", () => {
    expect(decodeUrlSegment("qubit%20quilt")).toBe("qubit quilt");
    expect(decodeUrlSegment("feature%2Fpr-review")).toBe("feature/pr-review");
    expect(decodeUrlSegment("a%26b")).toBe("a&b");
    expect(decodeUrlSegment("q%3D1")).toBe("q=1");
    expect(decodeUrlSegment("caf%C3%A9")).toBe("café");
  });

  test("leaves a plus sign alone — it is literal in a path segment", () => {
    expect(decodeUrlSegment("c%2B%2B")).toBe("c++");
    expect(decodeUrlSegment("a+b")).toBe("a+b");
  });

  test("leaves malformed escapes intact instead of throwing", () => {
    expect(decodeUrlSegment("tenant%")).toBe("tenant%");
    expect(decodeUrlSegment("%E0%A4%A")).toBe("%E0%A4%A");
    expect(decodeUrlSegment("%zz")).toBe("%zz");
  });

  test("passes an unreserved segment through unchanged", () => {
    expect(decodeUrlSegment("qubitquilt")).toBe("qubitquilt");
  });
});
