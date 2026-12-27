import type { ReactNode } from "react";
import { AdminSettingsNav } from "./_components/settings-nav";

export default function AdminSettingsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col">
      <AdminSettingsNav />
      {children}
    </div>
  );
}
