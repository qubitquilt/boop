"use client";

import { useCallback, useEffect, useState, use } from "react";
import { TimeRangePicker } from "@boop/ui";
import type { TenantAuditResponse } from "@boop/api-client/tenant";
import type { components } from "@boop/api-client/types.gen";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";

/**
 * BOOP-284c / D6: the tenant-scoped audit log. Filters:
 * actor, action, target, time range (TimeRangePicker).
 * Row click opens the full-event modal; export writes the
 * filtered page as CSV (the BOOP-279 toCsv util).
 */

type AuditEvent = components["schemas"]["LegacyAuditEvent"];

// CSV export for the filtered page (the BOOP-279 toCsv util
// is CostRow-typed; the audit shape gets the same Blob
// download with its own header row).
function auditToCsv(events: AuditEvent[]): string {
  const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const header = "id,occurred_at,action,actor,target_id,details";
  const body = events
    .map((ev) => [String(ev.ID), ev.OccurredAt, ev.Action, ev.Actor, ev.TargetID, ev.Details ?? ""].map(esc).join(","))
    .join("\n");
  return `${header}\n${body}`;
}

function downloadAuditCsv(events: AuditEvent[], filename: string): void {
  const blob = new Blob([auditToCsv(events)], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

const page: React.CSSProperties = { padding: "1rem", display: "flex", flexDirection: "column", gap: "1rem" };
const filterBar: React.CSSProperties = { display: "flex", gap: "0.75rem", flexWrap: "wrap", alignItems: "center" };
const input: React.CSSProperties = {
  padding: "0.35rem 0.5rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
};
const table: React.CSSProperties = { width: "100%", borderCollapse: "collapse", fontSize: "0.85rem" };
const th: React.CSSProperties = { textAlign: "left", borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const td: React.CSSProperties = { borderBottom: "1px solid var(--boop-color-border)", padding: "0.4rem 0.5rem" };
const button: React.CSSProperties = {
  padding: "0.3rem 0.6rem",
  border: "1px solid var(--boop-color-border)",
  borderRadius: "var(--boop-radius-sm, 4px)",
  background: "var(--boop-color-bg, #fff)",
  color: "var(--boop-color-fg)",
  cursor: "pointer",
};
const muted: React.CSSProperties = { color: "var(--boop-color-fg-muted, #666)" };
const overlay: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  background: "rgba(0,0,0,0.4)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
};
const modal: React.CSSProperties = {
  background: "var(--boop-color-bg, #fff)",
  borderRadius: "var(--boop-radius-md, 8px)",
  padding: "1.25rem",
  minWidth: 420,
  maxWidth: 640,
  display: "flex",
  flexDirection: "column",
  gap: "0.5rem",
  maxHeight: "70vh",
  overflow: "auto",
};

export default function TenantAuditPage(props: { params: Promise<{ slug: string }> }) {
  const params = use(props.params);
  const slug = decodeURIComponent(params.slug);
  const [actor, setActor] = useState("");
  const [action, setAction] = useState("");
  const [targetID, setTargetID] = useState("");
  const [range, setRange] = useState<{ from: string; to: string }>({ from: "", to: "" });
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<AuditEvent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(
    async (nextCursor: string | null, append: boolean) => {
      setLoading(true);
      setError(null);
      try {
        const q = new URLSearchParams();
        if (actor) q.set("actor", actor);
        if (action) q.set("action", action);
        if (targetID) q.set("target_id", targetID);
        if (range.from) q.set("from", new Date(range.from).toISOString());
        if (range.to) q.set("to", new Date(range.to).toISOString());
        q.set("limit", "50");
        if (nextCursor) q.set("cursor", nextCursor);
        const body = (await tenantApi().tenantAudit(slug, q.toString())) as TenantAuditResponse;
        setEvents((prev) => (append ? [...prev, ...(body.events ?? [])] : body.events ?? []));
        setCursor(body.next_cursor ?? null);
      } catch (e) {
        setError(e instanceof BoopApiError ? `load failed (${e.status})` : String(e));
      } finally {
        setLoading(false);
      }
    },
    [slug, actor, action, targetID, range],
  );

  useEffect(() => {
    const t = setTimeout(() => void load(null, false), 150);
    return () => clearTimeout(t);
  }, [load]);

  function exportCsv() {
    downloadAuditCsv(events, `boop-${slug}-audit.csv`);
  }

  return (
    <div style={page}>
      <div style={{ display: "flex", gap: "1rem", alignItems: "baseline", flexWrap: "wrap" }}>
        <h1 style={{ fontSize: "1.2rem", margin: 0 }}>Audit log</h1>
        <span style={muted}>{slug}</span>
        <button style={{ ...button, marginLeft: "auto" }} onClick={exportCsv}>
          Export CSV
        </button>
      </div>

      <div style={filterBar}>
        <input style={input} placeholder="actor (contains)" value={actor} onChange={(e) => setActor(e.target.value)} />
        <input style={input} placeholder="action (exact, e.g. repo.add)" value={action} onChange={(e) => setAction(e.target.value)} />
        <input style={input} placeholder="target id" value={targetID} onChange={(e) => setTargetID(e.target.value)} />
        <TimeRangePicker value={range} onChange={setRange} />
      </div>

      {error ? <p role="alert">{error}</p> : null}

      <table style={table}>
        <thead>
          <tr>
            <th style={th}>When</th>
            <th style={th}>Action</th>
            <th style={th}>Actor</th>
            <th style={th}>Target</th>
          </tr>
        </thead>
        <tbody>
          {events.map((ev, i) => (
            <tr key={`${ev.ID}-${i}`} style={{ cursor: "pointer" }} onClick={() => setSelected(ev)}>
              <td style={td}>{fmtDateTime(ev.OccurredAt)}</td>
              <td style={td}>
                <code>{ev.Action}</code>
              </td>
              <td style={td}>{ev.Actor}</td>
              <td style={td}>{ev.TargetID || <span style={muted}>—</span>}</td>
            </tr>
          ))}
          {events.length === 0 && !loading ? (
            <tr>
              <td style={td} colSpan={4}>
                No audit rows match the filters.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>

      <div>
        <button style={button} disabled={!cursor || loading} onClick={() => void load(cursor, true)}>
          {loading ? "Loading…" : cursor ? "Load more" : "End of log"}
        </button>
      </div>

      {selected ? (
        <div style={overlay} onClick={() => setSelected(null)} role="presentation">
          <div style={modal} role="dialog" aria-label="Audit event detail" onClick={(e) => e.stopPropagation()}>
            <strong>
              <code>{selected.Action}</code>
            </strong>
            <div>
              <span style={muted}>When:</span> {new Date(selected.OccurredAt).toLocaleString()}
            </div>
            <div>
              <span style={muted}>Actor:</span> {selected.Actor}
            </div>
            <div>
              <span style={muted}>Target:</span> {selected.TargetID || "—"}
            </div>
            <pre
              style={{
                whiteSpace: "pre-wrap",
                fontSize: "0.78rem",
                background: "var(--boop-color-bg, #fafafa)",
                border: "1px solid var(--boop-color-border)",
                borderRadius: 4,
                padding: "0.5rem",
              }}
            >
              {selected.Details || "{}"}
            </pre>
            <button style={button} onClick={() => setSelected(null)}>
              Close
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
