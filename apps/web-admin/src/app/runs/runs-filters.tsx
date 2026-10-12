"use client";

import { useRouter } from "next/navigation";
import type { CSSProperties } from "react";
import { Button, Input, TimeRangePicker } from "@boop/ui";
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

  const labelStyle: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    gap: 4,
    minWidth: 160,
  };
  const captionStyle: CSSProperties = {
    fontSize: "var(--boop-font-size-2xs)",
    color: "var(--boop-fg-muted)",
    textTransform: "uppercase",
    letterSpacing: "0.06em",
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--boop-spacing-md)",
      }}
      data-testid="runs-filters"
    >
      <div style={{ display: "flex", gap: "var(--boop-spacing-sm)", flexWrap: "wrap" }}>
        {STATUS_PILLS.map((p) => (
          <button
            key={p.key}
            type="button"
            onClick={() => push({ status: p.key })}
            data-testid={`runs-status-${p.key || "all"}`}
            style={{
              padding: "4px 12px",
              borderRadius: "var(--boop-radius-pill)",
              border: `1px solid ${props.status === p.key ? "var(--boop-accent)" : "var(--boop-border)"}`,
              background: props.status === p.key ? "var(--boop-accent-soft)" : "var(--boop-surface)",
              color: props.status === p.key ? "var(--boop-accent-on-soft)" : "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-xs)",
              fontWeight: 500,
              cursor: "pointer",
            }}
          >
            {p.label}
          </button>
        ))}
      </div>
      <form
        method="GET"
        action="/runs"
        style={{
          display: "flex",
          gap: "var(--boop-spacing-md)",
          flexWrap: "wrap",
          alignItems: "flex-end",
        }}
      >
        {props.status ? <input type="hidden" name="status" value={props.status} /> : null}
        {props.from ? <input type="hidden" name="from" value={props.from} /> : null}
        {props.to ? <input type="hidden" name="to" value={props.to} /> : null}
        <label style={labelStyle}>
          <span style={captionStyle}>Tenant</span>
          <select
            name="tenant"
            defaultValue={props.tenant}
            style={{
              padding: "6px 10px",
              borderRadius: "var(--boop-radius-sm)",
              border: "1px solid var(--boop-border)",
              background: "var(--boop-surface)",
              color: "var(--boop-fg)",
              fontSize: "var(--boop-font-size-sm)",
            }}
          >
            <option value="">All tenants</option>
            {props.tenants.map((t) => (
              <option key={t.id} value={t.id}>
                {labelFor(t)}
              </option>
            ))}
          </select>
        </label>
        <label style={labelStyle}>
          <span style={captionStyle}>Owner</span>
          <Input name="owner" defaultValue={props.owner} placeholder="acme" />
        </label>
        <label style={labelStyle}>
          <span style={captionStyle}>Repo</span>
          <Input name="repo" defaultValue={props.repo} placeholder="boop" />
        </label>
        <Button type="submit" variant="primary">
          Filter
        </Button>
      </form>
      <div>
        <span style={captionStyle}>Window</span>
        <div style={{ marginTop: 4 }}>
          <TimeRangePicker
            value={{ from: props.from, to: props.to }}
            onChange={(range) => push({ from: range.from, to: range.to })}
          />
        </div>
      </div>
    </div>
  );
}
