"use client";

import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { Tabs } from "@boop/ui";

// Client-side tabs nav for the run detail page. The active
// key is derived from the URL's ?tab= param so the tabs stay
// in sync with deep links / refreshes.

const TABS = [
  { key: "summary", label: "Summary" },
  { key: "stages", label: "Timeline" },
  { key: "findings", label: "Findings" },
  { key: "telemetry", label: "Telemetry" },
  { key: "feedback", label: "Feedback" },
  { key: "history", label: "History" },
] as const;

export function RunTabsNav() {
  const router = useRouter();
  const pathname = usePathname() ?? "";
  const params = useSearchParams();
  const active = TABS.find((tab) => tab.key === params.get("tab"))?.key ?? "summary";
  return (
    <Tabs
      tabs={TABS.map((t) => ({ key: t.key, label: t.label }))}
      activeKey={active}
      onChange={(k) => {
        const next = new URLSearchParams(params.toString());
        next.set("tab", k);
        router.push(`${pathname}?${next.toString()}`);
      }}
    />
  );
}
