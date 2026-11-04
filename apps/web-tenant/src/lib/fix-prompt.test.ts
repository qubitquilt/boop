// BOOP-482 review F2: the dialog's coverage line has three wordings,
// and the e2e fixture never truncates. This table pins all three: the
// singular noun, the exclusion clause, and the cap sentence.

import { test } from "bun:test";
import assert from "node:assert/strict";
import { promptCoverageText } from "@/lib/fix-prompt";

test("promptCoverageText words each coverage state", () => {
  const cases = [
    {
      name: "one finding, nothing excluded",
      counts: { total: 1, included: 1, excluded: 0 },
      truncated: false,
      want: "Coverage: 1 of 1 finding shown.",
    },
    {
      name: "the filter excluded a row",
      counts: { total: 2, included: 1, excluded: 1 },
      truncated: false,
      want: "Coverage: 1 of 2 findings shown (1 excluded by the filter).",
    },
    {
      name: "every finding is named",
      counts: { total: 2, included: 2, excluded: 0 },
      truncated: false,
      want: "Coverage: 2 of 2 findings shown.",
    },
    {
      name: "the fetch cap truncated the set",
      counts: { total: 250, included: 200, excluded: 50 },
      truncated: true,
      want:
        "Coverage: 200 of 250 findings shown (50 excluded by the filter or the 200-row cap). " +
        "More findings match than the prompt names.",
    },
  ];

  for (const c of cases) {
    assert.equal(promptCoverageText(c.counts, c.truncated), c.want, c.name);
  }
});
