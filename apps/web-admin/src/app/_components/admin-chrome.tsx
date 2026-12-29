"use client";

import type { ReactNode } from "react";
import { usePathname } from "next/navigation";
import { AdminShell } from "./admin-shell";
import { AdminTopbar } from "./admin-topbar";

/**
 * Renders the full admin console chrome (sidebar + topbar) on console
 * routes, while keeping `/login` and `/offline` standalone so visitors
 * do not see the platform sidebar or footer identity.
 */
export function AdminChrome({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? "/";
  if (
    pathname === "/login" ||
    pathname === "/login/" ||
    pathname === "/offline" ||
    pathname === "/offline/"
  ) {
    return <>{children}</>;
  }
  return (
    <AdminShell>
      <AdminTopbar />
      <div
        // auto, not hidden — see the note in the tenant layout. A
        // wide table scrolls inside this pane so the sidebar and
        // topbar stay put.
        className="min-h-0 flex-1 overflow-auto bg-background [-webkit-overflow-scrolling:touch]"
      >
        {children}
      </div>
    </AdminShell>
  );
}
