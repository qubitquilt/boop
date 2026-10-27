import type { ReactNode } from "react";

// Static page title. A bare title inherits the root layout's
// "%s · BoopPr" template. The page is a client component, and Next
// only reads `metadata` from server files, so the title lives on this
// pass-through layout.
export const metadata = { title: "Secrets" };

export default function Layout({ children }: { children: ReactNode }) {
  return children;
}
