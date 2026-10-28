import { describe, expect, test } from "bun:test";

import { bucketLabel } from "./reports";

describe("bucketLabel", () => {
  test("uses the singular for one bucket", () => {
    expect(bucketLabel(1)).toBe("1 bucket in range");
  });

  test("uses the plural for zero and many buckets", () => {
    expect(bucketLabel(0)).toBe("0 buckets in range");
    expect(bucketLabel(2)).toBe("2 buckets in range");
  });
});
