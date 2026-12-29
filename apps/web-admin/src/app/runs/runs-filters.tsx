"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TimeRangePicker,
  ToggleGroup,
  ToggleGroupItem,
} from "@boop/ui";
import { RUN_STATUS_LABELS } from "@boop/ui";
import type { AdminTenantEntry } from "@boop/api-client/admin";

// The /runs filter bar. Everything rides the URL query string
// (the audit-page precedent): the pills and the range picker
// push a new URL directly, the free-text fields submit as a
// GET form. A filtered view is a shareable link.

// Derived from the badge's operator map. The old hand-rolled list said
// "Succeeded" where the badge says "Completed" and omitted canceled;
// one source closes both drifts and adds queued and parked.
const STATUS_PILLS: { key: string; label: string }[] = [
  { key: "", label: "All" },
  ...(Object.keys(RUN_STATUS_LABELS) as (keyof typeof RUN_STATUS_LABELS)[]).map(
    (key) => ({ key, label: RUN_STATUS_LABELS[key] }),
  ),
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
  const [tenant, setTenant] = useState(props.tenant || "all");

  useEffect(() => {
    setTenant(props.tenant || "all");
  }, [props.tenant]);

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
        {/* One status at a time: a ToggleGroup, a named radio group
            with arrow-key movement. The URL's empty status means "All",
            and that is the "all" item because group values cannot be empty. */}
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={props.status || "all"}
          onValueChange={(value) => {
            // Pressing the selected radio again should not clear the filter.
            if (value) push({ status: value === "all" ? "" : value });
          }}
          aria-label="Run status"
        >
          {STATUS_PILLS.map((p) => {
            const item = p.key || "all";
            return (
              <ToggleGroupItem key={item} value={item} data-testid={`runs-status-${item}`}>
                {p.label}
              </ToggleGroupItem>
            );
          })}
        </ToggleGroup>

        <div className="flex flex-wrap items-center gap-2">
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
        <div className="flex w-full flex-col gap-1 sm:w-auto sm:min-w-40">
          <span id="runs-tenant-label" className={caption}>Tenant</span>
          <Select value={tenant} onValueChange={setTenant}>
            <SelectTrigger id="runs-tenant-filter" aria-labelledby="runs-tenant-label" size="sm" className="w-full">
              <SelectValue placeholder="All tenants" />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                <SelectItem value="all">All tenants</SelectItem>
                {props.tenants.map((t) => (
                  <SelectItem key={t.id} value={t.id}>{labelFor(t)}</SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          {tenant !== "all" ? <input type="hidden" name="tenant" value={tenant} /> : null}
        </div>
        <label className="flex w-full flex-col gap-1 sm:w-auto sm:min-w-40">
          <span className={caption}>Owner</span>
          <Input name="owner" defaultValue={props.owner} placeholder="acme" />
        </label>
        <label className="flex w-full flex-col gap-1 sm:w-auto sm:min-w-40">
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
