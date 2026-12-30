// Human-readable tables, key/value summaries, and JSON serialization.

export interface Column {
  header: string;
  key: string;
  format?: (val: unknown, row: Record<string, unknown>) => string;
}

function cellString(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "object") return JSON.stringify(val);
  return String(val);
}

export function formatTable(
  rows: ReadonlyArray<Record<string, unknown>>,
  columns: ReadonlyArray<Column>,
): string {
  if (rows.length === 0) return "(none)\n";
  const matrix = rows.map((row) =>
    columns.map((col) => (col.format ? col.format(row[col.key], row) : cellString(row[col.key]))),
  );
  const widths = columns.map((col, idx) => {
    let w = col.header.length;
    for (const r of matrix) {
      const cell = r[idx] ?? "";
      if (cell.length > w) w = cell.length;
    }
    return w;
  });
  const headerLine = columns.map((col, idx) => col.header.padEnd(widths[idx] ?? 0)).join("  ").trimEnd();
  const bodyLines = matrix.map((r) =>
    r.map((cell, idx) => cell.padEnd(widths[idx] ?? 0)).join("  ").trimEnd(),
  );
  return `${headerLine}\n${bodyLines.join("\n")}\n`;
}

export function formatKeyValues(pairs: ReadonlyArray<[string, unknown]>): string {
  const maxKey = pairs.reduce((m, [k]) => Math.max(m, k.length), 0);
  return (
    pairs
      .map(([k, v]) => `${`${k}:`.padEnd(maxKey + 2)}${cellString(v)}`)
      .join("\n") + "\n"
  );
}

export function renderOutput(
  stdout: (chunk: string) => void,
  data: unknown,
  asJSON: boolean,
  humanFormatter?: (data: unknown) => string,
): void {
  if (asJSON) {
    stdout(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  if (humanFormatter) {
    stdout(humanFormatter(data));
    return;
  }
  if (typeof data === "string") {
    stdout(data.endsWith("\n") ? data : `${data}\n`);
    return;
  }
  if (Array.isArray(data)) {
    if (data.length === 0) {
      stdout("(none)\n");
      return;
    }
    const first = data[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const keys = Object.keys(first as Record<string, unknown>).slice(0, 8);
      stdout(
        formatTable(
          data as Record<string, unknown>[],
          keys.map((k) => ({ header: k.toUpperCase(), key: k })),
        ),
      );
      return;
    }
  }
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>;
    const pairs: [string, unknown][] = Object.entries(rec).map(([k, v]) => [k, v]);
    stdout(formatKeyValues(pairs));
    return;
  }
  stdout(`${String(data)}\n`);
}
