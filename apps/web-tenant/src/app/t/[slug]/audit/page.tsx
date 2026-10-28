"use client";

import { useCallback, useEffect, useState, use } from "react";
import { Bleed, Button, Input, PageContainer, Surface, SurfaceHeaderTitle, TimeRangePicker } from "@boop/ui";
import type { TenantAuditResponse } from "@boop/api-client/tenant";
import type { components } from "@boop/api-client/types.gen";
import { BoopApiError, fmtDateTime, tenantApi } from "@/lib/client-api";
import { decodeUrlSegment } from "@boop/ui/lib/url";


// BOOP-128: the grid declares its columns once; the header row
// and every row template share the same constant.
const AUDIT_GRID: string = "1.4fr 1.4fr 1fr 1fr";

/**
 * BOOP-41 / D6: the tenant-scoped audit log. Filters:
 * actor, action, target, time range (TimeRangePicker).
 * Row click opens the full-event modal; export writes the
 * filtered page as CSV.
 */

type AuditEvent = components["schemas"]["LegacyAuditEvent"];

function auditToCsv(events: AuditEvent[]): string {
  const esc = (v: string) =>
    /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  const header = "id,occurred_at,action,actor,target_id,details";
  const body = events
    .map((ev) =>
      [String(ev.ID), ev.OccurredAt, ev.Action, ev.Actor, ev.TargetID, ev.Details ?? ""]
        .map(esc)
        .join(","),
    )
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

export default function TenantAuditPage(props: {
  params: Promise<{ slug: string }>;
}) {
  const params = use(props.params);
  const slug = decodeUrlSegment(params.slug);
  const [actor, setActor] = useState("");
  const [action, setAction] = useState("");
  const [targetID, setTargetID] = useState("");
  const [range, setRange] = useState<{ from: string; to: string }>({
    from: "",
    to: "",
  });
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
        const body = (await tenantApi().tenantAudit(
          slug,
          q.toString(),
        )) as TenantAuditResponse;
        setEvents((prev) =>
          append ? [...prev, ...(body.events ?? [])] : body.events ?? [],
        );
        setCursor(body.next_cursor ?? null);
      } catch (e) {
        setError(
          e instanceof BoopApiError ? `load failed (${e.status})` : String(e),
        );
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
    <PageContainer gap="gap-4">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Audit log"
            subtitle={slug}
          />
        }
        actions={
          <Button onClick={exportCsv}>Export CSV</Button>
        }
      >
        <div
          style={{
            display: "flex",
            gap: "var(--boop-spacing-md)",
            flexWrap: "wrap",
            alignItems: "center",
          }}
        >
          <Input
            placeholder="actor (contains)"
            value={actor}
            onChange={(e) => setActor(e.target.value)}
            aria-label="Filter by actor (contains)"
            style={{ width: 200 }}
          />
          <Input
            placeholder="action (exact, e.g. repo.add)"
            value={action}
            onChange={(e) => setAction(e.target.value)}
            aria-label="Filter by action (exact)"
            style={{ width: 240 }}
          />
          <Input
            placeholder="target id"
            value={targetID}
            onChange={(e) => setTargetID(e.target.value)}
            aria-label="Filter by target id"
            style={{ width: 200 }}
          />
          <div style={{ marginLeft: "auto" }}>
            <TimeRangePicker value={range} onChange={setRange} />
          </div>
        </div>
      </Surface>

      {error ? (
        <p
          role="alert"
          style={{
            color: "var(--boop-blocking)",
            fontSize: "var(--boop-font-size-sm)",
          }}
        >
          {error}
        </p>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Events"
            subtitle={
              loading ? "Loading…" : `${events.length} ${cursor ? "+ more" : "total"}`
            }
          />
        }
      >
        {/* Header row + body rows share a fixed grid, so they scroll as
            one unit or the columns drift apart. */}
        <Bleed>
        <div data-boop-scroll-x style={{ minWidth: 0 }}>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: AUDIT_GRID,
              gap: "var(--boop-spacing-md)",
              padding: "10px var(--boop-surface-inset)",
              color: "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-2xs)",
              textTransform: "uppercase",
              letterSpacing: "0.06em",
              borderBottom: "1px solid var(--boop-border)",
            }}
          >
            <span>When</span>
            <span>Action</span>
            <span>Actor</span>
            <span>Target</span>
          </div>
          <div style={{ display: "flex", flexDirection: "column" }}>
          {events.map((ev, i) => (
            <button
              key={`${ev.ID}-${i}`}
              type="button"
              onClick={() => setSelected(ev)}
              style={{
                display: "grid",
                gridTemplateColumns: AUDIT_GRID,
                alignItems: "center",
                gap: "var(--boop-spacing-md)",
                padding: "10px var(--boop-surface-inset)",
                fontSize: "var(--boop-font-size-sm)",
                color: "var(--boop-fg-soft)",
                background: "transparent",
                border: 0,
                borderBottom: "1px solid var(--boop-border-soft)",
                cursor: "pointer",
                textAlign: "left",
                fontFamily: "inherit",
              }}
              onMouseEnter={(e) => {
                (e.currentTarget as HTMLElement).style.background =
                  "var(--boop-surface-hover)";
              }}
              onMouseLeave={(e) => {
                (e.currentTarget as HTMLElement).style.background = "transparent";
              }}
            >
              <span>{fmtDateTime(ev.OccurredAt)}</span>
              <span>
                <code
                  style={{
                    fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
                    color: "var(--boop-fg)",
                    fontSize: "var(--boop-font-size-2xs)",
                  }}
                >
                  {ev.Action}
                </code>
              </span>
              <span>{ev.Actor}</span>
              <span>{ev.TargetID || <span style={{ color: "var(--boop-fg-faint)" }}>—</span>}</span>
            </button>
          ))}
          {events.length === 0 && !loading ? (
            <div
              style={{
                padding: "var(--boop-spacing-xl)",
                color: "var(--boop-fg-faint)",
                fontSize: "var(--boop-font-size-sm)",
                textAlign: "center",
              }}
            >
              No audit rows match the filters.
            </div>
          ) : null}
          </div>
        </div>
        </Bleed>
      </Surface>

      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <Button
          disabled={!cursor || loading}
          onClick={() => void load(cursor, true)}
        >
          {loading ? "Loading…" : cursor ? "Load more" : "End of log"}
        </Button>
      </div>

      {selected ? (
        <div
          role="presentation"
          onClick={() => setSelected(null)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.4)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 50,
          }}
        >
          <div
            role="dialog"
            aria-label="Audit event detail"
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "var(--boop-surface)",
              border: "1px solid var(--boop-border)",
              borderRadius: "var(--boop-radius-md)",
              padding: "var(--boop-spacing-lg)",
              minWidth: 420,
              maxWidth: 640,
              display: "flex",
              flexDirection: "column",
              gap: "var(--boop-spacing-sm)",
              maxHeight: "70vh",
              overflow: "auto",
              boxShadow: "var(--boop-shadow-md)",
            }}
          >
            <strong style={{ color: "var(--boop-fg)" }}>
              <code
                style={{
                  fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
                }}
              >
                {selected.Action}
              </code>
            </strong>
            <div
              style={{
                color: "var(--boop-fg-soft)",
                fontSize: "var(--boop-font-size-sm)",
              }}
            >
              <span style={{ color: "var(--boop-fg-faint)" }}>When: </span>
              {new Date(selected.OccurredAt).toLocaleString()}
            </div>
            <div
              style={{
                color: "var(--boop-fg-soft)",
                fontSize: "var(--boop-font-size-sm)",
              }}
            >
              <span style={{ color: "var(--boop-fg-faint)" }}>Actor: </span>
              {selected.Actor}
            </div>
            <div
              style={{
                color: "var(--boop-fg-soft)",
                fontSize: "var(--boop-font-size-sm)",
              }}
            >
              <span style={{ color: "var(--boop-fg-faint)" }}>Target: </span>
              {selected.TargetID || "—"}
            </div>
            <pre
              style={{
                whiteSpace: "pre-wrap",
                fontSize: "var(--boop-font-size-2xs)",
                background: "var(--boop-surface-2)",
                border: "1px solid var(--boop-border)",
                borderRadius: "var(--boop-radius-sm)",
                padding: "var(--boop-spacing-sm)",
                color: "var(--boop-fg)",
                fontFamily: "var(--boop-font-mono, ui-monospace, monospace)",
                margin: 0,
              }}
            >
              {selected.Details || "{}"}
            </pre>
            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                marginTop: "var(--boop-spacing-sm)",
              }}
            >
              <Button onClick={() => setSelected(null)}>Close</Button>
            </div>
          </div>
        </div>
      ) : null}
    </PageContainer>
  );
}
