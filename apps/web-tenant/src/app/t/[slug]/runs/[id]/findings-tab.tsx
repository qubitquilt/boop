import type { TenantFinding, TenantRun } from "@boop/api-client/src/tenant";

/**
 * BOOP-281b: the findings tab. One row per finding — lens,
 * severity, path:line, rationale, posted/rejected state.
 * Posted rows link to the inline GitHub comment when the
 * comment anchor is derivable (posted_comment_id); the
 * store does not keep per-inline anchors, so the link goes
 * to the comment, not the diff line.
 */

const table: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" };
const th: React.CSSProperties = { textAlign: "left", borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const td: React.CSSProperties = { borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem", verticalAlign: "top" };
const badge = (posted: boolean): React.CSSProperties => ({
  display: "inline-block",
  padding: "0.05rem 0.4rem",
  borderRadius: "var(--boop-radius-sm, 3px)",
  fontSize: "0.72rem",
  fontWeight: 600,
  background: posted ? "var(--boop-status-succeeded-bg, #e2f5e9)" : "var(--boop-status-neutral-bg, #eee)",
  color: posted ? "var(--boop-status-succeeded-fg, #1a6b3c)" : "var(--boop-status-neutral-fg, #444)",
});
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)" };

export function FindingsTab({ run, findings }: { run: TenantRun; findings: TenantFinding[] }) {
  if (findings.length === 0) {
    return <p style={muted}>This run recorded no findings.</p>;
  }
  const threadBase = `https://github.com/${run.owner}/${run.repo}/pull/${run.pr_number}`;
  return (
    <table style={table}>
      <thead>
        <tr>
          <th style={th}>Lens</th>
          <th style={th}>Severity</th>
          <th style={th}>Location</th>
          <th style={th}>Finding</th>
          <th style={th}>State</th>
        </tr>
      </thead>
      <tbody>
        {findings.map((f) => (
          <tr key={f.pk}>
            <td style={td}>{f.lens || "—"}</td>
            <td style={td}>{f.severity}</td>
            <td style={td}>
              {f.path ? (
                <code>
                  {f.path}
                  {f.line != null ? `:${f.line}` : ""}
                </code>
              ) : (
                <span style={muted}>—</span>
              )}
            </td>
            <td style={td}>
              <strong>{f.headline}</strong>
              <div>{f.rationale}</div>
            </td>
            <td style={td}>
              {f.posted ? (
                <>
                  <span style={badge(true)}>posted</span>{" "}
                  {f.posted_comment_id ? (
                    <a href={`${threadBase}#issuecomment-${f.posted_comment_id}`} target="_blank" rel="noreferrer">
                      view on GitHub
                    </a>
                  ) : (
                    <a href={threadBase} target="_blank" rel="noreferrer">
                      PR thread
                    </a>
                  )}
                </>
              ) : (
                <>
                  <span style={badge(false)}>not posted</span>
                  {f.rejected_reason ? <div style={muted}>{f.rejected_reason}</div> : null}
                </>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
