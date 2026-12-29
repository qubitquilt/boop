import { Surface, SurfaceHeaderTitle, Button, Input } from "@boop/ui";
import type { PlatformAuditResponse } from "@boop/api-client/admin";
import { adminApi } from "../../lib/admin-api";
import { AuditTable } from "./audit-table";


// Static page title. The page renders as "Audit log" via the root
// layout's "%s · <app>" template.
export const metadata = { title: "Audit log" };

// BOOP-44: the platform audit page. Filters ride
// searchParams (a plain GET form → server rerender); the
// table + CSV export are the client DataTable.

export const dynamic = "force-dynamic";

export default async function AuditPage(
  props: {
    searchParams?: Promise<{ actor?: string; action?: string; target?: string }>;
  }
) {
  const searchParams = await props.searchParams;
  const sp = searchParams ?? {};
  const params = new URLSearchParams();
  if (sp.actor) params.set("actor", sp.actor);
  if (sp.action) params.set("action", sp.action);
  if (sp.target) params.set("target_id", sp.target);
  params.set("limit", "200");
  let data: PlatformAuditResponse | null = null;
  let error: string | null = null;
  try {
    data = await (await adminApi()).adminAudit(params.toString());
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-6 p-[var(--boop-gutter)]">
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Filters"
            subtitle="Filter the platform audit by actor, action, or target"
          />
        }
      >
        <form method="GET" className="flex flex-wrap items-end gap-4">
          <label className="flex w-full flex-col gap-1 sm:w-auto sm:min-w-[180px]">
            <span className="text-xs tracking-wider text-muted-foreground uppercase">
              Actor contains
            </span>
            <Input name="actor" defaultValue={sp.actor ?? ""} />
          </label>
          <label className="flex w-full flex-col gap-1 sm:w-auto sm:min-w-[180px]">
            <span className="text-xs tracking-wider text-muted-foreground uppercase">
              Action (exact)
            </span>
            <Input
              name="action"
              defaultValue={sp.action ?? ""}
              placeholder="flag.update"
            />
          </label>
          <label className="flex w-full flex-col gap-1 sm:w-auto sm:min-w-[180px]">
            <span className="text-xs tracking-wider text-muted-foreground uppercase">
              Target id
            </span>
            <Input name="target" defaultValue={sp.target ?? ""} />
          </label>
          <Button type="submit" variant="primary">
            Filter
          </Button>
        </form>
      </Surface>
      <Surface
        header={
          <SurfaceHeaderTitle
            title="Events"
            subtitle={error ? `Failed to load: ${error}` : `${data?.events.length ?? 0} events`}
          />
        }
      >
        <AuditTable events={data?.events ?? []} />
      </Surface>
    </div>
  );
}
