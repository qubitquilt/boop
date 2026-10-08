import Link from "next/link";
import { KpiCard, Surface, SurfaceHeaderTitle, SpendingBar, Button } from "@boop/ui";

// Phase 10 (BOOP-277) home — route shells only. This page is
// reached when a platform admin lands on / with no preference.
// We keep the data honest: this is the platform admin home,
// not a tenant home. The "28-day" framing matches the spec's
// default time-range picker.

export default function Page() {
  return (
    <div
      style={{
        padding: "var(--boop-gutter)",
        maxWidth: 1080,
        margin: "0 auto",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          // wrap + gap: at phone width the action button cannot sit
          // beside the title block without squeezing the lead copy
          // into a two-word-per-line column. It drops below instead.
          flexWrap: "wrap",
          gap: "var(--boop-spacing-md)",
          marginBottom: "var(--boop-spacing-xl)",
        }}
      >
        <div style={{ minWidth: 0, flex: "1 1 240px" }}>
          <h1
            style={{
              margin: 0,
              color: "var(--boop-fg-strong)",
              fontSize: "var(--boop-font-size-2xl)",
              fontWeight: 570,
              letterSpacing: "-0.025em",
            }}
          >
            Welcome
          </h1>
          <p
            style={{
              color: "var(--boop-fg-muted)",
              fontSize: "var(--boop-font-size-sm)",
              marginTop: 5,
            }}
          >
            Platform overview. The detail pages live under Tenants.
          </p>
        </div>
        <Link href="/tenants" style={{ textDecoration: "none" }}>
          <Button variant="primary">Open tenants</Button>
        </Link>
      </div>

      <div
        style={{
          display: "grid",
          // auto-fit, not repeat(4, …): four KPI cards across a phone pane
          // means four ~60px slivers. minmax(min(100%, 220px), 1fr))
          // keeps each card readable and drops to 2x2 then 1-up.
          gridTemplateColumns:
            "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
          gap: 10,
          marginBottom: "var(--boop-spacing-xl)",
        }}
      >
        <KpiCard label="Tenants" value="—" />
        <KpiCard label="Reviews today" value="—" />
        <KpiCard label="Spend this month" value="—" />
        <KpiCard label="Active runners" value="—" />
      </div>

      <Surface
        header={
          <SurfaceHeaderTitle
            title="Boop platform"
            subtitle="Quick links into the surfaces you reach most"
          />
        }
        padding="var(--boop-spacing-lg)"
      >
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))",
            gap: "var(--boop-spacing-md)",
          }}
        >
          {[
            { href: "/tenants", title: "Tenants", detail: "List, drill in, configure." },
            { href: "/metrics", title: "Metrics", detail: "Runs, cost, errors." },
            { href: "/audit", title: "Audit", detail: "Platform event log." },
            { href: "/billing", title: "Billing", detail: "Spend per tenant." },
            { href: "/settings", title: "Settings", detail: "Admins, flags, personas." },
          ].map((link) => (
            <Link
              key={link.href}
              href={link.href}
              style={{
                textDecoration: "none",
                color: "inherit",
                border: "1px solid var(--boop-border)",
                borderRadius: "var(--boop-radius)",
                padding: "var(--boop-spacing-md)",
                background: "var(--boop-surface-2)",
              }}
            >
              <strong
                style={{
                  color: "var(--boop-fg)",
                  fontSize: "var(--boop-font-size-sm)",
                  fontWeight: 550,
                }}
              >
                {link.title}
              </strong>
              <p
                style={{
                  color: "var(--boop-fg-muted)",
                  fontSize: "var(--boop-font-size-2xs)",
                  margin: "4px 0 0",
                }}
              >
                {link.detail}
              </p>
            </Link>
          ))}
        </div>
      </Surface>

      <div style={{ marginTop: "var(--boop-spacing-xl)" }}>
        <Surface
          header={
            <SurfaceHeaderTitle
              title="Cluster health"
              subtitle="Receiver + runner rollout"
            />
          }
        >
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: "var(--boop-spacing-md)",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                color: "var(--boop-fg-soft)",
                fontSize: "var(--boop-font-size-xs)",
              }}
            >
              <span>Receiver</span>
              <span>Wiring lands in BOOP-287</span>
            </div>
            <SpendingBar value={0} color="var(--boop-fg-disabled)" />
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                color: "var(--boop-fg-soft)",
                fontSize: "var(--boop-font-size-xs)",
              }}
            >
              <span>Runner pool</span>
              <span>Wiring lands in BOOP-287</span>
            </div>
            <SpendingBar value={0} color="var(--boop-fg-disabled)" />
          </div>
        </Surface>
      </div>
    </div>
  );
}
