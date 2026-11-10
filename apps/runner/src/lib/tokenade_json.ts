// Shared JSON decoders for Tokenade CLI payloads.
//
// The CLI sometimes emits a progress banner before its JSON, and its
// optional fields are null rather than absent. These helpers make the
// difference between "the answer says none" and "the answer is not a
// valid answer" explicit at every call site.

/** Parse a CLI JSON payload, returning null for anything that is not one. */
export function parseJson(stdout: string | null): unknown {
  if (!stdout) return null;
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** A string array is valid only when every entry is a non-empty string. */
export function stringArrayStrict(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const entry of v) {
    if (typeof entry !== "string" || entry.length === 0) return null;
    out.push(entry);
  }
  return out;
}