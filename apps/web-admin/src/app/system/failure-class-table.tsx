import type { components } from "@boop/api-client/admin";

// BOOP-392: the failure-class breakdown table, shared by the
// /system page and the /metrics/errors deep dive.

type FailureClass = components["schemas"]["SystemHealthFailureClass"];

export function FailureClassTable({ rows }: { rows: FailureClass[] }) {
  const total = rows.reduce((sum, r) => sum + r.count, 0);
  if (total === 0) {
    return (
      <p style={{ color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-sm)", margin: 0 }}>
        No failed runs in the last 30 days.
      </p>
    );
  }
  return (
    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--boop-font-size-sm)" }}>
      <thead>
        <tr style={{ textAlign: "left", color: "var(--boop-fg-muted)", fontSize: "var(--boop-font-size-2xs)", textTransform: "uppercase", letterSpacing: "0.06em" }}>
          <th style={{ padding: "6px 8px" }}>Failure class</th>
          <th style={{ padding: "6px 8px", textAlign: "right" }}>Count</th>
          <th style={{ padding: "6px 8px", textAlign: "right" }}>Share</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.failure_class || "(unclassified)"} style={{ borderTop: "1px solid var(--boop-border)" }}>
            <td style={{ padding: "6px 8px", fontWeight: 550 }}>{r.failure_class || "(unclassified)"}</td>
            <td style={{ padding: "6px 8px", textAlign: "right" }}>{r.count}</td>
            <td style={{ padding: "6px 8px", textAlign: "right" }}>{Math.round((r.count / total) * 100)}%</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
