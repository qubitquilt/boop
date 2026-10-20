"use client";

import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { Tabs } from "@boop/ui";

// Client-side tabs nav for the run detail page. The active
// key is derived from the URL's ?tab= param so the tabs stay
// in sync with deep links / refreshes.

const TABS = [
  { key: "summary", label: "Summary" },
  // BOOP-375: the stage list, the same one the admin console draws.
  { key: "stages", label: "Stages" },
  { key: "findings", label: "Findings" },
  { key: "telemetry", label: "Telemetry" },
  { key: "artifacts", label: "Artifacts" },
  { key: "feedback", label: "Feedback" },
  { key: "history", label: "History" },
] as const;

export function RunTabsNav() {
  const router = useRouter();
  const pathname = usePathname() ?? "";
  const params = useSearchParams();
  const active = params.get("tab") ?? "summary";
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
