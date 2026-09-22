/**
 * BOOP-279 D7: the generic CSV util the table primitives
 * share. Hand-rolled — no util library (the BOOP-278 D2
 * rule). RFC 4180 quoting: a cell containing a comma, a
 * double quote, or a line break is wrapped in double
 * quotes and its quotes doubled.
 */

export type CsvCell = string | number | null | undefined;

function csvEscape(cell: CsvCell): string {
  if (cell == null) return "";
  const s = String(cell);
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

/** Render a matrix (rows of cells) as CSV text. */
export function toCsvMatrix(rows: readonly (readonly CsvCell[])[]): string {
  return rows.map((row) => row.map(csvEscape).join(",")).join("\n");
}

/** Hand-rolled Blob download — the browser-side export. */
export function downloadCsvFile(csv: string, filename = "export.csv"): void {
  const blob = new Blob([csv], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}
