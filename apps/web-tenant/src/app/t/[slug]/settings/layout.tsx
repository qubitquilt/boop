import type { ReactNode } from "react";

// Settings segment shell. The concrete leaves (persona, models, budget,
// runner, repos, members, audit, …) land with BOOP-282–284; this scaffold
// sets the segment only (BOOP-277 277c).
export default function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <div>
      <h2 style={{ padding: "0 1rem" }}>Settings</h2>
      {children}
    </div>
  );
}
