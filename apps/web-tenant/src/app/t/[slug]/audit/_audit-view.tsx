"use client";

import { useState } from "react";
import {
  Alert,
  AlertDescription,
  Button,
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
import { auditToCsv, type AuditEvent } from "@/lib/audit-csv";
import { tenantApi } from "@/lib/client-api";
import { LocalTime } from "@/app/_components/local-time";
import { SortableFeedList } from "@/app/_components/sortable-feed-list";
import { tenantActionError } from "@/lib/action-error";
import { useCursorFeed } from "@/lib/use-cursor-feed";

type AuditQuery = {
  actor: string;
  action: string;
  targetID: string;
  range: { from: string; to: string };
};

const initialQuery: AuditQuery = {
  actor: "",
  action: "",
  targetID: "",
  range: { from: "", to: "" },
};

function auditQueryKey({ actor, action, targetID, range }: AuditQuery): string {
  const query = new URLSearchParams();
  if (actor) query.set("actor", actor);
  if (action) query.set("action", action);
  if (targetID) query.set("target_id", targetID);
  if (range.from) query.set("from", new Date(range.from).toISOString());
  if (range.to) query.set("to", new Date(range.to).toISOString());
  return query.toString();
}

/** downloadAuditCsv writes the filtered rows to a file in the browser. */
function downloadAuditCsv(events: AuditEvent[], filename: string): void {
  const blob = new Blob([auditToCsv(events)], { type: "text/csv" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

/**
 * The audit log's client view: the filter toolbar, the event table,
 * the full-event dialog, the CSV export, and cursor pagination.
 * BOOP-479: the first page arrives rendered by the server page with
 * the default filters, so this component mounts with rows on screen;
 * it fetches only when a filter changes (debounced) or the reader
 * pages forward.
 */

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
  const [selected, setSelected] = useState<AuditEvent | null>(null);

  const {
    query,
    setQuery,
    clear,
    items: events,
    cursor,
    error,
    loading,
    reload,
    loadMore,
  } = useCursorFeed<AuditEvent, AuditQuery>({
    initialItems: initialEvents,
    initialCursor,
    initialError,
    initialQuery,
    identity: slug,
    queryToKey: auditQueryKey,
    fetchPage: async (filters, nextCursor) => {
      const q = new URLSearchParams(auditQueryKey(filters));
      q.set("limit", "50");
      if (nextCursor) q.set("cursor", nextCursor);
      const body = (await tenantApi().tenantAudit(slug, q.toString())) as TenantAuditResponse;
      return { items: body.events ?? [], nextCursor: body.next_cursor ?? null };
    },
    errorFor: (e) => tenantActionError(e, "load audit events"),
  });

  const { actor, action, targetID, range } = query;
  const hasFilters = Boolean(actor || action || targetID || range.from || range.to);

  return (
    <PageContainer gap="gap-4">
      <Surface
        header={<SurfaceHeaderTitle title="Filter events" subtitle="Narrow the tenant activity history" />}
        actions={
          hasFilters ? (
            <Button variant="ghost" size="sm" onClick={clear}>
              Clear filters
            </Button>
          ) : undefined
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <Input
            placeholder="actor (contains)"
            value={actor}
            onChange={(e) => {
              const actor = e.target.value;
              setQuery((prev) => ({ ...prev, actor }));
            }}
            aria-label="Filter by actor (contains)"
            className="w-full sm:w-[200px]"
          />
          <Input
            placeholder="action (exact, e.g. repo.add)"
            value={action}
            onChange={(e) => {
              const action = e.target.value;
              setQuery((prev) => ({ ...prev, action }));
            }}
            aria-label="Filter by action (exact)"
            title="Exact match, e.g. repo.add"
            className="w-full sm:w-[240px]"
          />
          <Input
            placeholder="target id"
            value={targetID}
            onChange={(e) => {
              const targetID = e.target.value;
              setQuery((prev) => ({ ...prev, targetID }));
            }}
            aria-label="Filter by target id"
            className="w-full sm:w-[200px]"
          />
          <div className="sm:ml-auto">
            <TimeRangePicker value={range} onChange={(range) => setQuery((prev) => ({ ...prev, range }))} />
          </div>
        </div>
      </Surface>

      {error ? (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {error}
            <Button variant="secondary" size="sm" onClick={reload}>
              Try again
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Events"
            subtitle={loading && events.length === 0 ? "Loading…" : `${events.length} ${cursor ? "+ more" : "total"}`}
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
          <SortableFeedList
            columns={[
              {
                key: "when",
                header: "When",
                value: (ev) => ev.OccurredAt,
                render: (ev) => <LocalTime iso={ev.OccurredAt} />,
              },
              {
                key: "action",
                header: "Action",
                value: (ev) => ev.Action,
                render: (ev) => <code className="font-mono text-foreground">{ev.Action}</code>,
              },
              { key: "actor", header: "Actor", value: (ev) => ev.Actor },
              {
                key: "target",
                header: "Target",
                value: (ev) => ev.TargetID,
                render: (ev) => ev.TargetID || <span className="text-muted-foreground">-</span>,
              },
            ]}
            titleKey="action"
            rows={events}
            rowKey={(ev) => String(ev.ID)}
            defaultSortKey="when"
            pageSize={50}
            onRowClick={(ev) => setSelected(ev)}
            onExportCsv={(rows) => downloadAuditCsv(rows, `boop-${slug}-audit.csv`)}
            emptyLabel="No audit rows match the filters."
            csvFilename={`boop-${slug}-audit.csv`}
          />
        )}
      </Surface>

      <div className="flex justify-end">
        {cursor ? (
          <Button disabled={loading} onClick={loadMore}>
            {loading ? "Loading…" : "Load more"}
          </Button>
        ) : events.length > 0 ? (
          <p className="text-sm text-muted-foreground">End of log</p>
        ) : null}
      </div>

      <Dialog open={selected !== null} onOpenChange={(open) => !open && setSelected(null)}>
        <DialogContent aria-label="Audit event detail">
          <DialogHeader>
            <DialogTitle className="font-mono text-sm">{selected?.Action}</DialogTitle>
            <DialogDescription>The full event record, as stored in the tenant audit log.</DialogDescription>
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
