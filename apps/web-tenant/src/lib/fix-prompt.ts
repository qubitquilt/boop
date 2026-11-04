// BOOP-482 review F2: the prompt dialog's coverage line, in a pure
// module so its three wordings are testable without a browser. The
// numbers are the receiver's counts echo; the text is the dialog's,
// not the prompt's own header line, and says which filter left the
// unnamed findings out.

import type { FixPromptCounts } from "@boop/api-client/tenant";

/**
 * promptCoverageText renders "N of M findings shown", the exclusion
 * clause when the filter left rows out, and the truncation sentence
 * when the matching set outran the receiver's 200-row fetch cap. A
 * truncated result always has excluded rows (the cap sits below the
 * matching total), so the two clauses never compete.
 */
export function promptCoverageText(
  counts: FixPromptCounts,
  truncated: boolean,
): string {
  const { included, total, excluded } = counts;
  const base = `Coverage: ${included} of ${total} ${total === 1 ? "finding" : "findings"} shown`;
  if (truncated) {
    return `${base} (${excluded} excluded by the filter or the 200-row cap). More findings match than the prompt names.`;
  }
  if (excluded === 0) return `${base}.`;
  return `${base} (${excluded} excluded by the filter).`;
}
