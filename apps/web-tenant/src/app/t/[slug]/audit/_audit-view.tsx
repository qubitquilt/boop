"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  AlertDescription,
  Button,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  PageContainer,
  Skeleton,
  Surface,
  SurfaceHeaderTitle,
  TimeRangePicker,
} from "@boop/ui";
import type { TenantAuditResponse } from "@boop/api-client/tenant";
import type { components } from "@boop/api-client/types.gen";
import { fmtDateTime, tenantActionError, tenantApi } from "@/lib/client-api";

/**
 * The audit log's client view: the filter toolbar, the event table,
 * the full-event dialog, the CSV export, and cursor pagination.
 * BOOP-479: the first page arrives rendered by the server page with
 * the default filters, so this component mounts with rows on screen;
 * it fetches only when a filter changes (debounced) or the reader
 * pages forward.
 */

type AuditEvent = components["schemas"]["LegacyAuditEvent"];

function auditToCsv(events: AuditEvent[]): string {
  const esc = (v: string) =>
    /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
  const header = "id,occurred_at,action,actor,target_id,details";
  const body = events
    .map((ev) =>
      [
        String(ev.ID),
        ev.OccurredAt,
        ev.Action,
        ev.Actor,
        ev.TargetID,
        ev.Details ?? "",
      ]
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

export function AuditView({
  slug,
  initialEvents,
  initialCursor,
  initialError,
}: {
  slug: string;
  initialEvents: AuditEvent[];
  initialCursor: string | null;
  initialError: string | null;
}) {
  const [actor, setActor] = useState("");
  const [action, setAction] = useState("");
  const [targetID, setTargetID] = useState("");
  const [range, setRange] = useState<{ from: string; to: string }>({
    from: "",
    to: "",
  });
  const [events, setEvents] = useState<AuditEvent[]>(initialEvents);
  const [cursor, setCursor] = useState(initialCursor);
  const [selected, setSelected] = useState<AuditEvent | null>(null);
  const [error, setError] = useState<string | null>(initialError);
  const [loading, setLoading] = useState(false);
  const mountedRef = useRef(false);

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
          append ? [...prev, ...(body.events ?? [])] : (body.events ?? []),
        );
        setCursor(body.next_cursor ?? null);
      } catch (e) {
        setError(tenantActionError(e, "load audit events"));
      } finally {
        setLoading(false);
      }
    },
    [slug, actor, action, targetID, range],
  );

  useEffect(() => {
    // The server page already rendered the default-filter first page,
    // so the mount run is skipped; every later filter change still
    // refetches through the same 150ms debounce the all-client page
    // used, minus the redundant first fetch.
    if (!mountedRef.current) {
      mountedRef.current = true;
      return;
    }
    const t = setTimeout(() => void load(null, false), 150);
    return () => clearTimeout(t);
  }, [load]);

  const hasFilters = Boolean(
    actor || action || targetID || range.from || range.to,
  );

  function clearFilters() {
    setActor("");
    setAction("");
    setTargetID("");
    setRange({ from: "", to: "" });
  }

  return (
    <PageContainer gap="gap-4">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Filter events"
            subtitle="Narrow the tenant activity history"
          />
        }
        actions={
          hasFilters ? (
            <Button variant="ghost" size="sm" onClick={clearFilters}>
              Clear filters
            </Button>
          ) : undefined
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <Input
            placeholder="actor (contains)"
            value={actor}
            onChange={(e) => setActor(e.target.value)}
            aria-label="Filter by actor (contains)"
            className="w-full sm:w-[200px]"
          />
          <Input
            placeholder="action (exact, e.g. repo.add)"
            value={action}
            onChange={(e) => setAction(e.target.value)}
            aria-label="Filter by action (exact)"
            title="Exact match, e.g. repo.add"
            className="w-full sm:w-[240px]"
          />
          <Input
            placeholder="target id"
            value={targetID}
            onChange={(e) => setTargetID(e.target.value)}
            aria-label="Filter by target id"
            className="w-full sm:w-[200px]"
          />
          <div className="sm:ml-auto">
            <TimeRangePicker value={range} onChange={setRange} />
          </div>
        </div>
      </Surface>

      {error ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {error}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void load(null, false)}
            >
              Try again
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Events"
            subtitle={
              loading && events.length === 0
                ? "Loading…"
                : `${events.length} ${cursor ? "+ more" : "total"}`
            }
          />
        }
      >
        {loading && events.length === 0 ? (
          <div className="flex flex-col gap-2" aria-busy>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-10 w-full" />
            ))}
          </div>
        ) : (
          <DataTable
            columns={[
              {
                key: "when",
                header: "When",
                value: (ev) => ev.OccurredAt,
                render: (ev) => (
                  <span className="whitespace-nowrap">
                    {fmtDateTime(ev.OccurredAt)}
                  </span>
                ),
              },
              {
                key: "action",
                header: "Action",
                render: (ev) => (
                  <code className="font-mono text-foreground">{ev.Action}</code>
                ),
              },
              { key: "actor", header: "Actor", render: (ev) => ev.Actor },
              {
                key: "target",
                header: "Target",
                render: (ev) =>
                  ev.TargetID || (
                    <span className="text-muted-foreground">-</span>
                  ),
              },
            ]}
            rows={events}
            rowKey={(ev) => String(ev.ID)}
            pageSize={50}
            onRowClick={(ev) => setSelected(ev)}
            onExportCsv={(rows) =>
              downloadAuditCsv(rows, `boop-${slug}-audit.csv`)
            }
            emptyLabel="No audit rows match the filters."
            csvFilename={`boop-${slug}-audit.csv`}
          />
        )}
      </Surface>

      <div className="flex justify-end">
        {cursor ? (
          <Button disabled={loading} onClick={() => void load(cursor, true)}>
            {loading ? "Loading…" : "Load more"}
          </Button>
        ) : events.length > 0 ? (
          <p className="text-sm text-muted-foreground">End of log</p>
        ) : null}
      </div>

      <Dialog
        open={selected !== null}
        onOpenChange={(open) => !open && setSelected(null)}
      >
        <DialogContent aria-label="Audit event detail">
          <DialogHeader>
            <DialogTitle className="font-mono text-sm">
              {selected?.Action}
            </DialogTitle>
            <DialogDescription>
              The full event record, as stored in the tenant audit log.
            </DialogDescription>
          </DialogHeader>
          {selected ? (
            <div className="flex flex-col gap-2 text-sm text-muted-foreground">
              <div>
                <span className="text-muted-foreground">When: </span>
                {new Date(selected.OccurredAt).toLocaleString()}
              </div>
              <div>
                <span className="text-muted-foreground">Actor: </span>
                {selected.Actor}
              </div>
              <div>
                <span className="text-muted-foreground">Target: </span>
                {selected.TargetID || "-"}
              </div>
              <pre className="max-h-[50vh] overflow-auto rounded-md border bg-muted p-3 font-mono text-[length:var(--boop-font-size-2xs)] text-foreground">
                {selected.Details || "{}"}
              </pre>
            </div>
          ) : null}
          <div className="flex justify-end">
            <Button onClick={() => setSelected(null)}>Close</Button>
          </div>
        </DialogContent>
      </Dialog>
    </PageContainer>
  );
}
