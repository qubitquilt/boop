import type { ReactNode } from "react";

// Static page title. The page renders as "Audit log" via the root
// layout's "%s · <app>" template. The page itself is a client component, and Next only
// reads `metadata` from server files, so the title lives on this
// pass-through layout.
export const metadata = {
  title: { default: "Audit log", template: "%s · BoopPr" },
};

export default function Layout({ children }: { children: ReactNode }) {
  return children;
}
