// The receiver stamp row for the system page. The version/commit
// fields are required in the schema, but the payload is cast JSON —
// a missing or empty field must degrade to no row, never crash the
// render (same guard as the shell footer's parser). Pure so the
// degrade path is unit-testable without rendering the page.

export type ReceiverStampRowData = {
  version?: unknown;
  commit?: unknown;
};

export type ReceiverStampRow = {
  version: string;
  commit: string;
  shortCommit: string;
};

export function receiverStampRow(
  data: ReceiverStampRowData | null | undefined,
): ReceiverStampRow | null {
  const version =
    typeof data?.version === "string" && data.version !== ""
      ? data.version
      : null;
  const commit =
    typeof data?.commit === "string" && data.commit !== "" ? data.commit : null;
  if (version === null || commit === null) {
    return null;
  }
  return { version, commit, shortCommit: commit.slice(0, 7) };
}
