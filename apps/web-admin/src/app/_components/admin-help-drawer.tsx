"use client";

import Link from "next/link";
import {
  Badge,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@boop/ui";

export function AdminHelpDrawer({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="w-full max-w-md overflow-y-auto">
        <SheetHeader>
          <SheetTitle>Operator guide</SheetTitle>
          <SheetDescription>
            Quick reference for running the BoopPr fleet, inspecting tenants, and managing platform controls.
          </SheetDescription>
        </SheetHeader>
        <div className="mt-6 flex flex-col gap-5 text-sm">
          <section className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2">
              <h3 className="m-0 font-semibold text-foreground">Fleet operations</h3>
              <Badge variant="outline">Live</Badge>
            </div>
            <p className="m-0 text-muted-foreground">
              Watch waiting and parked jobs in{" "}
              <Link href="/queue" className="text-link hover:underline" onClick={() => onOpenChange(false)}>
                Queue
              </Link>
              , inspect cross-tenant execution traces in{" "}
              <Link href="/runs" className="text-link hover:underline" onClick={() => onOpenChange(false)}>
                Runs
              </Link>
              , and track error budget and stuck jobs in{" "}
              <Link href="/system" className="text-link hover:underline" onClick={() => onOpenChange(false)}>
                System
              </Link>
              .
            </p>
          </section>

          <section className="flex flex-col gap-1.5">
            <h3 className="m-0 font-semibold text-foreground">Tenant 360°</h3>
            <p className="m-0 text-muted-foreground">
              Open any row in{" "}
              <Link href="/tenants" className="text-link hover:underline" onClick={() => onOpenChange(false)}>
                Tenants
              </Link>{" "}
              to review config, active feature flags, repos, members, billing, runs, reports, and audit events. Pause/resume and offboarding live in the Danger zone tab.
            </p>
          </section>

          <section className="flex flex-col gap-1.5">
            <h3 className="m-0 font-semibold text-foreground">Governance &amp; overrides</h3>
            <p className="m-0 text-muted-foreground">
              In{" "}
              <Link
                href="/settings/feature-flags"
                className="text-link hover:underline"
                onClick={() => onOpenChange(false)}
              >
                Feature flags
              </Link>
              , repo-scoped overrides take precedence over tenant-wide rows. Inspect runner definitions under{" "}
              <Link
                href="/settings/profiles"
                className="text-link hover:underline"
                onClick={() => onOpenChange(false)}
              >
                Runner profiles
              </Link>{" "}
              and receiver env readiness under{" "}
              <Link
                href="/settings/secret-rotation"
                className="text-link hover:underline"
                onClick={() => onOpenChange(false)}
              >
                Secret rotation
              </Link>
              .
            </p>
          </section>

          <section className="rounded-md border bg-muted p-3 text-xs text-muted-foreground">
            <strong className="text-foreground">Shortcut:</strong> Press{" "}
            <kbd className="rounded border bg-background px-1.5 py-0.5 font-mono text-foreground">
              ⌘K
            </kbd>{" "}
            or{" "}
            <kbd className="rounded border bg-background px-1.5 py-0.5 font-mono text-foreground">
              Ctrl+K
            </kbd>{" "}
            from anywhere to jump straight to any platform view.
          </section>
        </div>
      </SheetContent>
    </Sheet>
  );
}
