"use client";

import { useRouter } from "next/navigation";
import { Button, Input, TimeRangePicker } from "@boop/ui";
import { cn } from "@boop/ui/lib/utils";
import type { AdminTenantEntry } from "@boop/api-client/admin";

// The /runs filter bar. Everything rides the URL query string
// (the audit-page precedent): the pills and the range picker
// push a new URL directly, the free-text fields submit as a
// GET form. A filtered view is a shareable link.

const STATUS_PILLS: { key: string; label: string }[] = [
  { key: "", label: "All" },
  { key: "running", label: "Running" },
  { key: "pending", label: "Pending" },
  { key: "succeeded", label: "Succeeded" },
  { key: "failed", label: "Failed" },
];

export type RunsFiltersProps = {
  status: string;
  tenant: string;
  owner: string;
  repo: string;
  from: string;
  to: string;
  tenants: AdminTenantEntry[];
};

function labelFor(t: AdminTenantEntry): string {
  return t.display_name || t.id;
}

export function RunsFilters(props: RunsFiltersProps) {
  const router = useRouter();

  function push(patch: Record<string, string>) {
    const qs = new URLSearchParams();
    const merged: Record<string, string> = {
      status: props.status,
      tenant: props.tenant,
      owner: props.owner,
      repo: props.repo,
      from: props.from,
      to: props.to,
      ...patch,
    };
    for (const [k, v] of Object.entries(merged)) {
      if (v) qs.set(k, v);
    }
    const s = qs.toString();
    router.push(s ? `/runs?${s}` : "/runs");
  }

  const caption =
    "text-[length:var(--boop-font-size-2xs)] font-bold uppercase tracking-wider text-primary";

  return (
    <div
      className="flex flex-col gap-4"
      data-testid="runs-filters"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {STATUS_PILLS.map((p) => {
            const active = props.status === p.key;
            return (
              <button
                key={p.key}
                type="button"
                onClick={() => push({ status: p.key })}
                data-testid={`runs-status-${p.key || "all"}`}
                className={cn(
                  "cursor-pointer rounded-full px-3 py-1 text-[length:var(--boop-font-size-xs)] font-bold transition-colors",
                  active
                    ? "bg-primary text-primary-foreground shadow-md shadow-primary/30"
                    : "border border-border bg-card text-muted-foreground hover:bg-accent hover:text-accent-foreground",
                )}
              >
                {p.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          <span className={caption}>Window</span>
          <TimeRangePicker
            value={{ from: props.from, to: props.to }}
            onChange={(range) => push({ from: range.from, to: range.to })}
          />
        </div>
      </div>

      <form
        method="GET"
        action="/runs"
        className="flex flex-wrap items-end gap-3"
      >
        {props.status ? <input type="hidden" name="status" value={props.status} /> : null}
        {props.from ? <input type="hidden" name="from" value={props.from} /> : null}
        {props.to ? <input type="hidden" name="to" value={props.to} /> : null}
        <label className="flex min-w-40 flex-col gap-1">
          <span className={caption}>Tenant</span>
          <select
            name="tenant"
            defaultValue={props.tenant}
            className="h-8 w-full rounded-xl border border-input bg-background px-3 py-2 text-[length:var(--boop-font-size-xs)] font-code text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
          >
            <option value="">All tenants</option>
            {props.tenants.map((t) => (
              <option key={t.id} value={t.id}>
                {labelFor(t)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-40 flex-col gap-1">
          <span className={caption}>Owner</span>
          <Input name="owner" defaultValue={props.owner} placeholder="acme" />
        </label>
        <label className="flex min-w-40 flex-col gap-1">
          <span className={caption}>Repo / PR #</span>
          <Input name="repo" defaultValue={props.repo} placeholder="boop or #650" />
        </label>
        <Button type="submit" variant="primary">
          Filter
        </Button>
        <Button
          type="button"
          variant="ghost"
          onClick={() => router.push("/runs")}
        >
          Reset filters
        </Button>
      </form>
    </div>
  );
}
